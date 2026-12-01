/**
 * Tests de la logique pure de la vue unifiée des calendriers reçus
 * (ADR 0026, D1 et D2).
 *
 * Règles protégées :
 * - filtre de l'adresse : seul un identifiant de la liste est retenu ; toute
 *   autre valeur (inconnue, tableau, absente, casse différente) → « Tous » ;
 * - regroupement par jour (partie date de `reveal_local`, sans fuseau) puis
 *   par calendrier, dans l'ordre des puces ; comptes ouvertes / à venir ;
 * - couleur stable : un calendrier reçu plus tard ne change pas la couleur
 *   des autres ;
 * - noms accessibles : pseudo, titre isolé seulement pour départager ;
 * - visionneuse : intercalaire puis photos, « Passer » saute au calendrier
 *   suivant, navigation bornée.
 */
import { describe, expect, it } from 'vitest';

import type { CalendarSlot } from '../../../application/received-ports';
import {
  calendarColors,
  calendarNames,
  CALENDAR_COLOR_COUNT,
  describeDay,
  filterCalendars,
  groupSlotsByDay,
  resolveCalendarFilter,
} from './received-days';
import { buildViewerSequence, nextStep, previousStep, skipCalendar } from './viewer-sequence';

const LEA = '0190f0f0-0000-7000-8000-0000000000a1';
const TOM = '0190f0f0-0000-7000-8000-0000000000a2';
const NEW = '0190f0f0-0000-7000-8000-0000000000a3';

/**
 * Case de test.
 *
 * @param suffix - Fin de l'identifiant de l'item.
 * @param revealLocal - Date flottante.
 * @param isOpen - Ouverte ?
 * @returns La case.
 */
function slot(suffix: string, revealLocal: string, isOpen: boolean): CalendarSlot {
  return { itemId: `0190f0f0-0000-7000-8000-0000000${suffix}`, revealLocal, isOpen };
}

const LEA_SLOTS = [
  slot('00e1', '2026-12-03T00:00:00', true),
  slot('00e2', '2026-12-03T18:00:00', true),
  slot('00e3', '2026-12-24T08:00:00', false),
];
const TOM_SLOTS = [slot('00f1', '2026-12-03T23:59:00', false)];

describe('resolveCalendarFilter', () => {
  it('retient un identifiant de la liste', () => {
    expect(resolveCalendarFilter(TOM, [LEA, TOM])).toBe(TOM);
  });

  it.each([
    ['inconnu', NEW],
    ['majuscules', TOM.toUpperCase()],
    ['tableau', [TOM, LEA]],
    ['absent', undefined],
    ['vide', ''],
    ['mal formé', 'pas-un-identifiant'],
  ])('donne « Tous » pour une valeur %s', (_label, raw) => {
    expect(resolveCalendarFilter(raw, [LEA, TOM])).toBeNull();
  });

  it('filtre les calendriers en gardant leur ordre', () => {
    const calendars = [{ id: LEA }, { id: TOM }];
    expect(filterCalendars(calendars, null)).toBe(calendars);
    expect(filterCalendars(calendars, TOM)).toEqual([{ id: TOM }]);
  });
});

describe('groupSlotsByDay', () => {
  it('range par jour sans fuseau, puis par calendrier dans l’ordre des puces', () => {
    // Act : Tom avant Léa dans les puces.
    const days = groupSlotsByDay([
      { id: TOM, slots: TOM_SLOTS },
      { id: LEA, slots: LEA_SLOTS },
    ]);

    // Assert : 23 h 59 reste le 3, aucune conversion.
    expect([...days.keys()].sort()).toEqual(['2026-12-03', '2026-12-24']);
    expect(days.get('2026-12-03')).toEqual([
      { calendarId: TOM, slots: TOM_SLOTS, openCount: 0, lockedCount: 1 },
      { calendarId: LEA, slots: LEA_SLOTS.slice(0, 2), openCount: 2, lockedCount: 0 },
    ]);
    expect(days.get('2026-12-24')).toEqual([
      { calendarId: LEA, slots: [LEA_SLOTS[2]], openCount: 0, lockedCount: 1 },
    ]);
  });

  it('trie les cases d’un même jour par heure, même si elles arrivent dans le désordre', () => {
    const reversed = [LEA_SLOTS[1], LEA_SLOTS[0]].filter((value) => value !== undefined);
    const days = groupSlotsByDay([{ id: LEA, slots: reversed }]);
    expect(days.get('2026-12-03')?.[0]?.slots).toEqual(LEA_SLOTS.slice(0, 2));
  });

  it('ne donne rien pour une liste vide', () => {
    expect(groupSlotsByDay([]).size).toBe(0);
  });
});

describe('calendarColors', () => {
  it('donne à chaque calendrier une couleur stable, même quand un nouveau arrive', () => {
    // Act
    const before = calendarColors([TOM, LEA]);
    const after = calendarColors([NEW, TOM, LEA]);

    // Assert
    expect(before.get(LEA)).toBe(0);
    expect(before.get(TOM)).toBe(1);
    expect(after.get(LEA)).toBe(0);
    expect(after.get(TOM)).toBe(1);
    expect(after.get(NEW)).toBe(2);
  });

  it(`reste dans les ${String(CALENDAR_COLOR_COUNT)} couleurs disponibles`, () => {
    const ids = Array.from(
      { length: 9 },
      (_unused, index) => `0190f0f0-0000-7000-8000-00000000000${String(index)}`,
    );
    const colors = calendarColors(ids);
    expect([...colors.values()].every((color) => color >= 0 && color < CALENDAR_COLOR_COUNT)).toBe(
      true,
    );
    expect(colors.get(ids[4] ?? '')).toBe(0);
  });
});

