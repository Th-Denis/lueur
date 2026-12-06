/**
 * Tests de l'action serveur « état des calendriers reçus » (ADR 0038, D3),
 * avec le cas d'usage et la composition remplacés (aucune base, aucun
 * cookie).
 *
 * Règles protégées :
 * - aucune entrée : le compte vient du JWT (lu par le cas d'usage) ; un
 *   argument glissé par un appel forgé n'est pas transmis ;
 * - réponse fermée : `ok` et l'instantané (pastille, signature, délai) pour
 *   `done` ; `error` sans détail et IDENTIQUE pour tout refus (sans session,
 *   MFA, base indisponible) : aucun oracle ;
 * - l'instantané ne transmet rien de plus que la signature (pas les
 *   compteurs bruts) ;
 * - rien n'est journalisé (règle 5).
 * Les contrôles de session sont couverts par received-status.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createReceivedDependencies: vi.fn(),
  readReceivedStatus: vi.fn(),
}));

vi.mock('./composition', () => ({
  createReceivedDependencies: mocks.createReceivedDependencies,
}));
vi.mock('../application/received-status', () => ({
  readReceivedStatus: mocks.readReceivedStatus,
}));

const { readReceivedStatusAction } = await import('./received-status-actions');

/** Calendrier de test (UUID v7). */
const CALENDAR_ID = '0190f0f0-0000-7000-8000-0000000000d1';
/** Dépendances factices (opaques pour l'action). */
const DEPENDENCIES = { marker: 'dependencies' };

beforeEach(() => {
  mocks.createReceivedDependencies.mockResolvedValue(DEPENDENCIES);
  mocks.readReceivedStatus.mockResolvedValue({
    outcome: 'done',
    status: {
      unseenCalendarIds: [CALENDAR_ID],
      openItemCount: 3,
      readyItemCount: 8,
      nextRevealInSeconds: 90,
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('readReceivedStatusAction', () => {
  it('lit l’état avec les dépendances composées et rend l’instantané', async () => {
    // Act
    const result = await readReceivedStatusAction();

    // Assert : exactement l'instantané, sans les compteurs bruts.
    expect(result).toStrictEqual({
      status: 'ok',
      snapshot: { hasUnseen: true, signature: `3|8|${CALENDAR_ID}`, nextRevealInSeconds: 90 },
    });
    expect(mocks.readReceivedStatus).toHaveBeenCalledExactlyOnceWith(DEPENDENCIES);
  });

  it('rend un instantané sans pastille quand rien n’est à voir', async () => {
    // Arrange
    mocks.readReceivedStatus.mockResolvedValue({
      outcome: 'done',
      status: {
        unseenCalendarIds: [],
        openItemCount: 0,
        readyItemCount: 0,
        nextRevealInSeconds: null,
      },
    });

    // Act + Assert
    await expect(readReceivedStatusAction()).resolves.toStrictEqual({
      status: 'ok',
      snapshot: { hasUnseen: false, signature: '0|0|', nextRevealInSeconds: null },
    });
  });

  it('ignore un argument glissé par un appel forgé : seul le JWT désigne le compte', async () => {
    // Arrange : une action serveur reste appelable par POST avec n'importe quel corps.
    const forged = readReceivedStatusAction as unknown as (input: unknown) => Promise<unknown>;

    // Act
    await forged({ userId: '0190f0f0-0000-7000-8000-0000000000ff' });

    // Assert
    expect(mocks.readReceivedStatus).toHaveBeenCalledExactlyOnceWith(DEPENDENCIES);
  });

  it.each(['not_signed_in', 'mfa_required', 'unavailable'])(
    'rend error, sans détail, pour l’issue %s',
    async (outcome) => {
      // Arrange
      const console_ = [
        vi.spyOn(console, 'log').mockImplementation(() => undefined),
        vi.spyOn(console, 'warn').mockImplementation(() => undefined),
        vi.spyOn(console, 'error').mockImplementation(() => undefined),
      ];
      mocks.readReceivedStatus.mockResolvedValue({ outcome });

      // Act
      const result = await readReceivedStatusAction();

      // Assert : réponse identique pour tous les refus, rien de journalisé.
      expect(result).toStrictEqual({ status: 'error' });
      for (const spy of console_) {
        expect(spy).not.toHaveBeenCalled();
      }
    },
  );
});
