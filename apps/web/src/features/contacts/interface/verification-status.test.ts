/**
 * Tests de l'état de vérification d'un contact calculé dans le navigateur
 * (étape 4c, ADR 0013), avec la VRAIE implémentation libsodium
 * (`loadLueurCrypto`) : aucune doublure de la cryptographie.
 *
 * Règles protégées :
 * - « Vérifié » seulement si la signature, revérifiée avec la clé publique de
 *   signature du COFFRE LOCAL du propriétaire, vaut pour CE propriétaire, CE
 *   contact et EXACTEMENT ses clés actives ;
 * - un serveur malveillant ne peut pas fabriquer un « Vérifié » : clés
 *   substituées, signature d'une autre clé, signature déplacée d'un autre
 *   contact, signature altérée d'un seul bit ou mal formée → `changed` ;
 * - rotation des clés du contact (keyId différent) → `changed` (alerte) ;
 * - jamais vérifié → `unverified` ; clés absentes ou mal formées →
 *   `unavailable` ; aucune donnée inattendue ne donne `verified` ;
 * - `formatSafetyNumber` : 12 groupes en 3 lignes de 4, ordre conservé.
 */
import { base64UrlToBytes, bytesToBase64Url } from '@lueur/core';
import { loadLueurCrypto, type LueurCrypto, type UserKeyPairs } from '@lueur/crypto';
import { beforeAll, describe, expect, it } from 'vitest';

import type { ContactKeySet } from '../application/ports';
import {
  decodeContactKeys,
  evaluateVerification,
  formatSafetyNumber,
  type VerifiableContact,
} from './verification-status';

/** Comptes de test. */
const OWNER_ID = '0190f0f0-0000-7000-8000-000000000001';
const BEA_ID = '0190f0f0-0000-7000-8000-0000000000c2';
const MARC_ID = '0190f0f0-0000-7000-8000-0000000000c3';
/** Jeux de clés de BEA (actif, puis après rotation). */
const BEA_KEY_ID = '0190f0f0-0000-7000-8000-0000000000f2';
const BEA_ROTATED_KEY_ID = '0190f0f0-0000-7000-8000-0000000000f3';

let crypto: LueurCrypto;
/** Clés du propriétaire (son coffre local). */
let owner: UserKeyPairs;
/** Clés actives de BEA, puis clés « substituées » par un serveur malveillant. */
let bea: UserKeyPairs;
let attacker: UserKeyPairs;
/** Clés d'un autre contact, MARC. */
let marc: UserKeyPairs;

beforeAll(async () => {
  crypto = await loadLueurCrypto();
  owner = crypto.generateUserKeyPairs();
  bea = crypto.generateUserKeyPairs();
  attacker = crypto.generateUserKeyPairs();
  marc = crypto.generateUserKeyPairs();
});

/**
 * Jeu de clés tel que le serveur le transmet (base64url).
 *
 * @param keyId - Identifiant du jeu.
 * @param keys - Paires de clés dont on publie la partie publique.
 * @returns Le jeu transmis.
 */
function keySet(keyId: string, keys: UserKeyPairs): ContactKeySet {
  const publicKeys = crypto.getPublicKeys(keys);
  return {
    keyId,
    encryptionPublicKey: bytesToBase64Url(publicKeys.encryptionPublicKey),
    signingPublicKey: bytesToBase64Url(publicKeys.signingPublicKey),
  };
}

/**
 * Signature de vérification, en base64url, comme l'enregistre le navigateur.
 *
 * @param signer - Paires de clés de celui qui signe.
 * @param ownerId - Propriétaire affirmé par le message signé.
 * @param contactId - Contact affirmé par le message signé.
 * @param contactKeys - Clés du contact affirmées par le message signé.
 * @returns La signature encodée.
 */
function sign(
  signer: UserKeyPairs,
  ownerId: string,
  contactId: string,
  contactKeys: UserKeyPairs,
): string {
  return bytesToBase64Url(
    crypto.signContactVerification(
      { ownerId, contact: { userId: contactId, publicKeys: crypto.getPublicKeys(contactKeys) } },
      signer.signing.privateKey,
    ),
  );
}

/**
 * Contact BEA vérifié correctement par le propriétaire, à décliner.
 *
 * @param overrides - Remplacements.
 * @returns Le contact transmis par le serveur.
 */
function verifiedBea(overrides: Partial<VerifiableContact> = {}): VerifiableContact {
  return {
    userId: BEA_ID,
    keys: keySet(BEA_KEY_ID, bea),
    verification: { keyId: BEA_KEY_ID, signature: sign(owner, OWNER_ID, BEA_ID, bea) },
    ...overrides,
  };
}

