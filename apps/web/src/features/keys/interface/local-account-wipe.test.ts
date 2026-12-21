/**
 * Tests de l'effacement local d'un compte dans le navigateur (ADR 0049, D2 ;
 * relecture 5c-1, N5 ; revue ASVS 8d-3, exigence 14.3.1), avec un faux coffre
 * des clés et un faux localStorage (aucun IndexedDB, aucun navigateur).
 *
 * Cas couverts :
 * - ordre : le coffre des clés est effacé (pour le compte visé) AVANT les
 *   traces locales ; `wiped` si les deux réussissent ;
 * - coffre impossible à ouvrir ou à effacer → `keys_not_wiped`, et AUCUNE
 *   trace effacée (l'appelant ne doit pas croire l'appareil propre) ;
 * - traces impossibles à effacer (stockage qui lève) → `traces_not_wiped`,
 *   après l'effacement du coffre ; la fonction ne lève jamais ;
 * - les cinq préfixes de traces (épingles des clés, révisions des titres et
 *   des photos, cases vues, révisions de réaction) sont effacés pour le
 *   compte, clé seule ou suivie d'un suffixe ; ceux d'un autre compte (même
 *   s'il commence pareil) et les entrées étrangères restent intacts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ITEM_REVISION_PREFIX,
  TITLE_REVISION_PREFIX,
} from '../../calendars/interface/title-copies';
import { ITEM_SEEN_PREFIX } from '../../calendars/interface/seen-items';
import { KEY_PIN_PREFIX } from '../../contacts/interface/key-pins';
import { REACTION_REVISION_PREFIX } from '../../reactions/interface/reaction-copies';

const vault = vi.hoisted(() => ({
  open: vi.fn(),
  remove: vi.fn(),
  /** Journal ordonné : coffre et stockage. */
  calls: [] as string[],
}));

vi.mock('@lueur/crypto/web', () => ({
  openBrowserKeyVault: vault.open,
}));

import { ACCOUNT_TRACE_PREFIXES, wipeAccountFromThisBrowser } from './local-account-wipe';

/** Compte effacé. */
const USER_ID = '0190f0f0-0000-7000-8000-000000000001';
/** Autre compte du même navigateur, dont l'identifiant commence pareil. */
const OTHER_USER_ID = '0190f0f0-0000-7000-8000-0000000000012';

/** Les cinq préfixes attendus, écrits ici pour qu'un oubli dans la liste se voie. */
const EXPECTED_PREFIXES = [
  KEY_PIN_PREFIX,
  TITLE_REVISION_PREFIX,
  ITEM_REVISION_PREFIX,
  ITEM_SEEN_PREFIX,
  REACTION_REVISION_PREFIX,
];

/**
 * Faux localStorage ordonné, qui note ses suppressions dans le journal.
 *
 * @param initial - Entrées présentes au départ.
 * @returns Le stockage et la carte de ses entrées.
 */
function fakeStorage(initial: readonly string[]) {
  const entries = new Map(initial.map((key) => [key, 'valeur']));
  const storage = {
    get length() {
      return entries.size;
    },
    key: (index: number) => [...entries.keys()][index] ?? null,
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => {
      entries.set(key, value);
    },
    removeItem: (key: string) => {
      vault.calls.push(`storage.remove ${key}`);
      entries.delete(key);
    },
  };
  return { storage, entries };
}

/**
 * Entrées d'un compte pour chaque préfixe : clé seule et clé suffixée.
 *
 * @param userId - Compte.
 * @returns Les clés de localStorage.
 */
function traceKeysOf(userId: string): string[] {
  return EXPECTED_PREFIXES.flatMap((prefix) => [`${prefix}:${userId}`, `${prefix}:${userId}:x`]);
}

