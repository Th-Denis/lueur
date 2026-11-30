/**
 * Tests de la mémoire des cases déjà découvertes sur l'appareil (étape 7a,
 * ADR 0019, D3).
 *
 * Règles protégées :
 * - une entrée par compte et par item, sous `lueur:item-seen:v1:<compte>:<item>`
 *   (préfixe effacé par la déconnexion « appareil partagé ») : un compte ne
 *   voit jamais les cases découvertes par un autre compte du même navigateur ;
 * - relue après rechargement (nouvelle mémoire sur le même stockage) ;
 * - une valeur stockée autre que `1` ne compte pas ;
 * - stockage absent, qui lève à la lecture ou à l'écriture : aucune
 *   exception, la mémoire vaut alors pour la page seulement.
 */
import { describe, expect, it } from 'vitest';

import { createSeenItems, ITEM_SEEN_PREFIX } from './seen-items';
import type { KeyValueStorage } from './title-copies';

/** Comptes et items de test. */
const BEA_ID = '0190f0f0-0000-7000-8000-0000000000c2';
const MARC_ID = '0190f0f0-0000-7000-8000-0000000000c3';
const ITEM_ID = '0190f0f0-0000-7000-8000-0000000000e1';
const OTHER_ITEM_ID = '0190f0f0-0000-7000-8000-0000000000e2';

/**
 * Stockage en mémoire, sous-ensemble de `Storage`.
 *
 * @returns Le stockage et ses entrées.
 */
function memoryStorage(): { storage: KeyValueStorage; entries: Map<string, string> } {
  const entries = new Map<string, string>();
  return {
    entries,
    storage: {
      getItem: (key) => entries.get(key) ?? null,
      setItem: (key, value) => {
        entries.set(key, value);
      },
    },
  };
}

/** Stockage qui lève à chaque accès (navigation privée stricte). */
const THROWING_STORAGE: KeyValueStorage = {
  getItem: () => {
    throw new Error('SecurityError');
  },
  setItem: () => {
    throw new Error('QuotaExceededError');
  },
};

describe('createSeenItems', () => {
  it('garde le préfixe versionné effacé par la déconnexion', () => {
    expect(ITEM_SEEN_PREFIX).toBe('lueur:item-seen:v1');
  });

  it('ne connaît aucune case au départ', () => {
    // Arrange
    const { storage } = memoryStorage();

    // Act + Assert
    expect(createSeenItems(storage, BEA_ID).has(ITEM_ID)).toBe(false);
  });

  it('retient une case sous sa propre clé, par compte et par item', () => {
    // Arrange
    const { storage, entries } = memoryStorage();
    const seen = createSeenItems(storage, BEA_ID);

    // Act
    seen.add(ITEM_ID);

    // Assert
    expect(seen.has(ITEM_ID)).toBe(true);
    expect(seen.has(OTHER_ITEM_ID)).toBe(false);
    expect([...entries]).toEqual([[`lueur:item-seen:v1:${BEA_ID}:${ITEM_ID}`, '1']]);
  });

  it('relit les cases découvertes après rechargement (nouvelle mémoire, même stockage)', () => {
    // Arrange
    const { storage } = memoryStorage();
    createSeenItems(storage, BEA_ID).add(ITEM_ID);

    // Act
    const reloaded = createSeenItems(storage, BEA_ID);

    // Assert
    expect(reloaded.has(ITEM_ID)).toBe(true);
  });

  it('sépare les comptes d’un même navigateur', () => {
    // Arrange
    const { storage } = memoryStorage();
    createSeenItems(storage, BEA_ID).add(ITEM_ID);

    // Act
    const marc = createSeenItems(storage, MARC_ID);

    // Assert
    expect(marc.has(ITEM_ID)).toBe(false);
  });

  it.each(['0', 'true', '', '1 '])('ne compte pas une valeur stockée « %s »', (value) => {
    // Arrange
    const { storage, entries } = memoryStorage();
    entries.set(`${ITEM_SEEN_PREFIX}:${BEA_ID}:${ITEM_ID}`, value);

    // Act + Assert
    expect(createSeenItems(storage, BEA_ID).has(ITEM_ID)).toBe(false);
  });

  it('fonctionne sans stockage (null) : la mémoire vaut pour la page', () => {
    // Arrange
    const seen = createSeenItems(null, BEA_ID);

    // Act
    seen.add(ITEM_ID);

    // Assert
    expect(seen.has(ITEM_ID)).toBe(true);
    expect(createSeenItems(null, BEA_ID).has(ITEM_ID)).toBe(false);
  });

  it('tolère un stockage qui lève à la lecture et à l’écriture', () => {
    // Arrange
    const seen = createSeenItems(THROWING_STORAGE, BEA_ID);

    // Act + Assert : aucune exception ; la page garde sa mémoire.
    expect(seen.has(ITEM_ID)).toBe(false);
    expect(() => {
      seen.add(ITEM_ID);
    }).not.toThrow();
    expect(seen.has(ITEM_ID)).toBe(true);
  });

  it('tolère un stockage qui refuse seulement l’écriture (stockage plein)', () => {
    // Arrange
    const { storage, entries } = memoryStorage();
    const full: KeyValueStorage = {
      getItem: (key) => storage.getItem(key),
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    const seen = createSeenItems(full, BEA_ID);

    // Act
    seen.add(ITEM_ID);

    // Assert
    expect(seen.has(ITEM_ID)).toBe(true);
    expect(entries.size).toBe(0);
  });
});
