/**
 * Tests de l'encodage des octets et des schémas d'échange de clés (étape 3c-1).
 *
 * Règles protégées : décodage strict (canonique, tailles exactes), bornes
 * Argon2id identiques au domaine SQL, schémas stricts (aucun champ inattendu).
 */
import { describe, expect, it } from 'vitest';

import { base64UrlToBytes, bytesToBase64Url, bytesToHex, hexToBytes } from '../encoding/bytes';
import {
  deviceChallengeResponseSchema,
  kdfParamsSchema,
  keyPublicationInputSchema,
} from './schemas';

/**
 * Octets de longueur donnée, remplis d'une valeur.
 *
 * @param length - Taille.
 * @param fill - Valeur.
 * @returns Les octets encodés en base64url.
 */
function encoded(length: number, fill = 7): string {
  return bytesToBase64Url(new Uint8Array(length).fill(fill));
}

/** Paramètres Argon2id valides (format v1). */
const KDF = {
  algorithm: 'argon2id13',
  opsLimit: 3,
  memLimitBytes: 67_108_864,
  salt: '00112233445566778899aabbccddeeff',
} as const;

describe('base64url', () => {
  it.each([
    [[], ''],
    [[255], '_w'],
    [[251, 255], '-_8'],
    [[1, 2, 3], 'AQID'],
    [[1, 2, 3, 4], 'AQIDBA'],
  ])('encode et décode %j en %j', (bytes, text) => {
    expect(bytesToBase64Url(Uint8Array.from(bytes))).toBe(text);
    expect(base64UrlToBytes(text)).toEqual(Uint8Array.from(bytes));
  });

  it('fait l’aller-retour sur tous les octets', () => {
    const bytes = Uint8Array.from({ length: 256 }, (_, index) => index);
    expect(base64UrlToBytes(bytesToBase64Url(bytes))).toEqual(bytes);
  });

  it.each([
    ['bourrage', 'AQ=='],
    ['alphabet standard', 'a+b/'],
    ['longueur impossible', 'A'],
    ['bits de bourrage non nuls', '_x'],
    ['non textuel', 42],
  ])('refuse %s', (_label, text) => {
    expect(base64UrlToBytes(text)).toBeNull();
  });
});

describe('hexadécimal', () => {
  it('encode et décode en minuscules', () => {
    expect(bytesToHex(Uint8Array.of(0, 15, 255))).toBe('000fff');
    expect(hexToBytes('000fff')).toEqual(Uint8Array.of(0, 15, 255));
  });

  it.each([['ABCD'], ['abc'], ['zz'], [12]])('refuse %j', (text) => {
    expect(hexToBytes(text)).toBeNull();
  });
});

describe('kdfParamsSchema', () => {
  it('accepte les paramètres v1', () => {
    expect(kdfParamsSchema.parse(KDF)).toEqual(KDF);
  });

  it.each([
    ['algorithme inconnu', { algorithm: 'argon2i13' }],
    ['2 passes', { opsLimit: 2 }],
    ['11 passes', { opsLimit: 11 }],
    ['passes non entières', { opsLimit: 3.5 }],
    ['mémoire trop faible', { memLimitBytes: 67_108_863 }],
    ['mémoire trop forte', { memLimitBytes: 268_435_457 }],
    ['sel en majuscules', { salt: '00112233445566778899AABBCCDDEEFF' }],
    ['sel trop court', { salt: '0011' }],
    ['champ en trop', { extra: 1 }],
  ])('refuse %s', (_label, override) => {
    expect(kdfParamsSchema.safeParse({ ...KDF, ...override }).success).toBe(false);
  });
});

describe('keyPublicationInputSchema', () => {
  const valid = {
    encryptionPublicKey: encoded(32, 1),
    signingPublicKey: encoded(32, 2),
    backupEnvelope: encoded(169, 3),
    kdfParams: KDF,
  };

  it('décode les champs binaires à leur taille exacte', () => {
    const parsed = keyPublicationInputSchema.parse(valid);
    expect(parsed.encryptionPublicKey).toEqual(new Uint8Array(32).fill(1));
    expect(parsed.signingPublicKey).toEqual(new Uint8Array(32).fill(2));
    expect(parsed.backupEnvelope).toEqual(new Uint8Array(169).fill(3));
  });

  it.each([
    ['clé de 31 octets', { encryptionPublicKey: encoded(31) }],
    ['clé de 33 octets', { signingPublicKey: encoded(33) }],
    ['sauvegarde de 168 octets', { backupEnvelope: encoded(168) }],
    ['encodage non canonique', { signingPublicKey: `${encoded(32)}=` }],
    ['champ démesuré', { backupEnvelope: 'A'.repeat(10_000) }],
    ['champ en trop', { userId: 'x' }],
  ])('refuse %s', (_label, override) => {
    expect(keyPublicationInputSchema.safeParse({ ...valid, ...override }).success).toBe(false);
  });
});

describe('deviceChallengeResponseSchema', () => {
  it('accepte un défi de 32 octets et une signature de 64, refuse le reste', () => {
    const valid = { challenge: encoded(32), signature: encoded(64) };
    const parsed = deviceChallengeResponseSchema.parse(valid);
    expect(parsed.challenge).toHaveLength(32);
    expect(parsed.signature).toHaveLength(64);
    for (const invalid of [
      { ...valid, signature: encoded(63) },
      { ...valid, challenge: encoded(31) },
      { ...valid, sessionId: 'x' },
    ]) {
      expect(deviceChallengeResponseSchema.safeParse(invalid).success).toBe(false);
    }
  });
});
