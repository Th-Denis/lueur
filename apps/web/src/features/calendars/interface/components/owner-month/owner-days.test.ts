/**
 * Tests de la logique pure de la grille du propriétaire (ADR 0026,
 * Conséquences et D4).
 *
 * Règles protégées :
 * - regroupement par jour lu dans le texte de la date flottante (aucune
 *   conversion de fuseau), ordre stable par heure puis identifiant ;
 * - mois initial : celui de la prochaine photo à venir (aujourd'hui compris),
 *   sinon le mois d'aujourd'hui ;
 * - 5 photos par jour au plus, en attente comprises : place restante et
 *   refus d'une sélection trop grande, sans en garder une partie ;
 * - date d'ouverture d'une sélection : une heure pour toutes, minuit par
 *   défaut, bornes de `revealLocalSchema` ;
 * - envoi l'un après l'autre, dans l'ordre, arrêt propre au premier échec
 *   (résultat refusé ou erreur levée) et bilan de ce qui est passé.
 */
import { describe, expect, it, vi } from 'vitest';

import { ownedItem } from '../../../application/item-test-doubles';
import type { OwnedItem } from '../../../application/item-ports';
import {
  acceptedFileCount,
  checkSelection,
  dayCellLabel,
  describeInterruption,
  formatProgress,
  groupItemsByDay,
  MAX_PHOTOS_PER_DAY,
  pickInitialMonth,
  revealLocalOf,
  sendInOrder,
  stackDepth,
  summarizeDay,
} from './owner-days';

/**
 * Photo de test.
 *
 * @param id - Identifiant (suffixe).
 * @param revealLocal - Date flottante.
 * @param overrides - Champs à changer.
 * @returns La photo.
 */
function photo(id: string, revealLocal: string, overrides: Partial<OwnedItem> = {}): OwnedItem {
  return { ...ownedItem(`0190f0f0-0000-7000-8000-0000000000${id}`, revealLocal), ...overrides };
}

describe('groupItemsByDay', () => {
  it('range chaque photo sous la partie date de sa date flottante, sans fuseau', () => {
    // Arrange : 23:59 et 00:00 de deux jours voisins.
    const late = photo('01', '2026-12-24T23:59:00');
    const early = photo('02', '2026-12-25T00:00:00');

    // Act
    const days = groupItemsByDay([early, late]);

    // Assert
    expect([...days.keys()]).toEqual(['2026-12-24', '2026-12-25']);
    expect(days.get('2026-12-24')).toEqual([late]);
    expect(days.get('2026-12-25')).toEqual([early]);
  });

  it('trie les photos d’un jour par heure, puis par identifiant', () => {
    // Arrange
    const evening = photo('01', '2026-12-24T18:00:00');
    const morningB = photo('03', '2026-12-24T08:00:00');
    const morningA = photo('02', '2026-12-24T08:00:00');

    // Act
    const day = groupItemsByDay([evening, morningB, morningA]).get('2026-12-24');

    // Assert
    expect(day).toEqual([morningA, morningB, evening]);
  });

  it('ne crée aucun jour sans photo', () => {
    expect(groupItemsByDay([]).size).toBe(0);
  });
});

describe('pickInitialMonth', () => {
  it('prend le mois de la prochaine photo à venir, même lointaine', () => {
    // Arrange : une photo passée, deux à venir.
    const items = [
      photo('01', '2026-11-03T08:00:00'),
      photo('02', '2027-03-01T08:00:00'),
      photo('03', '2027-01-15T08:00:00'),
    ];

    // Act + Assert
    expect(pickInitialMonth(items, '2026-12-01')).toEqual({ year: 2027, month: 1 });
  });

  it('compte une photo d’aujourd’hui comme à venir', () => {
    expect(pickInitialMonth([photo('01', '2026-12-01T00:00:00')], '2026-12-01')).toEqual({
      year: 2026,
      month: 12,
    });
  });

  it('revient au mois d’aujourd’hui sans photo à venir', () => {
    // Arrange : seulement des photos passées.
    const items = [photo('01', '2026-10-03T08:00:00')];

    // Act + Assert
    expect(pickInitialMonth(items, '2026-12-01')).toEqual({ year: 2026, month: 12 });
    expect(pickInitialMonth([], '2026-12-01')).toEqual({ year: 2026, month: 12 });
  });
});

describe('acceptedFileCount et checkSelection', () => {
  it.each([
    [0, 5],
    [1, 4],
    [4, 1],
    [5, 0],
    [7, 0],
  ])('avec %i photos déjà là, accepte encore %i fichiers', (present, expected) => {
    expect(acceptedFileCount(present)).toBe(expected);
  });

  it('suit le plafond de la base (5 par jour)', () => {
    expect(MAX_PHOTOS_PER_DAY).toBe(5);
  });

  it('accepte une sélection qui tient dans la place restante', () => {
    expect(checkSelection(0, 5)).toEqual({ status: 'ok' });
    expect(checkSelection(3, 2)).toEqual({ status: 'ok' });
  });

  it('refuse toute la sélection si elle dépasse, avec la place restante', () => {
    expect(checkSelection(3, 3)).toEqual({ status: 'too_many', allowed: 2 });
    expect(checkSelection(0, 6)).toEqual({ status: 'too_many', allowed: 5 });
    expect(checkSelection(5, 1)).toEqual({ status: 'too_many', allowed: 0 });
  });

  it('signale une sélection vide', () => {
    expect(checkSelection(0, 0)).toEqual({ status: 'empty' });
  });
});

