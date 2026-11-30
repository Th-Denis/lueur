/**
 * Tests de la vérification signée des clés d'un contact (étape 4c).
 *
 * Règles protégées : message canonique à séparation de domaine, signature
 * liée au propriétaire, au contact et à ses DEUX clés ; vérification qui ne
 * lève jamais pour une donnée venue du serveur et échoue fermé.
 */
import { describe, expect, it } from 'vitest';

import { concatBytes, lengthPrefixed, toHex, utf8 } from './bytes';
import {
  encodeContactVerification,
  signContactVerification,
  verifyContactVerification,
  type ContactVerificationStatement,
} from './contact-verification';
import { CryptoError } from './errors';
import { generateUserKeyPairs, getPublicKeys } from './keys';
import type { SodiumBackend } from './sodium/sodium-backend';
import { loadTestBackend } from './test-support';

/** Comptes fictifs. */
const OWNER_ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const CONTACT_ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a6c';
const OTHER_ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a7d';

/**
 * Renvoie le code d'une `CryptoError` levée par `operation`.
 *
 * @param operation - Opération censée échouer.
 * @returns Le code de l'erreur.
 */
function errorCode(operation: () => unknown): string {
  try {
    operation();
  } catch (error) {
    if (error instanceof CryptoError) {
      return error.code;
    }
    throw error;
  }
  throw new Error('Aucune erreur levée.');
}

/**
 * Prépare les clés du propriétaire et du contact.
 *
 * @returns libsodium, clés du propriétaire et affirmation sur le contact.
 */
async function setUp() {
  const sodium = await loadTestBackend();
  const owner = generateUserKeyPairs(sodium);
  const contactKeys = generateUserKeyPairs(sodium);
  const statement: ContactVerificationStatement = {
    ownerId: OWNER_ID,
    contact: { userId: CONTACT_ID, publicKeys: getPublicKeys(contactKeys) },
  };
  return { sodium, owner, contactKeys, statement };
}

describe('encodeContactVerification', () => {
  it('suit le format canonique : domaine, propriétaire, contact, clé X25519, clé Ed25519', async () => {
    const { statement } = await setUp();
    const expected = concatBytes(
      lengthPrefixed(utf8('lueur/contact-verification/v1')),
      lengthPrefixed(utf8(OWNER_ID)),
      lengthPrefixed(utf8(CONTACT_ID)),
      lengthPrefixed(statement.contact.publicKeys.encryptionPublicKey),
      lengthPrefixed(statement.contact.publicKeys.signingPublicKey),
    );
    expect(toHex(encodeContactVerification(statement))).toBe(toHex(expected));
  });

  it.each([
    ['propriétaire non canonique', { ownerId: OWNER_ID.toUpperCase() }],
    ['propriétaire invalide', { ownerId: 'pas-un-uuid' }],
  ])('refuse un %s', async (_label, override) => {
    const { statement } = await setUp();
    expect(errorCode(() => encodeContactVerification({ ...statement, ...override }))).toBe(
      'INVALID_INPUT',
    );
  });

  it('refuse de vérifier son propre compte', async () => {
    const { statement } = await setUp();
    expect(
      errorCode(() =>
        encodeContactVerification({
          ...statement,
          contact: { ...statement.contact, userId: OWNER_ID },
        }),
      ),
    ).toBe('INVALID_INPUT');
  });

  it('refuse un contact non canonique ou une clé de mauvaise taille', async () => {
    const { statement } = await setUp();
    expect(
      errorCode(() =>
        encodeContactVerification({
          ...statement,
          contact: { ...statement.contact, userId: 'x' },
        }),
      ),
    ).toBe('INVALID_INPUT');
    expect(
      errorCode(() =>
        encodeContactVerification({
          ...statement,
          contact: {
            ...statement.contact,
            publicKeys: {
              ...statement.contact.publicKeys,
              signingPublicKey: new Uint8Array(31),
            },
          },
        }),
      ),
    ).toBe('INVALID_INPUT');
  });
});

