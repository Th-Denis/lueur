/**
 * Tests des fonctions pures de l'instantané « calendriers reçus » et du
 * calendrier des vérifications en arrière-plan (ADR 0038, D3).
 *
 * Règles protégées :
 * - pastille de l'onglet seulement s'il reste au moins un calendrier à voir ;
 * - signature : change dès qu'un compteur ou la liste des calendriers à voir
 *   change (la page est alors rechargée), identique pour le même état ; elle
 *   ne contient que les deux compteurs et les identifiants (rien d'affiché) ;
 * - délai avant la vérification suivante : 60 s sans ouverture connue ;
 *   sinon l'ouverture annoncée + 1,5 s de marge (le serveur décide, règle 3),
 *   plafonné à 60 s ; l'heure de l'appareil n'intervient jamais ;
 * - rechargement seulement si une signature était connue et a changé.
 */
import { describe, expect, it } from 'vitest';

import type { ReceivedStatus } from '../application/received-ports';
import {
  nextCheckDelayMs,
  RECEIVED_CHANGED_EVENT,
  REVEAL_MARGIN_MS,
  shouldRefresh,
  STATUS_MIN_GAP_MS,
  STATUS_POLL_INTERVAL_MS,
  toReceivedStatusSnapshot,
} from './received-status-snapshot';

const CALENDAR_A = '0190f0f0-0000-7000-8000-0000000000d1';
const CALENDAR_B = '0190f0f0-0000-7000-8000-0000000000d2';

/**
 * État de test.
 *
 * @param overrides - Champs à remplacer.
 * @returns L'état.
 */
function status(overrides: Partial<ReceivedStatus> = {}): ReceivedStatus {
  return {
    unseenCalendarIds: [CALENDAR_A],
    openItemCount: 2,
    readyItemCount: 5,
    nextRevealInSeconds: null,
    ...overrides,
  };
}

describe('constantes du calendrier des vérifications', () => {
  it('fixe les valeurs décidées par l’ADR 0038 (60 s, 5 s, 1,5 s)', () => {
    // Assert : une modification silencieuse changerait la charge du serveur.
    expect(STATUS_POLL_INTERVAL_MS).toBe(60_000);
    expect(STATUS_MIN_GAP_MS).toBe(5_000);
    expect(REVEAL_MARGIN_MS).toBe(1_500);
    expect(RECEIVED_CHANGED_EVENT).toBe('lueur:received-changed');
  });
});

