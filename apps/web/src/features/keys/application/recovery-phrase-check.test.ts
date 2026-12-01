/**
 * Tests de la ressaisie de mots de la phrase de récupération (logique pure,
 * ADR 0011 et ADR 0027).
 *
 * Règles protégées : casse, accents et espaces tolérés ; un seul mot faux
 * suffit à refuser ; refus fermé sans position, pour une position hors de la
 * phrase ou pour une saisie qui n'est pas du texte.
 */
import { describe, expect, it } from 'vitest';

import { checkedWordsMatch, comparableWord } from './recovery-phrase-check';

/** Phrase fictive de 12 mots (avec accents). */
const WORDS = [
  'abaisser',
  'élève',
  'cadeau',
  'dégager',
  'éclipse',
  'fébrile',
  'galaxie',
  'hélice',
  'idéal',
  'jardin',
  'kayak',
  'lézard',
];

describe('comparableWord', () => {
  it('ignore casse, accents et espaces autour', () => {
    expect(comparableWord('  ÉLÈVE ')).toBe('eleve');
    expect(comparableWord('Lézard')).toBe(comparableWord('lezard'));
  });
});

describe('checkedWordsMatch', () => {
  it('accepte les bons mots, même sans accents ni casse', () => {
    // Arrange
    const typed = new Map([
      [1, ' ELEVE'],
      [6, 'galaxie'],
      [11, 'lezard '],
    ]);
    // Act + Assert
    expect(checkedWordsMatch(WORDS, [1, 6, 11], (position) => typed.get(position))).toBe(true);
  });

  it('refuse dès qu’un mot ne correspond pas', () => {
    const typed = new Map([
      [1, 'élève'],
      [6, 'galaxie'],
      [11, 'jardin'],
    ]);
    expect(checkedWordsMatch(WORDS, [1, 6, 11], (position) => typed.get(position))).toBe(false);
  });

  it('refuse sans position, pour une position hors de la phrase ou une saisie non textuelle', () => {
    expect(checkedWordsMatch(WORDS, [], () => 'abaisser')).toBe(false);
    expect(checkedWordsMatch(WORDS, [12], () => '')).toBe(false);
    expect(checkedWordsMatch(WORDS, [0], () => null)).toBe(false);
    expect(checkedWordsMatch(WORDS, [0], () => new Blob(['abaisser']))).toBe(false);
  });
});
