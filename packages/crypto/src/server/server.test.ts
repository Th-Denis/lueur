/**
 * Tests de la cryptographie du serveur (`@lueur/crypto/server`) : dérivation
 * des clés, pseudonymisation, cookie d'appareil, préparation HIBP.
 *
 * Oracles indépendants : BLAKE2b à clé et SHA-1 de `@noble/hashes` (tests
 * uniquement), pour vérifier que les constructions documentées sont bien
 * celles qui sont calculées.
 */
import { blake2b } from '@noble/hashes/blake2.js';
import { sha1 } from '@noble/hashes/legacy.js';
import { describe, expect, it } from 'vitest';

import { concatBytes, lengthPrefixed, toHex, utf8 } from '../bytes';
import { CryptoError } from '../errors';
import type { SodiumBackend } from '../sodium/sodium-backend';
import { loadTestBackend } from '../test-support';
import { issueDeviceCookie, verifyDeviceCookie } from './device-cookie';
import { isSuffixInHibpRange, prepareHibpRangeQuery } from './hibp';
import { createServerCrypto, loadServerCrypto } from './index';
import { hashAttemptSubject, hashAuditIp } from './pseudonymization';
import { deriveServerKeys, parseServerSecret } from './server-keys';

/** Secret de test : 32 octets 0x01..0x20, en base64. */
const SECRET_BYTES = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
const SECRET_BASE64 = btoa(String.fromCharCode(...SECRET_BYTES));

/** Heure fixe des tests (secondes Unix). */
const NOW = 1_800_000_000;
/** Validité des cookies dans les tests : 90 jours. */
const MAX_AGE = 90 * 86_400;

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
 * Clés du serveur dérivées du secret de test.
 *
 * @returns Implémentation libsodium et clés.
 */
async function testKeys(): Promise<{
  sodium: SodiumBackend;
  keys: ReturnType<typeof deriveServerKeys>;
}> {
  const sodium = await loadTestBackend();
  return { sodium, keys: deriveServerKeys(sodium, SECRET_BYTES) };
}

describe('parseServerSecret', () => {
  it('décode un base64 strict de 32 octets', () => {
    expect(parseServerSecret(SECRET_BASE64)).toEqual(SECRET_BYTES);
  });

  it.each([
    ['chaîne vide', ''],
    ['alphabet invalide', `${SECRET_BASE64.slice(0, -2)}!=`],
    ['base64url (- et _)', SECRET_BASE64.replaceAll('+', '-').replaceAll('/', '_') + '-_'],
    ['16 octets seulement', btoa('a'.repeat(16))],
    ['33 octets', btoa('a'.repeat(33))],
  ])('refuse %s', (_label, value) => {
    expect(errorCode(() => parseServerSecret(value))).toBe('INVALID_INPUT');
  });

  it('refuse un encodage non canonique (bits de bourrage non nuls)', () => {
    // « AQ== » est l'encodage canonique de 0x01 ; « AR== » décode aussi 0x01.
    const canonical = SECRET_BASE64;
    const lastDataChar = canonical.at(-2);
    expect(lastDataChar).toBeDefined();
    const tampered = `${canonical.slice(0, -2)}${lastDataChar === 'A' ? 'B' : 'A'}=`;
    expect(errorCode(() => parseServerSecret(tampered))).toBe('INVALID_INPUT');
  });

  it('refuse une valeur qui n’est pas une chaîne', () => {
    expect(errorCode(() => parseServerSecret(42 as unknown as string))).toBe('INVALID_INPUT');
  });

  it('ne cite jamais la valeur dans le message d’erreur', () => {
    const secretLike = btoa('secret-tres-sensible');
    try {
      parseServerSecret(secretLike);
    } catch (error) {
      expect((error as Error).message).not.toContain(secretLike);
    }
  });
});