describe('revealLocalOf', () => {
  it('assemble le jour et l’heure choisie, à la seconde', () => {
    expect(revealLocalOf('2026-12-24', '08:30')).toBe('2026-12-24T08:30:00');
  });

  it('prend minuit sans heure choisie', () => {
    expect(revealLocalOf('2026-12-24', '')).toBe('2026-12-24T00:00:00');
  });

  it.each(['8:30', '24:00', '12:60', '08:30:00', 'midi'])('refuse l’heure %s', (time) => {
    expect(revealLocalOf('2026-12-24', time)).toBeNull();
  });

  it.each(['2019-12-31', '2101-01-01', '2026-02-30'])(
    'refuse le jour %s (hors de 2020 à 2100, ou impossible)',
    (day) => {
      expect(revealLocalOf(day, '08:00')).toBeNull();
    },
  );
});

describe('sendInOrder', () => {
  it('envoie dans l’ordre de la sélection, un à la fois', async () => {
    // Arrange : chaque envoi note son début et sa fin.
    const events: string[] = [];
    const send = async (file: string): Promise<'ok' | 'refused'> => {
      events.push(`début ${file}`);
      await Promise.resolve();
      events.push(`fin ${file}`);
      return 'ok';
    };
    const onSent = vi.fn();

    // Act
    const report = await sendInOrder(['a', 'b', 'c'], send, (r) => r === 'ok', onSent);

    // Assert
    expect(events).toEqual(['début a', 'fin a', 'début b', 'fin b', 'début c', 'fin c']);
    expect(report).toEqual({ sent: ['a', 'b', 'c'], failure: null, skipped: [] });
    expect(onSent.mock.calls).toEqual([[1], [2], [3]]);
  });

  it('s’arrête au premier résultat refusé et ne tente pas les suivants', async () => {
    // Arrange
    const send = vi.fn((file: string) => Promise.resolve(file === 'b' ? 'day_full' : 'ok'));

    // Act
    const report = await sendInOrder(['a', 'b', 'c', 'd'], send, (r) => r === 'ok');

    // Assert
    expect(send.mock.calls.map(([file]) => file)).toEqual(['a', 'b']);
    expect(report).toEqual({
      sent: ['a'],
      failure: { file: 'b', cause: { kind: 'result', result: 'day_full' } },
      skipped: ['c', 'd'],
    });
  });

  it('s’arrête aussi sur une erreur levée, sans la propager', async () => {
    // Arrange
    const boom = new Error('coffre indisponible');
    const send = vi.fn((file: string) =>
      file === 'a' ? Promise.reject(boom) : Promise.resolve('ok'),
    );

    // Act
    const report = await sendInOrder(['a', 'b'], send, (r) => r === 'ok');

    // Assert
    expect(send).toHaveBeenCalledOnce();
    expect(report).toEqual({
      sent: [],
      failure: { file: 'a', cause: { kind: 'thrown', error: boom } },
      skipped: ['b'],
    });
  });
});

describe('textes', () => {
  it('formatProgress accorde « envoyée »', () => {
    expect(formatProgress(2, 4)).toBe('2 sur 4 envoyées');
    expect(formatProgress(1, 3)).toBe('1 sur 3 envoyée');
    expect(formatProgress(0, 3)).toBe('0 sur 3 envoyée');
  });

  it('describeInterruption dit ce qui est passé, ce qui a échoué et ce qui reste', () => {
    // Arrange
    const report = {
      sent: [{ name: 'a.jpg' }, { name: 'b.jpg' }],
      failure: { file: { name: 'c.jpg' }, cause: { kind: 'result' as const, result: 'x' } },
      skipped: [{ name: 'd.jpg' }],
    };

    // Act
    const message = describeInterruption(report, 'Ce jour a déjà 5 photos.');

    // Assert
    expect(message).toBe(
      '2 sur 4 envoyées : « a.jpg », « b.jpg ». Échec pour « c.jpg » : Ce jour a déjà 5 photos. Non tentées : « d.jpg ».',
    );
  });

  it('describeInterruption dit qu’aucune photo n’est passée', () => {
    const report = {
      sent: [],
      failure: { file: { name: 'a.jpg' }, cause: { kind: 'thrown' as const, error: null } },
      skipped: [],
    };
    expect(describeInterruption(report, 'Raison.')).toBe(
      'Aucune photo n’a été envoyée. Échec pour « a.jpg » : Raison.',
    );
  });

  it('summarizeDay et dayCellLabel décrivent la case', () => {
    // Arrange
    const items = [
      photo('01', '2026-12-24T08:00:00', { frozen: true }),
      photo('02', '2026-12-24T09:00:00', { status: 'pending' }),
      photo('03', '2026-12-24T10:00:00'),
    ];

    // Act
    const summary = summarizeDay(items);

    // Assert
    expect(summary).toEqual({ count: 3, frozen: 1, pending: 1 });
    expect(dayCellLabel('2026-12-24', summary)).toBe(
      '24 décembre 2026 : 3 photos, dont 1 figée et 1 envoi inachevé',
    );
    expect(dayCellLabel('2026-12-24', summarizeDay(items.slice(2)))).toBe(
      '24 décembre 2026 : 1 photo',
    );
    expect(dayCellLabel('2026-12-24', summarizeDay([]))).toBe(
      '24 décembre 2026 : aucune photo, en ajouter',
    );
  });

  it('stackDepth dessine 2 ou 3 cartes', () => {
    expect(stackDepth(2)).toBe(2);
    expect(stackDepth(3)).toBe(3);
    expect(stackDepth(5)).toBe(3);
  });
});