/**
 * État calculé avec la clé publique de signature du coffre local du propriétaire.
 *
 * @param contact - Contact transmis par le serveur.
 * @returns L'état.
 */
function evaluate(contact: VerifiableContact) {
  return evaluateVerification(crypto, OWNER_ID, owner.signing.publicKey, contact);
}

/**
 * Inverse un bit d'une valeur base64url.
 *
 * @param encoded - Valeur encodée.
 * @param byteIndex - Octet visé.
 * @returns La valeur altérée, réencodée.
 */
function flipBit(encoded: string, byteIndex: number): string {
  const bytes = base64UrlToBytes(encoded);
  if (bytes === null) {
    throw new Error('valeur de test mal formée');
  }
  bytes[byteIndex] = (bytes[byteIndex] ?? 0) ^ 0x01;
  return bytesToBase64Url(bytes);
}

describe('evaluateVerification : verified', () => {
  it('reconnaît une vérification signée par le propriétaire pour exactement les clés actives', () => {
    expect(evaluate(verifiedBea())).toBe('verified');
  });
});

describe('evaluateVerification : unverified', () => {
  it('donne unverified pour un contact jamais vérifié', () => {
    expect(evaluate(verifiedBea({ verification: null }))).toBe('unverified');
  });
});

describe('evaluateVerification : changed (alerte, jamais verified)', () => {
  it('signale une rotation des clés du contact (vérification d’un autre jeu)', () => {
    // Arrange : nouveau jeu actif ; la vérification porte sur l'ancien.
    const contact = verifiedBea({ keys: keySet(BEA_ROTATED_KEY_ID, attacker) });

    // Act + Assert
    expect(evaluate(contact)).toBe('changed');
  });

  it('refuse des clés substituées par le serveur sous le MÊME identifiant de jeu', () => {
    // Arrange : le serveur garde keyId et signature mais remplace les clés.
    const contact = verifiedBea({ keys: keySet(BEA_KEY_ID, attacker) });

    // Act + Assert
    expect(evaluate(contact)).toBe('changed');
  });

  it('refuse le remplacement d’une seule des deux clés publiques', () => {
    // Arrange : seule la clé de chiffrement (celle qui recevra les photos) change.
    const substituted = {
      ...keySet(BEA_KEY_ID, bea),
      encryptionPublicKey: keySet(BEA_KEY_ID, attacker).encryptionPublicKey,
    };

    // Act + Assert
    expect(evaluate(verifiedBea({ keys: substituted }))).toBe('changed');
  });

  it('refuse une vérification signée par une autre clé que celle du coffre local', () => {
    // Arrange : le serveur signe lui-même, avec sa clé, les clés substituées.
    const contact = verifiedBea({
      keys: keySet(BEA_KEY_ID, attacker),
      verification: { keyId: BEA_KEY_ID, signature: sign(attacker, OWNER_ID, BEA_ID, attacker) },
    });

    // Act + Assert
    expect(evaluate(contact)).toBe('changed');
  });

  it('refuse une signature valide déplacée depuis un autre contact', () => {
    // Arrange : vérification légitime de MARC, recopiée sur BEA (clés de MARC
    // présentées comme celles de BEA).
    const contact: VerifiableContact = {
      userId: BEA_ID,
      keys: keySet(BEA_KEY_ID, marc),
      verification: { keyId: BEA_KEY_ID, signature: sign(owner, OWNER_ID, MARC_ID, marc) },
    };

    // Act + Assert
    expect(evaluate(contact)).toBe('changed');
  });

  it('refuse la vérification de BEA signée par un autre propriétaire (MARC), rejouée', () => {
    // Arrange : signature valide de MARC sur les clés de BEA, pas du propriétaire.
    const contact = verifiedBea({
      verification: { keyId: BEA_KEY_ID, signature: sign(marc, MARC_ID, BEA_ID, bea) },
    });

    // Act + Assert
    expect(evaluate(contact)).toBe('changed');
  });

  it.each([0, 31, 63])('refuse une signature altérée d’un seul bit (octet %i)', (byteIndex) => {
    // Arrange
    const genuine = verifiedBea();
    const contact = verifiedBea({
      verification: {
        keyId: BEA_KEY_ID,
        signature: flipBit(genuine.verification?.signature ?? '', byteIndex),
      },
    });

    // Act + Assert
    expect(evaluate(contact)).toBe('changed');
  });

  it('refuse une clé du contact altérée d’un seul bit', () => {
    // Arrange
    const keys = keySet(BEA_KEY_ID, bea);
    const contact = verifiedBea({
      keys: { ...keys, signingPublicKey: flipBit(keys.signingPublicKey, 0) },
    });

    // Act + Assert
    expect(evaluate(contact)).toBe('changed');
  });

  it.each([
    ['vide', ''],
    ['non base64url', '!!!!'],
    ['trop courte (63 octets)', bytesToBase64Url(new Uint8Array(63))],
    ['trop longue (65 octets)', bytesToBase64Url(new Uint8Array(65))],
    ['nulle (64 octets à zéro)', bytesToBase64Url(new Uint8Array(64))],
  ])('donne changed, sans lever, pour une signature mal formée (%s)', (_label, signature) => {
    // Act
    const status = evaluate(verifiedBea({ verification: { keyId: BEA_KEY_ID, signature } }));

    // Assert
    expect(status).toBe('changed');
  });

  it('refuse une signature valide revérifiée pour un AUTRE propriétaire (session différente)', () => {
    // Act : même donnée, évaluée par MARC avec sa propre clé de coffre.
    const status = evaluateVerification(crypto, MARC_ID, marc.signing.publicKey, verifiedBea());

    // Assert
    expect(status).toBe('changed');
  });
});