describe('signContactVerification / verifyContactVerification', () => {
  it('accepte une signature valide du propriétaire', async () => {
    const { sodium, owner, statement } = await setUp();
    const signature = signContactVerification(sodium, statement, owner.signing.privateKey);
    expect(signature).toHaveLength(64);
    expect(verifyContactVerification(sodium, statement, signature, owner.signing.publicKey)).toBe(
      true,
    );
  });

  it('refuse la signature si une clé du contact change (substitution par le serveur)', async () => {
    const { sodium, owner, statement } = await setUp();
    const signature = signContactVerification(sodium, statement, owner.signing.privateKey);
    const substitute = getPublicKeys(generateUserKeyPairs(sodium));
    for (const publicKeys of [
      { ...statement.contact.publicKeys, encryptionPublicKey: substitute.encryptionPublicKey },
      { ...statement.contact.publicKeys, signingPublicKey: substitute.signingPublicKey },
    ]) {
      expect(
        verifyContactVerification(
          sodium,
          { ...statement, contact: { ...statement.contact, publicKeys } },
          signature,
          owner.signing.publicKey,
        ),
      ).toBe(false);
    }
  });

  it('refuse la signature recopiée pour un autre propriétaire ou un autre contact', async () => {
    const { sodium, owner, statement } = await setUp();
    const signature = signContactVerification(sodium, statement, owner.signing.privateKey);
    expect(
      verifyContactVerification(
        sodium,
        { ...statement, ownerId: OTHER_ID },
        signature,
        owner.signing.publicKey,
      ),
    ).toBe(false);
    expect(
      verifyContactVerification(
        sodium,
        { ...statement, contact: { ...statement.contact, userId: OTHER_ID } },
        signature,
        owner.signing.publicKey,
      ),
    ).toBe(false);
  });

  it('refuse une signature produite par une autre clé (le serveur)', async () => {
    const { sodium, owner, statement } = await setUp();
    const server = generateUserKeyPairs(sodium);
    const forged = signContactVerification(sodium, statement, server.signing.privateKey);
    expect(verifyContactVerification(sodium, statement, forged, owner.signing.publicKey)).toBe(
      false,
    );
  });

  it('refuse sans lever toute signature mal formée', async () => {
    const { sodium, owner, statement } = await setUp();
    for (const signature of [null, undefined, 'abc', new Uint8Array(63), new Uint8Array(65)]) {
      expect(verifyContactVerification(sodium, statement, signature, owner.signing.publicKey)).toBe(
        false,
      );
    }
  });

  it('refuse sans lever une affirmation mal formée venue du serveur', async () => {
    const { sodium, owner, statement } = await setUp();
    const signature = signContactVerification(sodium, statement, owner.signing.privateKey);
    expect(
      verifyContactVerification(
        sodium,
        { ...statement, contact: { ...statement.contact, userId: 'pas-un-uuid' } },
        signature,
        owner.signing.publicKey,
      ),
    ).toBe(false);
  });

  it('échoue fermé si libsodium lève pendant la vérification', async () => {
    const { sodium, owner, statement } = await setUp();
    const signature = signContactVerification(sodium, statement, owner.signing.privateKey);
    const broken: SodiumBackend = {
      ...sodium,
      verifyDetached: () => {
        throw new Error('panne');
      },
    };
    expect(verifyContactVerification(broken, statement, signature, owner.signing.publicKey)).toBe(
      false,
    );
  });

  it('lève INVALID_INPUT pour une clé du propriétaire mal formée (erreur de programmation)', async () => {
    const { sodium, owner, statement } = await setUp();
    expect(
      errorCode(() =>
        verifyContactVerification(sodium, statement, new Uint8Array(64), new Uint8Array(31)),
      ),
    ).toBe('INVALID_INPUT');
    expect(
      errorCode(() => signContactVerification(sodium, statement, owner.signing.publicKey)),
    ).toBe('INVALID_INPUT');
  });

  it('transforme une panne de libsodium à la signature en OPERATION_FAILED', async () => {
    const { sodium, owner, statement } = await setUp();
    const broken: SodiumBackend = {
      ...sodium,
      signDetached: () => {
        throw new Error('panne');
      },
    };
    expect(
      errorCode(() => signContactVerification(broken, statement, owner.signing.privateKey)),
    ).toBe('OPERATION_FAILED');
  });
});
