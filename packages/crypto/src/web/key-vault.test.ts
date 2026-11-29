/**
 * Tests du coffre local des clés (étape 3c-1), avec le WebCrypto de Node et
 * un stockage en mémoire ; le stockage IndexedDB réel est testé dans
 * Chromium (indexeddb-storage.browser-test.ts).
 *
 * Règles protégées : clé AES-GCM non extractable, aller-retour exact des
 * clés, enregistrement lié au compte (données associées), refus d'un
 * enregistrement altéré, effacement de la sérialisation en clair, aucune
 * erreur brute relayée.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CryptoError } from '../errors';
import { generateUserKeyPairs, type UserKeyPairs } from '../keys';
import type { SodiumBackend } from '../sodium/sodium-backend';
import { loadTestBackend } from '../test-support';
import { openBrowserKeyVault } from './index';
import { createKeyVault, type KeyVaultRecord, type KeyVaultStorage } from './key-vault';

/** Comptes fictifs. */
const USER_ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const OTHER_USER_ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c';

/**
 * Stockage en mémoire, qui garde les enregistrements tels quels.
 *
 * @returns Le stockage et sa table interne.
 */
function memoryStorage(): { storage: KeyVaultStorage; records: Map<string, KeyVaultRecord> } {
  const records = new Map<string, KeyVaultRecord>();
  return {
    records,
    storage: {
      get: (userId) => Promise.resolve(records.get(userId)),
      put: (userId, record) => {
        records.set(userId, record);
        return Promise.resolve();
      },
      delete: (userId) => {
        records.delete(userId);
        return Promise.resolve();
      },
    },
  };
}

/**
 * Renvoie le code d'une `CryptoError` rejetée par `operation`.
 *
 * @param operation - Opération censée échouer.
 * @returns Le code de l'erreur.
 */
async function rejectionCode(operation: () => Promise<unknown>): Promise<string> {
  try {
    await operation();
  } catch (error) {
    if (error instanceof CryptoError) {
      return error.code;
    }
    throw error;
  }
  throw new Error('Aucune erreur levée.');
}

/**
 * Coffre de test et ses dépendances.
 *
 * @returns libsodium, clés, stockage et coffre.
 */