describe('toReceivedStatusSnapshot', () => {
  it('allume la pastille dès qu’un calendrier a une case à voir', () => {
    // Act
    const snapshot = toReceivedStatusSnapshot(status());

    // Assert
    expect(snapshot.hasUnseen).toBe(true);
  });

  it('éteint la pastille quand aucun calendrier n’a de case à voir', () => {
    // Act
    const snapshot = toReceivedStatusSnapshot(status({ unseenCalendarIds: [] }));

    // Assert
    expect(snapshot.hasUnseen).toBe(false);
  });

  it('éteint la pastille pour un compte sans aucun calendrier reçu', () => {
    // Act
    const snapshot = toReceivedStatusSnapshot(
      status({ unseenCalendarIds: [], openItemCount: 0, readyItemCount: 0 }),
    );

    // Assert
    expect(snapshot).toEqual({ hasUnseen: false, signature: '0|0|', nextRevealInSeconds: null });
  });

  it('transmet l’indice de prochaine ouverture tel quel', () => {
    // Act + Assert
    expect(toReceivedStatusSnapshot(status({ nextRevealInSeconds: 42 })).nextRevealInSeconds).toBe(
      42,
    );
    expect(toReceivedStatusSnapshot(status()).nextRevealInSeconds).toBeNull();
  });

  it('ne met dans la signature que les compteurs et les identifiants', () => {
    // Act
    const snapshot = toReceivedStatusSnapshot(
      status({ unseenCalendarIds: [CALENDAR_A, CALENDAR_B] }),
    );

    // Assert
    expect(snapshot.signature).toBe(`2|5|${CALENDAR_A},${CALENDAR_B}`);
  });

  it('donne la même signature pour le même état', () => {
    // Act + Assert
    expect(toReceivedStatusSnapshot(status()).signature).toBe(
      toReceivedStatusSnapshot(status()).signature,
    );
  });

  it('ne fait pas dépendre la signature de la prochaine ouverture (simple indice)', () => {
    // Act + Assert : le délai décroît à chaque lecture ; il ne doit pas
    // recharger la page à chaque minute.
    expect(toReceivedStatusSnapshot(status({ nextRevealInSeconds: 600 })).signature).toBe(
      toReceivedStatusSnapshot(status({ nextRevealInSeconds: 540 })).signature,
    );
  });

  it.each([
    ['une case s’ouvre', { openItemCount: 3 }],
    ['un item est ajouté ou retiré', { readyItemCount: 6 }],
    ['un autre calendrier devient à voir', { unseenCalendarIds: [CALENDAR_A, CALENDAR_B] }],
    ['plus rien n’est à voir', { unseenCalendarIds: [] }],
    ['le calendrier à voir change', { unseenCalendarIds: [CALENDAR_B] }],
  ])('change la signature quand %s', (_label, overrides: Partial<ReceivedStatus>) => {
    // Act + Assert
    expect(toReceivedStatusSnapshot(status(overrides)).signature).not.toBe(
      toReceivedStatusSnapshot(status()).signature,
    );
  });

  it('distingue des compteurs qui se ressembleraient une fois collés', () => {
    // Act + Assert : 1|23 et 12|3 ne doivent pas se confondre.
    expect(
      toReceivedStatusSnapshot(status({ openItemCount: 1, readyItemCount: 23 })).signature,
    ).not.toBe(
      toReceivedStatusSnapshot(status({ openItemCount: 12, readyItemCount: 3 })).signature,
    );
  });
});

describe('nextCheckDelayMs', () => {
  it('attend l’intervalle régulier (60 s) sans ouverture connue', () => {
    // Act + Assert
    expect(nextCheckDelayMs(null)).toBe(60_000);
  });

  it.each([
    [1, 2_500],
    [10, 11_500],
    [58, 59_500],
  ])('redemande %i s + 1,5 s de marge après l’ouverture annoncée', (seconds, expected) => {
    // Act + Assert
    expect(nextCheckDelayMs(seconds)).toBe(expected);
  });

  it('atteint exactement le plafond quand l’ouverture tombe 1,5 s avant la vérification régulière', () => {
    // Act + Assert : 58,5 s + 1,5 s = 60 s.
    expect(nextCheckDelayMs(58.5)).toBe(60_000);
  });

  it.each([59, 60, 61, 3600])(
    'plafonne à 60 s une ouverture lointaine (%i s) : la vérification régulière passe avant',
    (seconds) => {
      // Act + Assert
      expect(nextCheckDelayMs(seconds)).toBe(60_000);
    },
  );

  it('ne lit pas l’heure de l’appareil', () => {
    // Arrange : une horloge d'appareil absurde ne change rien.
    const realNow = Date.now;
    Date.now = () => 0;
    try {
      // Act + Assert
      expect(nextCheckDelayMs(10)).toBe(11_500);
      expect(nextCheckDelayMs(null)).toBe(60_000);
    } finally {
      Date.now = realNow;
    }
  });
});

describe('shouldRefresh', () => {
  it('ne recharge pas à la première lecture (aucune signature connue)', () => {
    // Act + Assert
    expect(shouldRefresh(null, '1|2|')).toBe(false);
  });

  it('ne recharge pas si la signature est inchangée', () => {
    // Act + Assert
    expect(shouldRefresh('1|2|', '1|2|')).toBe(false);
  });

  it('recharge si la signature a changé', () => {
    // Act + Assert
    expect(shouldRefresh('1|2|', '2|2|')).toBe(true);
    expect(shouldRefresh(`1|2|${CALENDAR_A}`, '1|2|')).toBe(true);
  });

  it('recharge depuis une signature vide connue vers une autre', () => {
    // Act + Assert : la chaîne vide est une signature connue, pas « aucune ».
    expect(shouldRefresh('', '0|0|')).toBe(true);
  });
});