beforeEach(() => {
  vault.calls.length = 0;
  vault.remove.mockReset();
  vault.remove.mockImplementation((userId: string) => {
    vault.calls.push(`vault.remove ${userId}`);
    return Promise.resolve();
  });
  vault.open.mockReset();
  vault.open.mockImplementation(() => {
    vault.calls.push('vault.open');
    return Promise.resolve({ remove: vault.remove });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ACCOUNT_TRACE_PREFIXES', () => {
  it('couvre les cinq traces locales, dont les révisions de réaction', () => {
    expect([...ACCOUNT_TRACE_PREFIXES].sort()).toEqual([...EXPECTED_PREFIXES].sort());
    expect(ACCOUNT_TRACE_PREFIXES).toContain(REACTION_REVISION_PREFIX);
  });
});

describe('wipeAccountFromThisBrowser', () => {
  it('efface le coffre du compte, puis ses traces : wiped', async () => {
    // Arrange
    const { storage, entries } = fakeStorage(traceKeysOf(USER_ID));
    vi.stubGlobal('window', { localStorage: storage });

    // Act
    const result = await wipeAccountFromThisBrowser(USER_ID);

    // Assert : coffre d'abord, pour ce compte, puis traces.
    expect(result).toBe('wiped');
    expect(vault.remove).toHaveBeenCalledExactlyOnceWith(USER_ID);
    expect(vault.calls.slice(0, 2)).toEqual(['vault.open', `vault.remove ${USER_ID}`]);
    expect(vault.calls.slice(2).every((call) => call.startsWith('storage.remove '))).toBe(true);
    expect(entries.size).toBe(0);
  });

  it.each(EXPECTED_PREFIXES)(
    'efface les traces %s du compte et pas celles d’un autre compte',
    async (prefix) => {
      // Arrange : entrées du compte, d'un compte au préfixe d'identifiant
      // commun, et une entrée étrangère.
      const mine = [`${prefix}:${USER_ID}`, `${prefix}:${USER_ID}:item-1`];
      const others = [
        `${prefix}:${OTHER_USER_ID}`,
        `${prefix}:${OTHER_USER_ID}:item-1`,
        'lueur:theme',
      ];
      const { storage, entries } = fakeStorage([...mine, ...others]);
      vi.stubGlobal('window', { localStorage: storage });

      // Act
      const result = await wipeAccountFromThisBrowser(USER_ID);

      // Assert
      expect(result).toBe('wiped');
      expect([...entries.keys()].sort()).toEqual([...others].sort());
    },
  );

  it.each([
    ['le coffre ne s’ouvre pas', () => vault.open.mockRejectedValueOnce(new Error('indexeddb'))],
    [
      'le coffre refuse l’effacement',
      () => vault.remove.mockRejectedValueOnce(new Error('bloqué')),
    ],
  ])('%s : keys_not_wiped, aucune trace effacée', async (_label, breakVault) => {
    // Arrange
    breakVault();
    const { storage, entries } = fakeStorage(traceKeysOf(USER_ID));
    vi.stubGlobal('window', { localStorage: storage });

    // Act
    const result = await wipeAccountFromThisBrowser(USER_ID);

    // Assert
    expect(result).toBe('keys_not_wiped');
    expect(entries.size).toBe(traceKeysOf(USER_ID).length);
    expect(vault.calls.some((call) => call.startsWith('storage.'))).toBe(false);
  });

  it('stockage qui lève : traces_not_wiped, après l’effacement du coffre', async () => {
    // Arrange
    const { storage } = fakeStorage(traceKeysOf(USER_ID));
    vi.stubGlobal('window', {
      localStorage: {
        ...storage,
        get length() {
          return storage.length;
        },
        removeItem: () => {
          throw new Error('SecurityError');
        },
      },
    });

    // Act
    const result = await wipeAccountFromThisBrowser(USER_ID);

    // Assert
    expect(result).toBe('traces_not_wiped');
    expect(vault.remove).toHaveBeenCalledExactlyOnceWith(USER_ID);
  });

  it('localStorage inaccessible : traces_not_wiped, sans lever', async () => {
    // Arrange : accès interdit (navigation privée stricte, iframe…).
    vi.stubGlobal('window', {
      get localStorage(): never {
        throw new Error('SecurityError');
      },
    });

    // Act
    const result = await wipeAccountFromThisBrowser(USER_ID);

    // Assert
    expect(result).toBe('traces_not_wiped');
  });
});
