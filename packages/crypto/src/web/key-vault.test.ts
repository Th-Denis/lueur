/**
 * Tests du coffre local des clés (étape 3c-1), avec le WebCrypto de Node et
 * un stockage en mémoire ; le stockage IndexedDB réel est testé dans
 * Chromium (indexeddb-storage.browser-test.ts).
 *
 * Règles protégées : clé AES-GCM non extractable, aller-retour exact des
 * clés, enregistrement lié au compte (données associées), refus d'un
 * enregistrement altéré, effacement de la sérialisation en clair, aucune
 * erreur brute relayée ; depuis l'ADR 0027, phrase à noter plus tard :
 * aller-retour des mots, liaison au jeu de clés actif, emplacement propre
 * (données associées), validation à l'écriture et à la relecture, effacement.
 */
import { wordlist as FRENCH_BIP39_WORDLIST } from '@scure/bip39/wordlists/french.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CryptoError } from '../errors';
import { generateUserKeyPairs, type UserKeyPairs } from '../keys';
import { generateRecoveryPhrase } from '../recovery';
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

  it('indique la présence des clés actives sans les déchiffrer (hasActiveKeys)', async () => {
    // Arrange : espion sur le déchiffrement AES-GCM.
    const { keys, vault } = await setUp();
    const decrypt = vi.spyOn(globalThis.crypto.subtle, 'decrypt');
    expect(await vault.hasActiveKeys(USER_ID)).toBe(false);

    // Act
    await vault.save(USER_ID, keys);

    // Assert : présentes, sans aucun déchiffrement ; absentes après oubli.
    expect(await vault.hasActiveKeys(USER_ID)).toBe(true);
    expect(decrypt).not.toHaveBeenCalled();
    await vault.remove(USER_ID);
    expect(await vault.hasActiveKeys(USER_ID)).toBe(false);
    await expect(vault.hasActiveKeys('pas-un-uuid')).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    decrypt.mockRestore();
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
      () => vault.hasActiveKeys(USER_ID),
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

describe('phrase à noter plus tard (ADR 0027, D2)', () => {
  /** Clé de stockage de l'emplacement de la phrase. */
  const PHRASE_KEY = `${USER_ID}#recovery-phrase`;

  /**
   * Coffre de test avec des clés actives et une phrase liée à ces clés.
   *
   * @returns Le contexte de `setUp`, la phrase et ses mots.
   */
  async function setUpWithPhrase(): Promise<
    Awaited<ReturnType<typeof setUp>> & { words: readonly string[] }
  > {
    const context = await setUp();
    const words = generateRecoveryPhrase(context.sodium);
    await context.vault.save(USER_ID, context.keys);
    await context.vault.savePendingRecoveryPhrase(USER_ID, {
      words,
      signingPublicKey: context.keys.signing.publicKey,
    });
    return { ...context, words };
  }

  it('restitue exactement les mots (accents compris) liés aux clés actives', async () => {
    const { keys, vault, words } = await setUpWithPhrase();
    const loaded = await vault.loadPendingRecoveryPhrase(USER_ID);
    expect(loaded).toEqual({
      status: 'ok',
      phrase: { words, signingPublicKey: keys.signing.publicKey },
    });
    expect(await vault.hasPendingRecoveryPhrase(USER_ID)).toBe(true);
  });

  it('accepte des mots saisis sans accents et les rend sous leur forme affichée', async () => {
    const { keys, vault } = await setUp();
    await vault.save(USER_ID, keys);
    const shown = FRENCH_BIP39_WORDLIST.slice(1000, 1012);
    const typed = shown.map((word) => word.normalize('NFKD').replace(/\p{M}/gu, '').toUpperCase());
    await vault.savePendingRecoveryPhrase(USER_ID, {
      words: typed,
      signingPublicKey: keys.signing.publicKey,
    });
    expect(await vault.loadPendingRecoveryPhrase(USER_ID)).toMatchObject({
      status: 'ok',
      phrase: { words: shown },
    });
  });

  it('chiffre la phrase avec une clé non extractable, sans aucun mot ni index en clair', async () => {
    const { records, words } = await setUpWithPhrase();
    const record = records.get(PHRASE_KEY);
    expect(record?.wrappingKey.extractable).toBe(false);
    expect(record?.wrappingKey.usages.sort()).toEqual(['decrypt', 'encrypt']);
    expect(record?.iv).toHaveLength(12);
    // 57 octets chiffrés + étiquette de 16 octets.
    expect(record?.ciphertext).toHaveLength(73);
    const stored = Buffer.from(record?.ciphertext ?? []).toString('latin1');
    for (const word of words) {
      expect(stored).not.toContain(word);
    }
    // Les clés actives sont intactes, dans leur propre emplacement.
    expect(records.has(USER_ID)).toBe(true);
  });

  it('distingue phrase absente, sans clés actives, et périmée (autre jeu de clés)', async () => {
    const { sodium, keys, vault } = await setUp();
    // Emplacement vide.
    expect(await vault.loadPendingRecoveryPhrase(USER_ID)).toEqual({ status: 'absent' });
    expect(await vault.hasPendingRecoveryPhrase(USER_ID)).toBe(false);
    // Phrase enregistrée avant la publication : pas encore de clés actives.
    await vault.savePendingRecoveryPhrase(USER_ID, {
      words: generateRecoveryPhrase(sodium),
      signingPublicKey: keys.signing.publicKey,
    });
    expect(await vault.loadPendingRecoveryPhrase(USER_ID)).toEqual({ status: 'no_active_keys' });
    // Clés actives d'un autre jeu : phrase périmée, jamais montrée.
    await vault.save(USER_ID, generateUserKeyPairs(sodium));
    expect(await vault.loadPendingRecoveryPhrase(USER_ID)).toEqual({ status: 'stale' });
    // L'emplacement existe toujours : l'appelant décide de l'effacer.
    expect(await vault.hasPendingRecoveryPhrase(USER_ID)).toBe(true);
  });

  it('efface les clés privées relues pour la comparaison, et le clair de la phrase', async () => {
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
    wiped.length = 0;
    await vault.savePendingRecoveryPhrase(USER_ID, {
      words: generateRecoveryPhrase(sodium),
      signingPublicKey: keys.signing.publicKey,
    });
    // Sérialisation d'origine puis copie transmise à WebCrypto.
    expect(wiped).toEqual([57, 57]);
    wiped.length = 0;
    await vault.loadPendingRecoveryPhrase(USER_ID);
    // Clair de la phrase, clair des clés actives, puis les deux clés privées.
    expect(wiped).toEqual([57, 161, 64, 32]);
  });

  it('efface l’emplacement, et remove oublie aussi la phrase', async () => {
    const { vault } = await setUpWithPhrase();
    await vault.clearPendingRecoveryPhrase(USER_ID);
    expect(await vault.hasPendingRecoveryPhrase(USER_ID)).toBe(false);
    expect(await vault.load(USER_ID)).not.toBeNull();
    const again = await setUpWithPhrase();
    await again.vault.remove(USER_ID);
    expect(await again.vault.hasPendingRecoveryPhrase(USER_ID)).toBe(false);
    expect(again.records.size).toBe(0);
  });

  it('refuse un enregistrement déplacé d’un autre emplacement ou d’un autre compte', async () => {
    const { keys, records, vault } = await setUpWithPhrase();
    const phrase = records.get(PHRASE_KEY);
    const active = records.get(USER_ID);
    if (phrase === undefined || active === undefined) {
      throw new Error('Enregistrement absent.');
    }
    // Phrase recopiée dans l'emplacement actif ou en attente : refusée.
    records.set(USER_ID, phrase);
    expect(await rejectionCode(() => vault.load(USER_ID))).toBe('DECRYPTION_FAILED');
    records.set(`${USER_ID}#pending`, phrase);
    expect(await rejectionCode(() => vault.loadPending(USER_ID))).toBe('DECRYPTION_FAILED');
    // Clés actives recopiées dans l'emplacement de la phrase : refusées.
    records.set(USER_ID, active);
    records.set(PHRASE_KEY, active);
    expect(await rejectionCode(() => vault.loadPendingRecoveryPhrase(USER_ID))).toBe(
      'DECRYPTION_FAILED',
    );
    // Phrase recopiée sous un autre compte : refusée.
    records.set(`${OTHER_USER_ID}#recovery-phrase`, phrase);
    await vault.save(OTHER_USER_ID, keys);
    expect(await rejectionCode(() => vault.loadPendingRecoveryPhrase(OTHER_USER_ID))).toBe(
      'DECRYPTION_FAILED',
    );
  });

  it('refuse un contenu déchiffré de taille, de version ou d’index inattendus', async () => {
    const sodium = await loadTestBackend();
    const { storage, records } = memoryStorage();
    const subtle = globalThis.crypto.subtle;
    const vault = createKeyVault({ sodium, subtle, storage });
    const wrappingKey = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
      'encrypt',
      'decrypt',
    ]);
    const iv = new Uint8Array(12);
    const additionalData = new TextEncoder().encode(
      `lueur/local-key-vault/v1|${USER_ID}|recovery-phrase`,
    );
    // Index 2 048 (0x0800) au dernier mot : hors de la liste.
    const outOfList = new Uint8Array(57).fill(0);
    outOfList[0] = 1;
    outOfList[55] = 0x08;
    const wrongVersion = new Uint8Array(57).fill(0);
    wrongVersion[0] = 2;
    for (const content of [new Uint8Array(56).fill(1), wrongVersion, outOfList]) {
      const ciphertext = new Uint8Array(
        await subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, wrappingKey, content),
      );
      records.set(`${USER_ID}#recovery-phrase`, { version: 1, wrappingKey, iv, ciphertext });
      expect(await rejectionCode(() => vault.loadPendingRecoveryPhrase(USER_ID))).toBe(
        'DECRYPTION_FAILED',
      );
    }
  });

  it('refuse une phrase mal formée ou une clé publique de mauvaise taille, sans rien écrire', async () => {
    const { keys, records, vault } = await setUp();
    const valid = FRENCH_BIP39_WORDLIST.slice(0, 12);
    const signingPublicKey = keys.signing.publicKey;
    for (const phrase of [
      { words: valid.slice(0, 11), signingPublicKey },
      { words: [...valid.slice(0, 11), 'zzzinconnu'], signingPublicKey },
      { words: 'abaisser' as unknown as string[], signingPublicKey },
      { words: valid, signingPublicKey: new Uint8Array(31) },
    ]) {
      expect(await rejectionCode(() => vault.savePendingRecoveryPhrase(USER_ID, phrase))).toBe(
        'INVALID_INPUT',
      );
    }
    expect(
      await rejectionCode(() =>
        vault.savePendingRecoveryPhrase('x', { words: valid, signingPublicKey }),
      ),
    ).toBe('INVALID_INPUT');
    for (const operation of [
      () => vault.loadPendingRecoveryPhrase('x'),
      () => vault.hasPendingRecoveryPhrase('x'),
      () => vault.clearPendingRecoveryPhrase('x'),
    ]) {
      expect(await rejectionCode(operation)).toBe('INVALID_INPUT');
    }
    expect(records.size).toBe(0);
  });

  it('ne relaie aucune erreur brute du stockage, et signale l’absence d’aléa', async () => {
    const sodium = await loadTestBackend();
    const failing: KeyVaultStorage = {
      get: () => Promise.reject(new Error('quota secret')),
      put: () => Promise.reject(new Error('quota secret')),
      delete: () => Promise.reject(new Error('quota secret')),
    };
    const vault = createKeyVault({ sodium, subtle: globalThis.crypto.subtle, storage: failing });
    const keys = generateUserKeyPairs(sodium);
    const phrase = {
      words: generateRecoveryPhrase(sodium),
      signingPublicKey: keys.signing.publicKey,
    };
    for (const operation of [
      () => vault.savePendingRecoveryPhrase(USER_ID, phrase),
      () => vault.loadPendingRecoveryPhrase(USER_ID),
      () => vault.hasPendingRecoveryPhrase(USER_ID),
      () => vault.clearPendingRecoveryPhrase(USER_ID),
    ]) {
      expect(await rejectionCode(operation)).toBe('OPERATION_FAILED');
    }
    const { storage } = memoryStorage();
    const broken: SodiumBackend = {
      ...sodium,
      randomBytes: () => {
        throw new Error('pas d’aléa');
      },
    };
    const noRandom = createKeyVault({ sodium: broken, subtle: globalThis.crypto.subtle, storage });
    expect(await rejectionCode(() => noRandom.savePendingRecoveryPhrase(USER_ID, phrase))).toBe(
      'RANDOM_SOURCE_UNAVAILABLE',
    );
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