describe('deriveServerKeys', () => {
  it('dérive chaque clé par BLAKE2b-256 à clé sur l’étiquette de l’usage (oracle)', async () => {
    const { keys } = await testKeys();
    const expected = (purpose: string): string =>
      toHex(blake2b(utf8(`lueur/server-key/v1/${purpose}`), { key: SECRET_BYTES, dkLen: 32 }));
    expect(toHex(keys.attemptSubject)).toBe(expected('attempt-subject'));
    expect(toHex(keys.auditIp)).toBe(expected('audit-ip'));
    expect(toHex(keys.deviceCookie)).toBe(expected('device-cookie'));
    expect(toHex(keys.mfaRecoveryCode)).toBe(expected('mfa-recovery-code'));
  });

  it('produit quatre clés toutes distinctes', async () => {
    const { keys } = await testKeys();
    const distinct = new Set(Object.values(keys).map((key) => toHex(key as Uint8Array)));
    expect(distinct.size).toBe(4);
  });

  it('refuse un secret de mauvaise taille', async () => {
    const sodium = await loadTestBackend();
    expect(errorCode(() => deriveServerKeys(sodium, new Uint8Array(31)))).toBe('INVALID_INPUT');
  });

  it('convertit une erreur de libsodium en OPERATION_FAILED', async () => {
    const sodium = await loadTestBackend();
    const failing: SodiumBackend = {
      ...sodium,
      genericHash: () => {
        throw new Error('détail interne');
      },
    };
    expect(errorCode(() => deriveServerKeys(failing, SECRET_BYTES))).toBe('OPERATION_FAILED');
  });
});

describe('hashAttemptSubject et hashAuditIp', () => {
  it('suit la construction documentée (oracle BLAKE2b)', async () => {
    const { sodium, keys } = await testKeys();
    const message = concatBytes(
      lengthPrefixed(utf8('lueur/attempt-subject/v1')),
      lengthPrefixed(utf8('email')),
      lengthPrefixed(utf8('alice@example.org')),
    );
    expect(
      toHex(hashAttemptSubject(sodium, keys.attemptSubject, 'email', 'alice@example.org')),
    ).toBe(toHex(blake2b(message, { key: keys.attemptSubject, dkLen: 32 })));
    const ipMessage = concatBytes(
      lengthPrefixed(utf8('lueur/audit-ip/v1')),
      lengthPrefixed(utf8('203.0.113.7')),
    );
    expect(toHex(hashAuditIp(sodium, keys.auditIp, '203.0.113.7'))).toBe(
      toHex(blake2b(ipMessage, { key: keys.auditIp, dkLen: 32 })),
    );
  });

  it('donne 32 octets, stables pour une même entrée', async () => {
    const { sodium, keys } = await testKeys();
    const first = hashAttemptSubject(sodium, keys.attemptSubject, 'ip', '198.51.100.1');
    expect(first).toHaveLength(32);
    expect(hashAttemptSubject(sodium, keys.attemptSubject, 'ip', '198.51.100.1')).toEqual(first);
  });

  it('sépare les natures de sujet : même texte, empreintes différentes', async () => {
    const { sodium, keys } = await testKeys();
    const asEmail = hashAttemptSubject(sodium, keys.attemptSubject, 'email', 'x');
    const asIp = hashAttemptSubject(sodium, keys.attemptSubject, 'ip', 'x');
    const asCookie = hashAttemptSubject(sodium, keys.attemptSubject, 'device-cookie', 'x');
    expect(new Set([toHex(asEmail), toHex(asIp), toHex(asCookie)]).size).toBe(3);
  });

  it('ne relie pas l’IP du journal à l’IP des compteurs (clés et domaines distincts)', async () => {
    const { sodium, keys } = await testKeys();
    expect(toHex(hashAuditIp(sodium, keys.auditIp, '203.0.113.7'))).not.toBe(
      toHex(hashAttemptSubject(sodium, keys.attemptSubject, 'ip', '203.0.113.7')),
    );
  });

  it('change avec la clé (pas un simple hachage public)', async () => {
    const { sodium, keys } = await testKeys();
    const other = new Uint8Array(32).fill(9);
    expect(toHex(hashAttemptSubject(sodium, other, 'email', 'a@b.c'))).not.toBe(
      toHex(hashAttemptSubject(sodium, keys.attemptSubject, 'email', 'a@b.c')),
    );
  });

  it.each([
    ['vide', ''],
    ['trop long', 'a'.repeat(513)],
    ['non textuel', 12 as unknown as string],
  ])('refuse une valeur %s', async (_label, value) => {
    const { sodium, keys } = await testKeys();
    expect(errorCode(() => hashAttemptSubject(sodium, keys.attemptSubject, 'email', value))).toBe(
      'INVALID_INPUT',
    );
    expect(errorCode(() => hashAuditIp(sodium, keys.auditIp, value))).toBe('INVALID_INPUT');
  });

  it('refuse une clé de mauvaise taille', async () => {
    const sodium = await loadTestBackend();
    expect(errorCode(() => hashAttemptSubject(sodium, new Uint8Array(16), 'ip', 'x'))).toBe(
      'INVALID_INPUT',
    );
    expect(errorCode(() => hashAuditIp(sodium, new Uint8Array(16), 'x'))).toBe('INVALID_INPUT');
  });

  it('convertit une erreur de libsodium en OPERATION_FAILED', async () => {
    const { sodium, keys } = await testKeys();
    const failing: SodiumBackend = {
      ...sodium,
      genericHash: () => {
        throw new Error('détail interne');
      },
    };
    expect(errorCode(() => hashAttemptSubject(failing, keys.attemptSubject, 'ip', 'x'))).toBe(
      'OPERATION_FAILED',
    );
    expect(errorCode(() => hashAuditIp(failing, keys.auditIp, 'x'))).toBe('OPERATION_FAILED');
  });
});

