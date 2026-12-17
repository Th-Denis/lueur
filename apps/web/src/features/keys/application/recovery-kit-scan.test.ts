/**
 * Tests de la lecture d'un QR de kit de secours (ADR 0046) : la phrase est
 * reconnue, tout autre texte est refusé ; et le QR créé par `@lueur/core`
 * se relit bien avec jsQR (la bibliothèque de la caméra), à partir d'une
 * image rendue en pixels.
 */
import { recoveryKitQrMatrix } from '@lueur/core';
import jsQR from 'jsqr';
import { describe, expect, it } from 'vitest';

import { phraseFromKitQr } from './recovery-kit-scan';

/** Phrase d'exemple (mots de la liste française, dont des accentués). */
const WORDS = [
  'abaisser',
  'élève',
  'façade',
  'gâteau',
  'naïf',
  'théorie',
  'zèbre',
  'abeille',
  'cétacé',
  'défi',
  'nuage',
  'voyage',
];

/**
 * Rend une matrice de QR en pixels RVBA, avec une marge blanche de 4 modules.
 *
 * @param matrix - Matrice (`true` = noir).
 * @param scale - Pixels par module.
 * @returns Pixels, largeur et hauteur.
 */
function render(
  matrix: readonly (readonly boolean[])[],
  scale: number,
): { data: Uint8ClampedArray; side: number } {
  const quiet = 4;
  const side = (matrix.length + quiet * 2) * scale;
  const data = new Uint8ClampedArray(side * side * 4).fill(255);
  matrix.forEach((row, y) => {
    row.forEach((dark, x) => {
      if (!dark) {
        return;
      }
      for (let dy = 0; dy < scale; dy += 1) {
        for (let dx = 0; dx < scale; dx += 1) {
          const offset = (((y + quiet) * scale + dy) * side + (x + quiet) * scale + dx) * 4;
          data[offset] = 0;
          data[offset + 1] = 0;
          data[offset + 2] = 0;
        }
      }
    });
  });
  return { data, side };
}

describe('phraseFromKitQr', () => {
  it('reconnaît 12 mots et normalise les espaces', () => {
    expect(phraseFromKitQr(`  ${WORDS.join('   ')}\n`)).toBe(WORDS.join(' '));
  });

  it('recompose les accents décomposés', () => {
    const decomposed = WORDS.join(' ').normalize('NFD');
    expect(phraseFromKitQr(decomposed)).toBe(WORDS.join(' '));
  });

  it('refuse un QR absent, une adresse, un nombre de mots différent ou des chiffres', () => {
    expect(phraseFromKitQr(null)).toBeNull();
    expect(phraseFromKitQr('https://exemple.test/phrase')).toBeNull();
    expect(phraseFromKitQr(WORDS.slice(0, 11).join(' '))).toBeNull();
    expect(phraseFromKitQr([...WORDS, 'nuage'].join(' '))).toBeNull();
    expect(phraseFromKitQr([...WORDS.slice(0, 11), 'mot1'].join(' '))).toBeNull();
    expect(phraseFromKitQr([...WORDS.slice(0, 11), 'Majuscule'].join(' '))).toBeNull();
    expect(phraseFromKitQr('a '.repeat(300))).toBeNull();
  });
});

describe('QR du kit relu par jsQR', () => {
  it('rend exactement la phrase écrite par @lueur/core', () => {
    const { data, side } = render(recoveryKitQrMatrix(WORDS), 6);
    const read = jsQR(data, side, side);
    expect(read).not.toBeNull();
    expect(phraseFromKitQr(read?.data ?? null)).toBe(WORDS.join(' '));
  });
});