describe('evaluateVerification : unavailable', () => {
  it('donne unavailable quand les clés du contact ne sont pas lisibles (keys null)', () => {
    expect(evaluate(verifiedBea({ keys: null }))).toBe('unavailable');
  });

  it.each([
    [
      'clé de chiffrement de 31 octets',
      { encryptionPublicKey: bytesToBase64Url(new Uint8Array(31)) },
    ],
    ['clé de signature de 33 octets', { signingPublicKey: bytesToBase64Url(new Uint8Array(33)) }],
    ['clé non base64url', { signingPublicKey: '***' }],
    ['clé vide', { encryptionPublicKey: '' }],
  ])(
    'donne unavailable pour des clés mal formées (%s), même avec une vérification',
    (_label, override) => {
      // Arrange
      const contact = verifiedBea({ keys: { ...keySet(BEA_KEY_ID, bea), ...override } });

      // Act + Assert
      expect(evaluate(contact)).toBe('unavailable');
    },
  );
});

describe('decodeContactKeys', () => {
  it('décode les deux clés publiques à leur taille exacte', () => {
    // Act
    const decoded = decodeContactKeys(keySet(BEA_KEY_ID, bea));

    // Assert
    expect(decoded).toEqual(crypto.getPublicKeys(bea));
  });
});

describe('formatSafetyNumber', () => {
  it('met 12 groupes en 3 lignes de 4, dans l’ordre', () => {
    // Arrange
    const groups = Array.from({ length: 12 }, (_value, index) => String(index).padStart(5, '0'));

    // Act
    const lines = formatSafetyNumber(groups);

    // Assert
    expect(lines).toEqual([
      '00000 00001 00002 00003',
      '00004 00005 00006 00007',
      '00008 00009 00010 00011',
    ]);
  });

  it('donne le MÊME affichage des deux côtés d’une relation (vraie libsodium)', () => {
    // Act : chaque appareil calcule le numéro avec ses clés en premier.
    const mine = formatSafetyNumber(
      crypto.computeSafetyNumber(
        { userId: OWNER_ID, publicKeys: crypto.getPublicKeys(owner) },
        { userId: BEA_ID, publicKeys: crypto.getPublicKeys(bea) },
      ),
    );
    const theirs = formatSafetyNumber(
      crypto.computeSafetyNumber(
        { userId: BEA_ID, publicKeys: crypto.getPublicKeys(bea) },
        { userId: OWNER_ID, publicKeys: crypto.getPublicKeys(owner) },
      ),
    );

    // Assert
    expect(mine).toEqual(theirs);
    expect(mine).toHaveLength(3);
    for (const line of mine) {
      expect(line).toMatch(/^\d{5} \d{5} \d{5} \d{5}$/);
    }
  });

  it('garde une dernière ligne incomplète plutôt que de perdre un groupe', () => {
    expect(formatSafetyNumber(['11111', '22222', '33333', '44444', '55555'])).toEqual([
      '11111 22222 33333 44444',
      '55555',
    ]);
  });

  it('ne produit aucune ligne pour aucun groupe', () => {
    expect(formatSafetyNumber([])).toEqual([]);
  });
});