describe('cookie d’appareil', () => {
  /**
   * Prépare un compte fictif et son cookie.
   *
   * @returns Implémentation, clés, empreinte de l'email et jeton émis à NOW.
   */
  async function issued(): Promise<{
    sodium: SodiumBackend;
    key: Uint8Array;
    emailHash: Uint8Array;
    token: string;
  }> {
    const { sodium, keys } = await testKeys();
    const emailHash = hashAttemptSubject(sodium, keys.attemptSubject, 'email', 'alice@example.org');
    return {
      sodium,
      key: keys.deviceCookie,
      emailHash,
      token: issueDeviceCookie(sodium, keys.deviceCookie, emailHash, NOW),
    };
  }

  it('émet un jeton base64url de 71 caractères, accepté pour ce compte', async () => {
    const { sodium, key, emailHash, token } = await issued();
    expect(token).toMatch(/^[A-Za-z0-9_-]{71}$/);
    const result = verifyDeviceCookie(sodium, key, token, emailHash, NOW + 10, MAX_AGE);
    expect(result.valid).toBe(true);
    expect(result.valid && result.cookieId).toMatch(/^[0-9a-f]{32}$/);
  });

  it('suit le format v1 documenté (MAC recalculé par l’oracle)', async () => {
    const { key, emailHash, token } = await issued();
    const bytes = Uint8Array.from(atob(token.replaceAll('-', '+').replaceAll('_', '/')), (c) =>
      c.charCodeAt(0),
    );
    expect(bytes).toHaveLength(53);
    expect(bytes[0]).toBe(1);
    expect(new DataView(bytes.buffer).getUint32(17, false)).toBe(NOW);
    const header = bytes.subarray(0, 21);
    const message = concatBytes(
      lengthPrefixed(utf8('lueur/device-cookie/v1')),
      lengthPrefixed(emailHash),
      lengthPrefixed(header),
    );
    expect(toHex(bytes.subarray(21))).toBe(toHex(blake2b(message, { key, dkLen: 32 })));
  });

  it('donne un identifiant différent à chaque cookie', async () => {
    const { sodium, key, emailHash, token } = await issued();
    const other = issueDeviceCookie(sodium, key, emailHash, NOW);
    const first = verifyDeviceCookie(sodium, key, token, emailHash, NOW, MAX_AGE);
    const second = verifyDeviceCookie(sodium, key, other, emailHash, NOW, MAX_AGE);
    expect(first.valid && second.valid && first.cookieId !== second.cookieId).toBe(true);
  });

  it('refuse le cookie pour un autre compte', async () => {
    const { sodium, key, token } = await issued();
    const otherAccount = new Uint8Array(32).fill(7);
    expect(verifyDeviceCookie(sodium, key, token, otherAccount, NOW, MAX_AGE).valid).toBe(false);
  });

  it('refuse un cookie signé par une autre clé', async () => {
    const { sodium, emailHash, token } = await issued();
    expect(
      verifyDeviceCookie(sodium, new Uint8Array(32).fill(3), token, emailHash, NOW, MAX_AGE).valid,
    ).toBe(false);
  });

  it('refuse un cookie expiré, et l’accepte juste avant l’échéance', async () => {
    const { sodium, key, emailHash, token } = await issued();
    expect(verifyDeviceCookie(sodium, key, token, emailHash, NOW + MAX_AGE, MAX_AGE).valid).toBe(
      true,
    );
    expect(
      verifyDeviceCookie(sodium, key, token, emailHash, NOW + MAX_AGE + 1, MAX_AGE).valid,
    ).toBe(false);
  });

  it('tolère 60 s d’avance d’horloge, pas plus', async () => {
    const { sodium, key, emailHash, token } = await issued();
    expect(verifyDeviceCookie(sodium, key, token, emailHash, NOW - 60, MAX_AGE).valid).toBe(true);
    expect(verifyDeviceCookie(sodium, key, token, emailHash, NOW - 61, MAX_AGE).valid).toBe(false);
  });

  it('refuse toute altération d’un octet (en-tête ou MAC)', async () => {
    const { sodium, key, emailHash, token } = await issued();
    const bytes = Uint8Array.from(atob(token.replaceAll('-', '+').replaceAll('_', '/')), (c) =>
      c.charCodeAt(0),
    );
    for (const index of [1, 17, 20, 21, 52]) {
      const tampered = bytes.slice();
      tampered[index] = (tampered[index] ?? 0) ^ 0x01;
      const encoded = btoa(String.fromCharCode(...tampered))
        .replaceAll('+', '-')
        .replaceAll('/', '_')
        .replace(/=+$/, '');
      expect(verifyDeviceCookie(sodium, key, encoded, emailHash, NOW, MAX_AGE).valid).toBe(false);
    }
  });

  it.each([
    ['vide', ''],
    ['caractères interdits', 'abc$def'],
    ['base64 standard avec bourrage', 'AAAA=='],
    ['trop court', 'AQID'],
    ['de longueur impossible en base64', 'AAAAA'],
    ['non canonique', `${'A'.repeat(70)}B`],
    ['version inconnue', 'Ag' + 'A'.repeat(69)],
    ['non textuel', 7 as unknown as string],
  ])('refuse un jeton %s sans lever d’exception', async (_label, value) => {
    const { sodium, key, emailHash } = await issued();
    expect(verifyDeviceCookie(sodium, key, value, emailHash, NOW, MAX_AGE).valid).toBe(false);
  });

  it('refuse une date d’émission invalide à l’émission', async () => {
    const { sodium, key, emailHash } = await issued();
    for (const now of [-1, 1.5, 2 ** 32]) {
      expect(errorCode(() => issueDeviceCookie(sodium, key, emailHash, now))).toBe('INVALID_INPUT');
    }
  });

  it('refuse une clé ou une empreinte mal formée (erreur du serveur)', async () => {
    const { sodium, key, emailHash, token } = await issued();
    expect(errorCode(() => issueDeviceCookie(sodium, new Uint8Array(1), emailHash, NOW))).toBe(
      'INVALID_INPUT',
    );
    expect(errorCode(() => issueDeviceCookie(sodium, key, new Uint8Array(1), NOW))).toBe(
      'INVALID_INPUT',
    );
    expect(
      errorCode(() => verifyDeviceCookie(sodium, new Uint8Array(1), token, emailHash, NOW, 1)),
    ).toBe('INVALID_INPUT');
    expect(errorCode(() => verifyDeviceCookie(sodium, key, token, new Uint8Array(1), NOW, 1))).toBe(
      'INVALID_INPUT',
    );
  });

  it('convertit une panne de l’aléa en RANDOM_SOURCE_UNAVAILABLE', async () => {
    const { sodium, key, emailHash } = await issued();
    const failing: SodiumBackend = {
      ...sodium,
      randomBytes: () => {
        throw new Error('détail interne');
      },
    };
    expect(errorCode(() => issueDeviceCookie(failing, key, emailHash, NOW))).toBe(
      'RANDOM_SOURCE_UNAVAILABLE',
    );
  });

  it('convertit une erreur de libsodium en OPERATION_FAILED', async () => {
    const { sodium, key, emailHash } = await issued();
    const failing: SodiumBackend = {
      ...sodium,
      genericHash: () => {
        throw new Error('détail interne');
      },
    };
    expect(errorCode(() => issueDeviceCookie(failing, key, emailHash, NOW))).toBe(
      'OPERATION_FAILED',
    );
  });
});