describe('calendarNames et describeDay', () => {
  it('nomme par le pseudo, et ajoute le titre isolé seulement pour départager', () => {
    // Act
    const names = calendarNames([
      { id: LEA, pseudo: 'Léa', title: 'Avent' },
      { id: TOM, pseudo: 'Tom', title: 'Vacances' },
      { id: NEW, pseudo: 'Léa', title: null },
    ]);

    // Assert
    expect(names.get(TOM)).toBe('Tom');
    expect(names.get(LEA)).toBe('Léa (\u2068Avent\u2069)');
    expect(names.get(NEW)).toBe('Léa');
  });

  it('nomme « un ancien contact » un propriétaire qui n’en est plus un', () => {
    expect(calendarNames([{ id: LEA, pseudo: null, title: 'Avent' }]).get(LEA)).toBe(
      'un ancien contact',
    );
  });

  it('décrit le jour : date, photos ouvertes et à venir de chaque calendrier', () => {
    // Arrange
    const days = groupSlotsByDay([
      { id: LEA, slots: LEA_SLOTS },
      { id: TOM, slots: TOM_SLOTS },
    ]);
    const names = new Map([
      [LEA, 'Léa'],
      [TOM, 'Tom'],
    ]);

    // Act + Assert
    expect(describeDay('2026-12-03', days.get('2026-12-03') ?? [], names)).toBe(
      '3 décembre 2026 : 2 photos ouvertes de Léa, 1 photo à venir de Tom',
    );
  });

  it('dit les deux comptes pour un calendrier qui a des photos ouvertes et à venir', () => {
    const days = groupSlotsByDay([
      { id: LEA, slots: [slot('00e1', '2026-12-03T00:00:00', true), ...TOM_SLOTS] },
    ]);
    expect(describeDay('2026-12-03', days.get('2026-12-03') ?? [], new Map([[LEA, 'Léa']]))).toBe(
      '3 décembre 2026 : 1 photo ouverte et 1 photo à venir de Léa',
    );
  });
});

describe('séquence de la visionneuse', () => {
  const days = groupSlotsByDay([
    { id: LEA, slots: LEA_SLOTS },
    { id: TOM, slots: TOM_SLOTS },
  ]);
  const steps = buildViewerSequence(days.get('2026-12-03') ?? []);

  it('met un intercalaire avant les photos de chaque calendrier, dans l’ordre des puces', () => {
    expect(
      steps.map((step) =>
        step.kind === 'divider'
          ? `intercalaire ${step.calendarId === LEA ? 'Léa' : 'Tom'} (${String(step.photoCount)})`
          : `photo ${String(step.position)}/${String(step.photoCount)} ${step.slot.itemId.slice(-4)}`,
      ),
    ).toEqual([
      'intercalaire Léa (2)',
      'photo 1/2 00e1',
      'photo 2/2 00e2',
      'intercalaire Tom (1)',
      'photo 1/1 00f1',
    ]);
  });

  it('avance et recule sans sortir de la séquence', () => {
    expect(nextStep(steps, 0)).toBe(1);
    expect(nextStep(steps, 4)).toBe(4);
    expect(previousStep(1)).toBe(0);
    expect(previousStep(0)).toBe(0);
    expect(nextStep([], 0)).toBe(0);
  });

  it('« Passer » saute à l’intercalaire suivant, ou ferme après le dernier calendrier', () => {
    expect(skipCalendar(steps, 0)).toBe(3);
    expect(skipCalendar(steps, 1)).toBe(3);
    expect(skipCalendar(steps, 3)).toBeNull();
  });

  it('sans intercalaire quand un seul calendrier a des photos ce jour-là (ADR 0028, D5)', () => {
    // Arrange : seul le calendrier de Léa (filtre, ou seul calendrier reçu).
    const onlyLea = groupSlotsByDay([{ id: LEA, slots: LEA_SLOTS }]).get('2026-12-03') ?? [];

    // Act
    const single = buildViewerSequence(onlyLea);

    // Assert : directement les photos ; « Passer » n'a plus d'intercalaire où aller.
    expect(single.map((step) => step.kind)).toEqual(['photo', 'photo']);
    expect(skipCalendar(single, 0)).toBeNull();
  });

  it('sans intercalaire non plus si l’autre calendrier n’a aucune photo ce jour-là', () => {
    // Arrange : Tom présent dans les groupes, mais sans case ce jour-là.
    const groups = [
      ...(groupSlotsByDay([{ id: LEA, slots: LEA_SLOTS }]).get('2026-12-03') ?? []),
      { calendarId: TOM, slots: [], openCount: 0, lockedCount: 0 },
    ];

    // Act + Assert
    expect(buildViewerSequence(groups).every((step) => step.kind === 'photo')).toBe(true);
  });

  it('ne fabrique rien pour un jour vide', () => {
    expect(buildViewerSequence([])).toEqual([]);
    expect(
      buildViewerSequence([{ calendarId: LEA, slots: [], openCount: 0, lockedCount: 0 }]),
    ).toEqual([]);
  });
});
