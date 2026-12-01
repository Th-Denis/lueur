/**
 * Tests de la logique pure de la grille du mois (ADR 0026, D1) et du
 * balayage horizontal.
 *
 * Règles protégées :
 * - semaines du lundi au dimanche, cases hors du mois à `null`, 7 cases par
 *   semaine, années bissextiles ;
 * - navigation d'un mois à l'autre, passage d'année compris ;
 * - lecture d'une date flottante sans aucune conversion de fuseau ; dates
 *   impossibles refusées ;
 * - balayage : seulement un geste franchement horizontal, au-delà du seuil.
 */
import { describe, expect, it } from 'vitest';

import {
  buildMonthWeeks,
  dayKey,
  dayKeyOfLocalDate,
  dayNumber,
  daysInMonth,
  formatDay,
  formatMonth,
  monthOfDay,
  parseDayKey,
  sameMonth,
  shiftMonth,
} from './month-calendar';
import { classifySwipe, SWIPE_THRESHOLD_PX } from './swipe';

describe('buildMonthWeeks', () => {
  it('commence le lundi : décembre 2026 (1er = mardi) a une case vide en tête', () => {
    // Act
    const weeks = buildMonthWeeks({ year: 2026, month: 12 });

    // Assert
    expect(weeks[0]).toEqual([
      null,
      '2026-12-01',
      '2026-12-02',
      '2026-12-03',
      '2026-12-04',
      '2026-12-05',
      '2026-12-06',
    ]);
    expect(weeks.at(-1)).toEqual([
      '2026-12-28',
      '2026-12-29',
      '2026-12-30',
      '2026-12-31',
      null,
      null,
      null,
    ]);
    expect(weeks).toHaveLength(5);
  });

  it('donne toujours des semaines de 7 cases, et chaque jour du mois une fois', () => {
    for (let month = 1; month <= 12; month += 1) {
      // Act
      const weeks = buildMonthWeeks({ year: 2027, month });

      // Assert
      for (const week of weeks) {
        expect(week).toHaveLength(7);
      }
      const days = weeks.flat().filter((day) => day !== null);
      expect(days).toHaveLength(daysInMonth({ year: 2027, month }));
      expect(new Set(days).size).toBe(days.length);
    }
  });

  it('tient sur 4 semaines pile pour un février qui commence un lundi (février 2027)', () => {
    // Act
    const weeks = buildMonthWeeks({ year: 2027, month: 2 });

    // Assert
    expect(weeks).toHaveLength(4);
    expect(weeks[0]?.[0]).toBe('2027-02-01');
  });

  it('va jusqu’à 6 semaines (août 2027 : 1er = dimanche)', () => {
    // Act
    const weeks = buildMonthWeeks({ year: 2027, month: 8 });

    // Assert
    expect(weeks).toHaveLength(6);
    expect(weeks[0]?.slice(0, 6)).toEqual([null, null, null, null, null, null]);
    expect(weeks[0]?.[6]).toBe('2027-08-01');
  });
});

describe('daysInMonth', () => {
  it.each([
    [2024, 2, 29],
    [2026, 2, 28],
    [2000, 2, 29],
    [2100, 2, 28],
    [2026, 4, 30],
    [2026, 12, 31],
  ])('%i-%i a %i jours', (year, month, expected) => {
    expect(daysInMonth({ year, month })).toBe(expected);
  });
});

describe('shiftMonth et sameMonth', () => {
  it.each([
    [{ year: 2026, month: 12 }, 1, { year: 2027, month: 1 }],
    [{ year: 2026, month: 1 }, -1, { year: 2025, month: 12 }],
    [{ year: 2026, month: 6 }, -18, { year: 2024, month: 12 }],
    [{ year: 2026, month: 6 }, 0, { year: 2026, month: 6 }],
  ])('décale %o de %i mois', (month, delta, expected) => {
    expect(shiftMonth(month, delta)).toEqual(expected);
  });

  it('compare deux mois', () => {
    expect(sameMonth({ year: 2026, month: 12 }, { year: 2026, month: 12 })).toBe(true);
    expect(sameMonth({ year: 2026, month: 12 }, { year: 2027, month: 12 })).toBe(false);
  });
});

describe('lecture des jours', () => {
  it('lit la partie date d’une date flottante, sans fuseau', () => {
    expect(parseDayKey('2026-12-24T23:30:00')).toEqual({ year: 2026, month: 12, day: 24 });
    expect(monthOfDay('2026-12-24')).toEqual({ year: 2026, month: 12 });
  });

  it.each([
    '2026-04-31',
    '2026-13-01',
    '2026-00-10',
    '2026-02-29',
    'pas-une-date',
    '',
    '2026-1-01',
  ])('refuse %s', (value) => {
    expect(parseDayKey(value)).toBeNull();
    expect(monthOfDay(value)).toBeNull();
  });

  it('construit et affiche les jours', () => {
    expect(dayKey(2026, 1, 5)).toBe('2026-01-05');
    expect(dayNumber('2026-01-05')).toBe('5');
    expect(formatDay('2026-12-03')).toBe('3 décembre 2026');
    expect(formatMonth({ year: 2026, month: 12 })).toBe('décembre 2026');
  });

  it('prend la date LOCALE de l’appareil pour « aujourd’hui »', () => {
    // Arrange : 31 décembre à 23 h 30, heure locale.
    const now = new Date(2026, 11, 31, 23, 30);

    // Act + Assert
    expect(dayKeyOfLocalDate(now)).toBe('2026-12-31');
  });
});

describe('classifySwipe', () => {
  it('reconnaît un geste vers la gauche comme « suivant » et vers la droite comme « précédent »', () => {
    expect(classifySwipe({ dx: -80, dy: 5 })).toBe('next');
    expect(classifySwipe({ dx: 80, dy: -5 })).toBe('previous');
  });

  it('ignore un geste trop court', () => {
    expect(classifySwipe({ dx: SWIPE_THRESHOLD_PX - 1, dy: 0 })).toBeNull();
    expect(classifySwipe({ dx: -SWIPE_THRESHOLD_PX, dy: 0 })).toBe('next');
  });

  it('ignore un défilement vertical, même un peu de travers', () => {
    expect(classifySwipe({ dx: 60, dy: 200 })).toBeNull();
    expect(classifySwipe({ dx: -60, dy: 41 })).toBeNull();
    expect(classifySwipe({ dx: -60, dy: 39 })).toBe('next');
  });

  it('accepte un seuil propre', () => {
    expect(classifySwipe({ dx: 30, dy: 0 }, 20)).toBe('previous');
  });
});