describe('Have I Been Pwned', () => {
  it('calcule le SHA-1 majuscule et le découpe 5 + 35 (oracle)', () => {
    const expected = toHex(sha1(utf8('correct horse battery staple'))).toUpperCase();
    const query = prepareHibpRangeQuery('correct horse battery staple');
    expect(query.prefix).toBe(expected.slice(0, 5));
    expect(query.suffix).toBe(expected.slice(5));
    expect(query.prefix).toHaveLength(5);
    expect(query.suffix).toHaveLength(35);
  });

  it('encode le mot de passe en UTF-8', () => {
    const expected = toHex(sha1(utf8('mötdepässe-été'))).toUpperCase();
    const query = prepareHibpRangeQuery('mötdepässe-été');
    expect(`${query.prefix}${query.suffix}`).toBe(expected);
  });

  it('refuse un mot de passe vide ou non textuel', () => {
    expect(errorCode(() => prepareHibpRangeQuery(''))).toBe('INVALID_INPUT');
    expect(errorCode(() => prepareHibpRangeQuery(undefined as unknown as string))).toBe(
      'INVALID_INPUT',
    );
  });

  it('trouve le suffixe dans la réponse, sans tenir compte de la casse ni des CRLF', () => {
    const { suffix } = prepareHibpRangeQuery('password');
    const body = `0018A45C4D1DEF81644B54AB7F969B88D65:1\r\n${suffix.toLowerCase()}:9545824\r\nZZZ:3`;
    expect(isSuffixInHibpRange(body, suffix)).toBe(true);
  });

  it('ignore les lignes de bourrage (nombre 0) et les lignes mal formées', () => {
    const { suffix } = prepareHibpRangeQuery('password');
    expect(isSuffixInHibpRange(`${suffix}:0\nligne sans séparateur\n`, suffix)).toBe(false);
    expect(isSuffixInHibpRange(`${suffix}:abc`, suffix)).toBe(false);
  });

  it('renvoie false si le suffixe est absent', () => {
    expect(isSuffixInHibpRange('AAAA:1\nBBBB:2', 'CCCC')).toBe(false);
  });
});

