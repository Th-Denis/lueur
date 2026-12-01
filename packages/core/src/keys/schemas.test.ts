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
  KEY_BACKUP_BYTES,
  keyPublicationInputSchema,
  passkeyBackupInputSchema,
  passkeyCredentialIdSchema,
  passkeyRemovalInputSchema,
  PUBLIC_KEY_BYTES,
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

describe('schémas des passkeys (ADR 0032)', () => {
  const credentialId = 'AAECAwQFBgcICQoLDA0ODw';
  const envelope = bytesToBase64Url(new Uint8Array(KEY_BACKUP_BYTES).fill(1));
  const signingPublicKey = bytesToBase64Url(new Uint8Array(PUBLIC_KEY_BYTES).fill(2));

  it('accepte une entrée complète et décode les octets', () => {
    const parsed = passkeyBackupInputSchema.safeParse({ credentialId, envelope, signingPublicKey });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.envelope).toHaveLength(KEY_BACKUP_BYTES);
  });

  it('refuse un identifiant hors format, une enveloppe de mauvaise taille, un champ en trop', () => {
    for (const input of [
      { credentialId: 'court', envelope, signingPublicKey },
      { credentialId: 'avec+des/caractères=xxxxxxxx', envelope, signingPublicKey },
      { credentialId: 'A'.repeat(1365), envelope, signingPublicKey },
      { credentialId, envelope: bytesToBase64Url(new Uint8Array(168)), signingPublicKey },
      { credentialId, envelope, signingPublicKey, userId: 'x' },
    ]) {
      expect(passkeyBackupInputSchema.safeParse(input).success).toBe(false);
    }
    expect(passkeyRemovalInputSchema.safeParse({ credentialId }).success).toBe(true);
    expect(passkeyRemovalInputSchema.safeParse({ credentialId: '' }).success).toBe(false);
  });
});

describe('passkeyCredentialIdSchema (bornes du domaine SQL passkey_credential_id)', () => {
  it('accepte 22 et 1364 caractères base64url (16 et 1023 octets)', () => {
    expect(passkeyCredentialIdSchema.safeParse('A'.repeat(22)).success).toBe(true);
    expect(passkeyCredentialIdSchema.safeParse('_-'.repeat(682)).success).toBe(true);
    expect(passkeyCredentialIdSchema.safeParse(encoded(16)).success).toBe(true);
    expect(passkeyCredentialIdSchema.safeParse(encoded(1023)).success).toBe(true);
  });

  it.each([
    ['21 caractères', 'A'.repeat(21)],
    ['1365 caractères', 'A'.repeat(1365)],
    ['remplissage =', `${'A'.repeat(22)}==`],
    ['alphabet base64 standard', `${'A'.repeat(21)}+`],
    ['espace', `${'A'.repeat(21)} `],
    [
      'saut de ligne final',
      `${'A'.repeat(22)}
`,
    ],
    ['nombre', 42],
    ['absent', undefined],
  ])('refuse un identifiant hors format (%s)', (_label, value) => {
    expect(passkeyCredentialIdSchema.safeParse(value).success).toBe(false);
  });
});

describe('passkeyBackupInputSchema : tailles exactes et champs fermés', () => {
  const credentialId = encoded(16, 1);

  it('refuse une clé publique de 31 ou 33 octets et une enveloppe de 170 octets', () => {
    for (const input of [
      { credentialId, envelope: encoded(KEY_BACKUP_BYTES), signingPublicKey: encoded(31) },
      { credentialId, envelope: encoded(KEY_BACKUP_BYTES), signingPublicKey: encoded(33) },
      { credentialId, envelope: encoded(170), signingPublicKey: encoded(PUBLIC_KEY_BYTES) },
    ]) {
      expect(passkeyBackupInputSchema.safeParse(input).success).toBe(false);
    }
  });

  it('refuse une sortie PRF ou une clé privée glissée dans l’entrée (schéma strict)', () => {
    const base = {
      credentialId,
      envelope: encoded(KEY_BACKUP_BYTES),
      signingPublicKey: encoded(PUBLIC_KEY_BYTES),
    };
    expect(passkeyBackupInputSchema.safeParse(base).success).toBe(true);
    expect(passkeyBackupInputSchema.safeParse({ ...base, prfOutput: encoded(32) }).success).toBe(
      false,
    );
    expect(
      passkeyBackupInputSchema.safeParse({ ...base, signingPrivateKey: encoded(64) }).success,
    ).toBe(false);
  });

  it('refuse un champ en trop dans le retrait (compte imposé par le client)', () => {
    expect(passkeyRemovalInputSchema.safeParse({ credentialId, userId: 'x' }).success).toBe(false);
  });
});
