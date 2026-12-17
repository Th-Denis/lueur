/**
 * Tests du kit de secours (ADR 0046) : encodage Windows-1252, structure du PDF
 * (en-tête, objets, table des renvois exacte au octet près), présence des
 * 12 mots dans l'ordre, QR code qui reprend les mots, refus d'une phrase
 * incomplète, échappement des caractères spéciaux du PDF.
 */
import { describe, expect, it } from 'vitest';

import { encodeWindows1252 } from './cp1252';
import {
  buildRecoveryKitPdf,
  RECOVERY_KIT_FILENAME,
  recoveryKitQrMatrix,
  recoveryKitQrText,
} from './recovery-kit';

/** Phrase d'exemple (mots de la liste française, dont des mots accentués). */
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
] as const;

/**
 * Lit un PDF comme une chaîne d'un caractère par octet (Latin-1).
 *
 * @param pdf - Octets du fichier.
 * @returns La chaîne.
 */
function asLatin1(pdf: Uint8Array): string {
  return Array.from(pdf, (byte) => String.fromCharCode(byte)).join('');
}

describe('encodeWindows1252', () => {
  it('encode l’ASCII et les accents français sur un octet', () => {
    expect(Array.from(encodeWindows1252('Aé ç'))).toEqual([0x41, 0xe9, 0x20, 0xe7]);
  });

  it('encode les caractères propres à Windows-1252 (’, œ, …, €)', () => {
    expect(Array.from(encodeWindows1252('’œ…€'))).toEqual([0x92, 0x9c, 0x85, 0x80]);
  });

  it('recompose les accents décomposés (NFD → NFC)', () => {
    expect(Array.from(encodeWindows1252('é'))).toEqual([0xe9]);
  });

  it('remplace un caractère non représentable ou de contrôle par « ? »', () => {
    expect(Array.from(encodeWindows1252('a😀\tб'))).toEqual([0x61, 0x3f, 0x3f, 0x3f]);
  });

  it('garde le saut de ligne, qui sépare les instructions du PDF', () => {
    expect(Array.from(encodeWindows1252('a\nb'))).toEqual([0x61, 0x0a, 0x62]);
  });
});

describe('recoveryKitQrText et recoveryKitQrMatrix', () => {
  it('le QR porte seulement les 12 mots séparés par une espace', () => {
    expect(recoveryKitQrText(WORDS)).toBe(WORDS.join(' '));
    expect(recoveryKitQrText(WORDS)).not.toMatch(/https?:|\//);
  });

  it('rend une matrice carrée de booléens, sans marge', () => {
    const matrix = recoveryKitQrMatrix(WORDS);
    expect(matrix.length).toBeGreaterThanOrEqual(21);
    for (const row of matrix) {
      expect(row).toHaveLength(matrix.length);
    }
    // Motif de repérage en haut à gauche : coin noir, sans marge blanche.
    expect(matrix[0]?.[0]).toBe(true);
  });
});

describe('buildRecoveryKitPdf', () => {
  const pdf = buildRecoveryKitPdf({ pseudo: 'alice', createdOn: '17 décembre 2026', words: WORDS });
  const text = asLatin1(pdf);

  it('produit un PDF 1.4 complet', () => {
    expect(text.startsWith('%PDF-1.4\n')).toBe(true);
    expect(text.endsWith('%%EOF\n')).toBe(true);
    expect(RECOVERY_KIT_FILENAME).toMatch(/\.pdf$/);
  });

  it('a une table des renvois exacte : chaque position pointe sur son objet', () => {
    const startxref = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(text)?.[1]);
    expect(text.slice(startxref, startxref + 4)).toBe('xref');
    const offsets = [...text.slice(startxref).matchAll(/^(\d{10}) 00000 n $/gm)].map((match) =>
      Number(match[1]),
    );
    expect(offsets).toHaveLength(6);
    offsets.forEach((offset, index) => {
      expect(text.slice(offset).startsWith(`${String(index + 1)} 0 obj\n`)).toBe(true);
    });
  });

  it('déclare la longueur exacte du flux de contenu', () => {
    const match = /<< \/Length (\d+) >>\nstream\n/.exec(text);
    expect(match).not.toBeNull();
    const start = (match?.index ?? 0) + (match?.[0].length ?? 0);
    const length = Number(match?.[1]);
    expect(text.slice(start + length, start + length + 10)).toBe('\nendstream');
  });

  it('contient les 12 mots numérotés dans l’ordre, encodés en Windows-1252', () => {
    let position = 0;
    WORDS.forEach((word, index) => {
      const expected = asLatin1(encodeWindows1252(`(${String(index + 1)}. ${word})`));
      const found = text.indexOf(expected, position);
      expect(found).toBeGreaterThan(position);
      position = found;
    });
  });

  it('contient le pseudo, la date et les consignes', () => {
    expect(text).toContain('(Compte : alice)');
    expect(text).toContain(asLatin1(encodeWindows1252('(Créé le 17 décembre 2026)')));
    expect(text).toContain('Scanner mon kit');
  });

  it('dessine le QR code : un rectangle plein par module noir', () => {
    const dark = recoveryKitQrMatrix(WORDS)
      .flat()
      .filter((module) => module).length;
    expect(text.match(/ re$/gm)).toHaveLength(dark);
  });

  it('échappe les parenthèses et barres obliques inverses d’un pseudo', () => {
    const tricky = asLatin1(
      buildRecoveryKitPdf({ pseudo: 'a(b)c\\d', createdOn: '1 janvier 2027', words: WORDS }),
    );
    expect(tricky).toContain('(Compte : a\\(b\\)c\\\\d)');
  });

  it('met un pseudo sur une seule ligne (caractères de contrôle remplacés)', () => {
    const multiline = asLatin1(
      buildRecoveryKitPdf({ pseudo: 'a\nb\rc', createdOn: '1 janvier 2027', words: WORDS }),
    );
    expect(multiline).toContain('(Compte : a b c)');
  });

  it('refuse une phrase qui ne compte pas 12 mots', () => {
    expect(() =>
      buildRecoveryKitPdf({ pseudo: 'alice', createdOn: 'x', words: WORDS.slice(0, 11) }),
    ).toThrow(RangeError);
  });
});
