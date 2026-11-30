/**
 * Tests du jeton VAPID (étape 7b-2, ADR 0021, D1).
 *
 * Règles protégées :
 * - jeton JWT ES256 vérifiable avec la clé publique fournie (signature
 *   `r ‖ s` de 64 octets), en-tête `{typ: JWT, alg: ES256}` ;
 * - audience = origine du service de push, expiration à 12 h, sujet exact ;
 * - en-tête `vapid t=…, k=<clé publique>` ;
 * - refus au démarrage de toute clé mal formée, d'un point compressé, de
 *   clés non appariées et d'un sujet qui n'est ni `mailto:` ni `https:` ;
 * - `generateVapidKeys` produit des clés acceptées.
 */
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { CryptoError } from '../errors';
import { createVapidSigner, generateVapidKeys } from './vapid';

/** Sujet de test. */
const SUBJECT = 'mailto:contact@exemple.test';
/** Adresse d'abonnement factice. */
const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/abc123';
/** Heure fixe. */
const NOW = 1_800_000_000;

/**
 * Lit le code d'une erreur levée.
 *
 * @param operation - Opération.
 * @returns Le code, ou `none`.
 */
function errorCode(operation: () => unknown): string {
  try {
    operation();
  } catch (error) {
    return error instanceof CryptoError ? error.code : 'other';
  }
  return 'none';
}

describe('createVapidSigner', () => {
  it('produit un jeton ES256 vérifiable, avec audience, expiration et sujet', () => {
    // Arrange
    const keys = generateVapidKeys();
    const signer = createVapidSigner(keys, SUBJECT);

    // Act
    const header = signer.authorization(ENDPOINT, NOW);

    // Assert
    const match = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header);
    expect(match).not.toBeNull();
    const [, head = '', body = '', signature = '', key = ''] = match ?? [];
    expect(key).toBe(keys.publicKey);
    expect(signer.publicKey).toBe(keys.publicKey);
    expect(JSON.parse(Buffer.from(head, 'base64url').toString('utf8'))).toEqual({
      typ: 'JWT',
      alg: 'ES256',
    });
    expect(JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))).toEqual({
      aud: 'https://fcm.googleapis.com',
      exp: NOW + 12 * 3600,
      sub: SUBJECT,
    });
    const raw = Buffer.from(keys.publicKey, 'base64url');
    const publicKey = createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: raw.subarray(1, 33).toString('base64url'),
        y: raw.subarray(33).toString('base64url'),
      },
      format: 'jwk',
    });
    const bytes = Buffer.from(signature, 'base64url');
    expect(bytes).toHaveLength(64);
    expect(
      verify(
        'sha256',
        Buffer.from(`${head}.${body}`, 'utf8'),
        {
          key: publicKey,
          dsaEncoding: 'ieee-p1363',
        },
        bytes,
      ),
    ).toBe(true);
  });

  it('accepte un sujet https', () => {
    expect(() => createVapidSigner(generateVapidKeys(), 'https://lueur.example')).not.toThrow();
  });

  it.each(['', 'contact@exemple.test', 'http://lueur.example', 'mailto:pas une adresse'])(
    'refuse le sujet « %s »',
    (subject) => {
      expect(errorCode(() => createVapidSigner(generateVapidKeys(), subject))).toBe(
        'INVALID_INPUT',
      );
    },
  );

  it('refuse des clés non appariées', () => {
    const first = generateVapidKeys();
    const second = generateVapidKeys();
    expect(
      errorCode(() =>
        createVapidSigner({ publicKey: first.publicKey, privateKey: second.privateKey }, SUBJECT),
      ),
    ).toBe('INVALID_INPUT');
  });

  it('refuse un point qui n’est pas sur la courbe', () => {
    const keys = generateVapidKeys();
    const raw = Buffer.from(keys.publicKey, 'base64url');
    raw[64] = (raw[64] ?? 0) ^ 0x01;
    expect(
      errorCode(() =>
        createVapidSigner({ ...keys, publicKey: raw.toString('base64url') }, SUBJECT),
      ),
    ).toBe('INVALID_INPUT');
  });

  it('refuse un point compressé ou d’une autre forme', () => {
    const keys = generateVapidKeys();
    const raw = Buffer.from(keys.publicKey, 'base64url');
    raw[0] = 0x02;
    expect(
      errorCode(() =>
        createVapidSigner({ ...keys, publicKey: raw.toString('base64url') }, SUBJECT),
      ),
    ).toBe('INVALID_INPUT');
  });

  it.each([
    [
      'une clé publique trop courte',
      (k: { publicKey: string; privateKey: string }) => ({
        ...k,
        publicKey: k.publicKey.slice(0, 40),
      }),
    ],
    [
      'une clé privée trop courte',
      (k: { publicKey: string; privateKey: string }) => ({
        ...k,
        privateKey: k.privateKey.slice(0, 20),
      }),
    ],
    [
      'du base64 standard',
      (k: { publicKey: string; privateKey: string }) => ({
        ...k,
        privateKey: `${k.privateKey.slice(0, -1)}+`,
      }),
    ],
    [
      'du remplissage',
      (k: { publicKey: string; privateKey: string }) => ({ ...k, privateKey: `${k.privateKey}=` }),
    ],
    [
      'une valeur vide',
      (k: { publicKey: string; privateKey: string }) => ({ ...k, publicKey: '' }),
    ],
  ])('refuse %s', (_name, alter) => {
    expect(errorCode(() => createVapidSigner(alter(generateVapidKeys()), SUBJECT))).toBe(
      'INVALID_INPUT',
    );
  });

  it('refuse un scalaire hors de la courbe (nul)', () => {
    const keys = generateVapidKeys();
    expect(
      errorCode(() =>
        createVapidSigner({ ...keys, privateKey: Buffer.alloc(32).toString('base64url') }, SUBJECT),
      ),
    ).toBe('INVALID_INPUT');
  });

  it('accepte des clés produites ailleurs (format JWK de Node)', () => {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = privateKey.export({ format: 'jwk' });
    const publicKey = Buffer.concat([
      Buffer.from([4]),
      Buffer.from(jwk.x ?? '', 'base64url'),
      Buffer.from(jwk.y ?? '', 'base64url'),
    ]).toString('base64url');
    expect(() => createVapidSigner({ publicKey, privateKey: jwk.d ?? '' }, SUBJECT)).not.toThrow();
  });
});

describe('generateVapidKeys', () => {
  it('produit deux clés de bonne taille, différentes à chaque appel', () => {
    const first = generateVapidKeys();
    const second = generateVapidKeys();
    expect(Buffer.from(first.publicKey, 'base64url')).toHaveLength(65);
    expect(Buffer.from(first.privateKey, 'base64url')).toHaveLength(32);
    expect(first.privateKey).not.toBe(second.privateKey);
  });
});
