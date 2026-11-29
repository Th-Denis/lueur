/**
 * Tests du défi signé de vérification d'un appareil (étape 3c-1).
 *
 * Règles protégées : message canonique à séparation de domaine, signature
 * liée au compte ET à la session, vérification qui ne lève jamais pour une
 * signature venue du client, échec fermé si libsodium échoue.
 */
import { describe, expect, it } from 'vitest';

import { concatBytes, lengthPrefixed, toHex, utf8 } from './bytes';
import {
  DEVICE_CHALLENGE_BYTES,
  encodeDeviceChallenge,
  generateDeviceChallenge,
  signDeviceChallenge,
  verifyDeviceChallenge,
  type DeviceChallenge,
} from './device-challenge';
import { CryptoError } from './errors';
import type { SodiumBackend } from './sodium/sodium-backend';
import { loadTestBackend } from './test-support';

/** Compte et session fictifs. */
const USER_ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const SESSION_ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a6c';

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
 * Prépare une clé de signature et un défi.
 *
 * @returns libsodium, paire Ed25519 et défi.
 */
async function setUp(): Promise<{
  sodium: SodiumBackend;
  keys: { publicKey: Uint8Array; privateKey: Uint8Array };
  challenge: DeviceChallenge;
}> {
  const sodium = await loadTestBackend();
  const keys = sodium.signKeyPair();
  const challenge = {
    userId: USER_ID,
    sessionId: SESSION_ID,
    challenge: generateDeviceChallenge(sodium),
  };
  return { sodium, keys, challenge };
}

describe('encodeDeviceChallenge', () => {
  it('préfixe chaque champ de sa longueur, domaine en tête', () => {
    const challenge = new Uint8Array(DEVICE_CHALLENGE_BYTES).fill(7);
    const expected = concatBytes(
      lengthPrefixed(utf8('lueur/device-challenge/v1')),
      lengthPrefixed(utf8(USER_ID)),
      lengthPrefixed(utf8(SESSION_ID)),
      lengthPrefixed(challenge),
    );
    expect(
      toHex(encodeDeviceChallenge({ userId: USER_ID, sessionId: SESSION_ID, challenge })),
    ).toBe(toHex(expected));
  });

  it.each([
    ['compte en majuscules', { userId: USER_ID.toUpperCase() }],
    ['session invalide', { sessionId: 'pas-un-uuid' }],
    ['défi trop court', { challenge: new Uint8Array(31) }],
    ['défi trop long', { challenge: new Uint8Array(33) }],
  ])('refuse un %s', (_label, override) => {
    const base = { userId: USER_ID, sessionId: SESSION_ID, challenge: new Uint8Array(32) };
    expect(errorCode(() => encodeDeviceChallenge({ ...base, ...override }))).toBe('INVALID_INPUT');
  });
});

describe('generateDeviceChallenge', () => {
  it('tire 32 octets différents à chaque appel', async () => {
    const sodium = await loadTestBackend();
    const first = generateDeviceChallenge(sodium);
    expect(first).toHaveLength(DEVICE_CHALLENGE_BYTES);
    expect(toHex(first)).not.toBe(toHex(generateDeviceChallenge(sodium)));
  });

  it('signale l’absence d’aléa', async () => {
    const sodium = await loadTestBackend();
    const broken: SodiumBackend = {
      ...sodium,
      randomBytes: () => {
        throw new Error('pas d’aléa');
      },
    };
    expect(errorCode(() => generateDeviceChallenge(broken))).toBe('RANDOM_SOURCE_UNAVAILABLE');
  });
});

describe('signDeviceChallenge et verifyDeviceChallenge', () => {
  it('une signature de la clé active vérifie le défi', async () => {
    const { sodium, keys, challenge } = await setUp();
    const signature = signDeviceChallenge(sodium, challenge, keys.privateKey);
    expect(signature).toHaveLength(64);
    expect(verifyDeviceChallenge(sodium, challenge, signature, keys.publicKey)).toBe(true);
  });

  it('refuse la signature pour une autre session, un autre compte ou un autre défi', async () => {
    const { sodium, keys, challenge } = await setUp();
    const signature = signDeviceChallenge(sodium, challenge, keys.privateKey);
    const otherId = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a99';
    for (const altered of [
      { ...challenge, sessionId: otherId },
      { ...challenge, userId: otherId },
      { ...challenge, challenge: generateDeviceChallenge(sodium) },
    ]) {
      expect(verifyDeviceChallenge(sodium, altered, signature, keys.publicKey)).toBe(false);
    }
  });

  it('refuse la signature d’une autre clé', async () => {
    const { sodium, keys, challenge } = await setUp();
    const other = sodium.signKeyPair();
    const signature = signDeviceChallenge(sodium, challenge, other.privateKey);
    expect(verifyDeviceChallenge(sodium, challenge, signature, keys.publicKey)).toBe(false);
  });

  it('refuse sans lever une signature mal formée ou d’un autre type', async () => {
    const { sodium, keys, challenge } = await setUp();
    for (const signature of [new Uint8Array(63), new Uint8Array(64), 'abc', null, [1, 2]]) {
      expect(verifyDeviceChallenge(sodium, challenge, signature, keys.publicKey)).toBe(false);
    }
  });

  it('échoue fermé si libsodium lève pendant la vérification', async () => {
    const { sodium, keys, challenge } = await setUp();
    const signature = signDeviceChallenge(sodium, challenge, keys.privateKey);
    const broken: SodiumBackend = {
      ...sodium,
      verifyDetached: () => {
        throw new Error('panne');
      },
    };
    expect(verifyDeviceChallenge(broken, challenge, signature, keys.publicKey)).toBe(false);
  });

  it('refuse une clé privée ou publique mal formée', async () => {
    const { sodium, keys, challenge } = await setUp();
    expect(errorCode(() => signDeviceChallenge(sodium, challenge, new Uint8Array(32)))).toBe(
      'INVALID_INPUT',
    );
    expect(
      errorCode(() =>
        verifyDeviceChallenge(sodium, challenge, new Uint8Array(64), keys.privateKey),
      ),
    ).toBe('INVALID_INPUT');
  });

  it('signale un échec de libsodium à la signature', async () => {
    const { sodium, keys, challenge } = await setUp();
    const broken: SodiumBackend = {
      ...sodium,
      signDetached: () => {
        throw new Error('panne');
      },
    };
    expect(errorCode(() => signDeviceChallenge(broken, challenge, keys.privateKey))).toBe(
      'OPERATION_FAILED',
    );
  });
});