async function setUp(): Promise<{
  sodium: SodiumBackend;
  keys: UserKeyPairs;
  records: Map<string, KeyVaultRecord>;
  storage: KeyVaultStorage;
  vault: ReturnType<typeof createKeyVault>;
}> {
  const sodium = await loadTestBackend();
  const { storage, records } = memoryStorage();
  const vault = createKeyVault({ sodium, subtle: globalThis.crypto.subtle, storage });
  return { sodium, keys: generateUserKeyPairs(sodium), records, storage, vault };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('createKeyVault', () => {
  it('restitue exactement les clés enregistrées', async () => {
    const { keys, vault } = await setUp();
    await vault.save(USER_ID, keys);
    expect(await vault.load(USER_ID)).toEqual(keys);
  });

  it('stocke une clé AES-GCM non extractable et aucun octet de clé privée en clair', async () => {
    const { keys, records, vault } = await setUp();
    await vault.save(USER_ID, keys);
    const record = records.get(USER_ID);
    expect(record?.wrappingKey.extractable).toBe(false);
    expect(record?.wrappingKey.algorithm).toMatchObject({ name: 'AES-GCM', length: 256 });
    expect(record?.wrappingKey.usages.sort()).toEqual(['decrypt', 'encrypt']);
    expect(record?.iv).toHaveLength(12);
    // 161 octets chiffrés + étiquette de 16 octets.
    expect(record?.ciphertext).toHaveLength(177);
    const stored = Buffer.from(record?.ciphertext ?? []).toString('hex');
    expect(stored).not.toContain(Buffer.from(keys.signing.privateKey).toString('hex'));
    await expect(
      globalThis.crypto.subtle.exportKey('raw', record?.wrappingKey ?? ({} as CryptoKey)),
    ).rejects.toThrow();
  });

  it('renvoie null pour un compte sans clés sur cet appareil', async () => {
    const { vault } = await setUp();
    expect(await vault.load(USER_ID)).toBeNull();
  });

  it('refuse un enregistrement recopié sous un autre compte (données associées)', async () => {
    const { keys, records, vault } = await setUp();
    await vault.save(USER_ID, keys);
    const record = records.get(USER_ID);
    if (record === undefined) {
      throw new Error('Enregistrement absent.');
    }
    records.set(OTHER_USER_ID, record);
    expect(await rejectionCode(() => vault.load(OTHER_USER_ID))).toBe('DECRYPTION_FAILED');
  });

  it('refuse un chiffré altéré, un nonce altéré ou une version inconnue', async () => {
    const { keys, records, vault } = await setUp();
    await vault.save(USER_ID, keys);
    const record = records.get(USER_ID);
    if (record === undefined) {
      throw new Error('Enregistrement absent.');
    }
    const flipped = record.ciphertext.slice();
    flipped[0] = (flipped[0] ?? 0) ^ 1;
    const otherIv = record.iv.slice();
    otherIv[0] = (otherIv[0] ?? 0) ^ 1;
    for (const altered of [
      { ...record, ciphertext: flipped },
      { ...record, iv: otherIv },
      { ...record, version: 2 },
    ]) {
      records.set(USER_ID, altered);
      expect(await rejectionCode(() => vault.load(USER_ID))).toBe('DECRYPTION_FAILED');
    }
  });

  it('refuse un contenu déchiffré de taille ou de version inattendue', async () => {
    const sodium = await loadTestBackend();
    const { storage, records } = memoryStorage();
    const subtle = globalThis.crypto.subtle;
    const vault = createKeyVault({ sodium, subtle, storage });
    // Enregistrement chiffré correctement, mais d'un contenu non conforme.
    const wrappingKey = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
      'encrypt',
      'decrypt',
    ]);
    const iv = new Uint8Array(12);
    const additionalData = new TextEncoder().encode(`lueur/local-key-vault/v1|${USER_ID}`);
    for (const content of [new Uint8Array(160).fill(1), new Uint8Array(161).fill(2)]) {
      const ciphertext = new Uint8Array(
        await subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, wrappingKey, content),
      );
      records.set(USER_ID, { version: 1, wrappingKey, iv, ciphertext });
      expect(await rejectionCode(() => vault.load(USER_ID))).toBe('DECRYPTION_FAILED');
    }
  });

  it('remplace les clés précédentes et oublie un compte', async () => {
    const { sodium, keys, vault } = await setUp();
    await vault.save(USER_ID, keys);
    const newer = generateUserKeyPairs(sodium);
    await vault.save(USER_ID, newer);
    expect(await vault.load(USER_ID)).toEqual(newer);
    await vault.remove(USER_ID);
    expect(await vault.load(USER_ID)).toBeNull();
  });

  it('efface la sérialisation en clair (deux tampons à l’enregistrement, un à la lecture)', async () => {
    const { sodium, keys, storage } = await setUp();
    const wiped: number[] = [];
    const spied: SodiumBackend = {
      ...sodium,
      wipe: (buffer) => {
        wiped.push(buffer.length);
        sodium.wipe(buffer);
      },
    };
    const vault = createKeyVault({ sodium: spied, subtle: globalThis.crypto.subtle, storage });
    await vault.save(USER_ID, keys);
    expect(wiped).toEqual([161, 161]);
    await vault.load(USER_ID);
    expect(wiped).toEqual([161, 161, 161]);
  });

  it('refuse un identifiant de compte non canonique et des clés mal formées', async () => {
    const { keys, vault } = await setUp();
    expect(await rejectionCode(() => vault.save(USER_ID.toUpperCase(), keys))).toBe(
      'INVALID_INPUT',
    );
    expect(await rejectionCode(() => vault.load('x'))).toBe('INVALID_INPUT');
    expect(await rejectionCode(() => vault.remove('x'))).toBe('INVALID_INPUT');
    const broken = { ...keys, signing: { ...keys.signing, privateKey: new Uint8Array(32) } };
    expect(await rejectionCode(() => vault.save(USER_ID, broken))).toBe('INVALID_INPUT');
  });

  it('ne relaie aucune erreur brute du navigateur ou du stockage', async () => {
    const sodium = await loadTestBackend();
    const failing: KeyVaultStorage = {
      get: () => Promise.reject(new Error('quota secret')),
      put: () => Promise.reject(new Error('quota secret')),
      delete: () => Promise.reject(new Error('quota secret')),
    };
    const vault = createKeyVault({ sodium, subtle: globalThis.crypto.subtle, storage: failing });
    const keys = generateUserKeyPairs(sodium);
    for (const operation of [
      () => vault.save(USER_ID, keys),
      () => vault.load(USER_ID),
      () => vault.remove(USER_ID),
    ]) {
      expect(await rejectionCode(operation)).toBe('OPERATION_FAILED');
    }
  });

  it('signale l’absence d’aléa sans masquer le code d’erreur', async () => {
    const { sodium, keys, storage } = await setUp();
    const broken: SodiumBackend = {
      ...sodium,
      randomBytes: () => {
        throw new Error('pas d’aléa');
      },
    };
    const vault = createKeyVault({ sodium: broken, subtle: globalThis.crypto.subtle, storage });
    expect(await rejectionCode(() => vault.save(USER_ID, keys))).toBe('RANDOM_SOURCE_UNAVAILABLE');
  });
});

