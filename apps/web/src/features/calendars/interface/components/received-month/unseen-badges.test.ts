/**
 * Tests du rendu des pastilles « à voir » de la vue « Reçus » (ADR 0038,
 * D2) : points d'une case du mois (`DayDots`) et puces de filtre
 * (`CalendarFilterChips`).
 *
 * Pourquoi un rendu serveur (`renderToStaticMarkup`) et pas un DOM simulé :
 * ces composants sont purs (aucun état, aucun effet) ; le HTML produit suffit
 * à vérifier la présence des pastilles, sans nouvelle dépendance de test.
 * Le comportement interactif (pastille éteinte à l'ouverture, autre
 * appareil) est couvert de bout en bout par e2e/received.spec.ts.
 *
 * Règles protégées :
 * - une case porte la pastille `.day-badge` dès qu'un de ses calendriers a
 *   une photo à voir, y compris un calendrier au-delà des points dessinés ;
 *   aucune pastille pour une case seulement vue ou fermée ;
 * - la pastille de coin est le SEUL signal « à voir » d'une case : aucune
 *   marque de calendrier n'est cerclée ni rouge (ADR 0048, l'ancien contour
 *   `.day-dot--unseen` a disparu) ;
 * - pastille sans chiffre (ADR 0030, D1) ;
 * - une puce de calendrier à voir porte la pastille et le texte « (photos à
 *   voir) » réservé aux lecteurs d'écran ; la pastille est décorative.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { CalendarFilterChips, type FilterChip } from './calendar-filter-chips';
import { DayDots } from './day-dots';
import type { DayGroup } from './received-days';

const LEA = '0190f0f0-0000-7000-8000-0000000000a1';
const TOM = '0190f0f0-0000-7000-8000-0000000000a2';
const ANA = '0190f0f0-0000-7000-8000-0000000000a3';
const BOB = '0190f0f0-0000-7000-8000-0000000000a4';

/**
 * Groupe d'un jour, sans cases (seuls les comptes servent au rendu).
 *
 * @param calendarId - Calendrier.
 * @param counts - Comptes ouvertes, à voir, à venir.
 * @returns Le groupe.
 */
function group(
  calendarId: string,
  counts: { open: number; unseen: number; locked: number },
): DayGroup {
  return {
    calendarId,
    slots: [],
    openCount: counts.open,
    unseenCount: counts.unseen,
    lockedCount: counts.locked,
  };
}

/** Couleurs de test. */
const COLORS = new Map([
  [LEA, 0],
  [TOM, 1],
  [ANA, 2],
  [BOB, 3],
]);

/**
 * Rend les points d'une case.
 *
 * @param groups - Groupes du jour.
 * @returns Le HTML.
 */
function renderDots(groups: readonly DayGroup[]): string {
  return renderToStaticMarkup(createElement(DayDots, { groups, colors: COLORS }));
}

/**
 * Compte les éléments portant une classe.
 *
 * @param html - HTML rendu.
 * @param className - Classe cherchée.
 * @returns Le nombre d'occurrences.
 */
function countClass(html: string, className: string): number {
  return [...html.matchAll(/class="([^"]*)"/g)].filter((match) =>
    (match[1] ?? '').split(' ').includes(className),
  ).length;
}

describe('DayDots : pastille de la case', () => {
  it('pose une seule pastille, sans chiffre, quand une photo est à voir', () => {
    // Act
    const html = renderDots([
      group(LEA, { open: 2, unseen: 2, locked: 0 }),
      group(TOM, { open: 1, unseen: 1, locked: 0 }),
    ]);

    // Assert
    expect(countClass(html, 'day-badge')).toBe(1);
    expect(html).not.toMatch(/day-badge[^>]*>\s*\d/);
  });

  it.each([
    ['photos déjà vues', [group(LEA, { open: 2, unseen: 0, locked: 0 })]],
    ['photos fermées', [group(LEA, { open: 0, unseen: 0, locked: 1 })]],
    ['aucun groupe', []],
  ])('ne pose aucune pastille pour des %s', (_label, groups) => {
    expect(countClass(renderDots(groups), 'day-badge')).toBe(0);
  });

  it('ne signale « à voir » que par la pastille de coin, jamais sur la marque du calendrier', () => {
    // Act
    const html = renderDots([
      group(LEA, { open: 1, unseen: 0, locked: 0 }),
      group(TOM, { open: 1, unseen: 1, locked: 0 }),
      group(ANA, { open: 0, unseen: 0, locked: 1 }),
    ]);

    // Assert (ADR 0048) : une seule pastille, aucun contour sur les marques.
    expect(countClass(html, 'day-badge')).toBe(1);
    expect(countClass(html, 'new-badge')).toBe(1);
    expect(html).not.toContain('day-dot--unseen');
  });

  it('pose la pastille même si le calendrier à voir est au-delà des points dessinés', () => {
    // Arrange : trois calendriers vus, le quatrième (non dessiné) à voir.
    const groups = [
      group(LEA, { open: 1, unseen: 0, locked: 0 }),
      group(TOM, { open: 1, unseen: 0, locked: 0 }),
      group(ANA, { open: 1, unseen: 0, locked: 0 }),
      group(BOB, { open: 1, unseen: 1, locked: 0 }),
    ];

    // Act
    const html = renderDots(groups);

    // Assert
    expect(html).toContain('+1');
    expect(countClass(html, 'day-badge')).toBe(1);
  });
});

describe('CalendarFilterChips : pastille de la puce', () => {
  /**
   * Rend les puces.
   *
   * @param chips - Puces.
   * @returns Le HTML.
   */
  const renderChips = (chips: readonly FilterChip[]) =>
    renderToStaticMarkup(
      createElement(CalendarFilterChips, { chips, selected: null, onSelect: () => undefined }),
    );

  it('pose la pastille décorative et le texte pour lecteur d’écran sur la seule puce à voir', () => {
    // Act
    const html = renderChips([
      { id: LEA, label: 'Léa', color: 0, hasUnseen: true },
      { id: TOM, label: 'Tom', color: 1, hasUnseen: false },
    ]);

    // Assert : une pastille, cachée aux lecteurs d'écran, et un seul texte.
    expect(countClass(html, 'new-badge')).toBe(1);
    expect(html).toContain('<span class="new-badge" aria-hidden="true"></span>');
    expect(html.match(/\(photos à voir\)/g)).toHaveLength(1);
    // Le texte suit le nom de Léa, pas celui de Tom.
    expect(html.indexOf('(photos à voir)')).toBeGreaterThan(html.indexOf('Léa'));
    expect(html.indexOf('(photos à voir)')).toBeLessThan(html.indexOf('Tom'));
  });

  it('ne pose aucune pastille quand rien n’est à voir', () => {
    // Act
    const html = renderChips([{ id: LEA, label: 'Léa', color: 0, hasUnseen: false }]);

    // Assert
    expect(countClass(html, 'new-badge')).toBe(0);
    expect(html).not.toContain('à voir');
  });
});