describe('createServerCrypto et loadServerCrypto', () => {
  it('expose des fonctions liées aux clés, identiques aux fonctions de base', async () => {
    const sodium = await loadTestBackend();
    const keys = deriveServerKeys(sodium, SECRET_BYTES);
    const serverCrypto = await loadServerCrypto(SECRET_BASE64);

    expect(serverCrypto.hashAttemptSubject('email', 'a@b.c')).toEqual(
      hashAttemptSubject(sodium, keys.attemptSubject, 'email', 'a@b.c'),
    );
    expect(serverCrypto.hashAuditIp('192.0.2.1')).toEqual(
      hashAuditIp(sodium, keys.auditIp, '192.0.2.1'),
    );

    const emailHash = serverCrypto.hashAttemptSubject('email', 'a@b.c');
    const token = serverCrypto.issueDeviceCookie(emailHash, NOW);
    expect(
      verifyDeviceCookie(sodium, keys.deviceCookie, token, emailHash, NOW, MAX_AGE).valid,
    ).toBe(true);
    expect(serverCrypto.verifyDeviceCookie(token, emailHash, NOW, MAX_AGE).valid).toBe(true);

    const query = serverCrypto.prepareHibpRangeQuery('x');
    expect(serverCrypto.isSuffixInHibpRange(`${query.suffix}:1`, query.suffix)).toBe(true);
  });

  it('n’expose aucune clé et gèle l’objet', async () => {
    const serverCrypto = createServerCrypto(await loadTestBackend(), SECRET_BASE64);
    expect(Object.isFrozen(serverCrypto)).toBe(true);
    for (const value of Object.values(serverCrypto)) {
      expect(typeof value).toBe('function');
    }
  });

  it('refuse un secret invalide', async () => {
    const sodium = await loadTestBackend();
    expect(errorCode(() => createServerCrypto(sodium, 'trop-court'))).toBe('INVALID_INPUT');
  });
});