describe('emplacement en attente (relecture 3c-1, N1)', () => {
  it('garde les clés actives intactes tant que l’attente n’est pas promue', async () => {
    const { sodium, keys, vault } = await setUp();
    await vault.save(USER_ID, keys);
    const fresh = generateUserKeyPairs(sodium);
    await vault.savePending(USER_ID, fresh);
    expect(await vault.load(USER_ID)).toEqual(keys);
    expect(await vault.loadPending(USER_ID)).toEqual(fresh);
  });

  it('promeut l’attente en clés actives, puis la vide', async () => {
    const { sodium, keys, vault } = await setUp();
    await vault.save(USER_ID, keys);
    const fresh = generateUserKeyPairs(sodium);
    await vault.savePending(USER_ID, fresh);
    expect(await vault.promotePending(USER_ID)).toBe(true);
    expect(await vault.load(USER_ID)).toEqual(fresh);
    expect(await vault.loadPending(USER_ID)).toBeNull();
  });

  it('ne promeut rien sans attente, et l’abandon n’efface que l’attente', async () => {
    const { sodium, keys, vault } = await setUp();
    await vault.save(USER_ID, keys);
    expect(await vault.promotePending(USER_ID)).toBe(false);
    await vault.savePending(USER_ID, generateUserKeyPairs(sodium));
    await vault.discardPending(USER_ID);
    expect(await vault.loadPending(USER_ID)).toBeNull();
    expect(await vault.load(USER_ID)).toEqual(keys);
  });

  it('refuse un enregistrement déplacé de l’attente vers l’emplacement actif', async () => {
    const { keys, records, vault } = await setUp();
    await vault.savePending(USER_ID, keys);
    const pending = records.get(`${USER_ID}#pending`);
    if (pending === undefined) {
      throw new Error('Attente absente.');
    }
    records.set(USER_ID, pending);
    expect(await rejectionCode(() => vault.load(USER_ID))).toBe('DECRYPTION_FAILED');
  });

  it('remove oublie les deux emplacements', async () => {
    const { sodium, keys, vault } = await setUp();
    await vault.save(USER_ID, keys);
    await vault.savePending(USER_ID, generateUserKeyPairs(sodium));
    await vault.remove(USER_ID);
    expect(await vault.load(USER_ID)).toBeNull();
    expect(await vault.loadPending(USER_ID)).toBeNull();
  });
});

describe('forme des enregistrements relus (relecture 3c-1, N5)', () => {
  it.each([
    ['valeur non objet', 'texte'],
    ['valeur nulle', null],
    ['nonce absent', { version: 1, wrappingKey: {}, ciphertext: new Uint8Array(177) }],
    [
      'nonce de mauvaise taille',
      { version: 1, wrappingKey: {}, iv: new Uint8Array(11), ciphertext: new Uint8Array(177) },
    ],
    [
      'chiffré non binaire',
      { version: 1, wrappingKey: {}, iv: new Uint8Array(12), ciphertext: 'x' },
    ],
    ['clé absente', { version: 1, iv: new Uint8Array(12), ciphertext: new Uint8Array(177) }],
  ])('refuse sans TypeError : %s', async (_label, value) => {
    const { records, vault } = await setUp();
    records.set(USER_ID, value as unknown as KeyVaultRecord);
    expect(await rejectionCode(() => vault.load(USER_ID))).toBe('DECRYPTION_FAILED');
  });
});

describe('openBrowserKeyVault', () => {
  it('assemble un coffre avec le WebCrypto et l’IndexedDB du navigateur', async () => {
    // IndexedDB n'existe pas dans Node : une fabrique factice suffit, car
    // l'ouverture du coffre n'accède pas encore à la base.
    vi.stubGlobal('indexedDB', {});
    const vault = await openBrowserKeyVault();
    expect(typeof vault.save).toBe('function');
    expect(typeof vault.load).toBe('function');
    expect(typeof vault.remove).toBe('function');
  });
});
