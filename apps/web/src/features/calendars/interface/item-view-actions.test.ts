/**
 * Tests de l'action serveur « case vue » (ADR 0038, D1), avec le cas
 * d'usage et la composition remplacés (aucune base, aucun cookie).
 *
 * Règles protégées :
 * - point d'entrée public : l'entrée est transmise TELLE QUELLE au cas
 *   d'usage, qui la revalide (Zod, règle 13) ; l'action ne la transforme pas
 *   et n'y ajoute aucun compte ;
 * - réponse fermée : `ok` pour `done`, `error` pour TOUT autre résultat
 *   (refus de session, MFA, entrée invalide, débit, appareil non vérifié, panne),
 *   sans détail ni identifiant ; aucun oracle sur les items retenus ;
 * - rien n'est journalisé (règle 5).
 * La validation elle-même est couverte par item-views.test.ts, le refus sans
 * session de bout en bout par e2e/received.spec.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createItemViewDependencies: vi.fn(),
  markItemsSeen: vi.fn(),
}));

vi.mock('./composition', () => ({
  createItemViewDependencies: mocks.createItemViewDependencies,
}));
vi.mock('../application/item-views', () => ({ markItemsSeen: mocks.markItemsSeen }));

const { markItemsSeenAction } = await import('./item-view-actions');

/** Item de test (UUID v7). */
const ITEM_ID = '0190f0f0-0000-7000-8000-0000000000e1';
/** Dépendances factices (opaques pour l'action). */
const DEPENDENCIES = { marker: 'dependencies' };

beforeEach(() => {
  mocks.createItemViewDependencies.mockResolvedValue(DEPENDENCIES);
  mocks.markItemsSeen.mockResolvedValue({ outcome: 'done' });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('markItemsSeenAction', () => {
  it('transmet l’entrée telle quelle au cas d’usage et rend ok', async () => {
    // Arrange
    const input = [ITEM_ID];

    // Act
    const result = await markItemsSeenAction(input);

    // Assert
    expect(result).toEqual({ status: 'ok' });
    expect(mocks.markItemsSeen).toHaveBeenCalledExactlyOnceWith(DEPENDENCIES, input);
  });

  it('transmet aussi une entrée hors schéma, sans la filtrer : le cas d’usage la refuse', async () => {
    // Arrange
    const input = { userId: 'autre', itemIds: [ITEM_ID] };
    mocks.markItemsSeen.mockResolvedValue({ outcome: 'invalid_input' });

    // Act
    const result = await markItemsSeenAction(input);

    // Assert
    expect(result).toEqual({ status: 'error' });
    expect(mocks.markItemsSeen).toHaveBeenCalledExactlyOnceWith(DEPENDENCIES, input);
  });

  it.each([
    'not_signed_in',
    'mfa_required',
    'unavailable',
    'invalid_input',
    'forbidden',
    'throttled',
  ])('rend error, sans détail, pour l’issue %s', async (outcome) => {
    // Arrange
    const console_ = [
      vi.spyOn(console, 'log').mockImplementation(() => undefined),
      vi.spyOn(console, 'warn').mockImplementation(() => undefined),
      vi.spyOn(console, 'error').mockImplementation(() => undefined),
    ];
    mocks.markItemsSeen.mockResolvedValue({ outcome });

    // Act
    const result = await markItemsSeenAction([ITEM_ID]);

    // Assert : réponse identique pour tous les refus, rien de journalisé.
    expect(result).toStrictEqual({ status: 'error' });
    for (const spy of console_) {
      expect(spy).not.toHaveBeenCalled();
    }
  });
});
