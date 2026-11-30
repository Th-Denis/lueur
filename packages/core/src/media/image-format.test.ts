/**
 * Tests de la reconnaissance du format réel d'une image et du calcul des
 * dimensions cibles (étape 5c-2, ADR 0017, D2 ; specs, section 5 « Formats de
 * médias »).
 *
 * Règles protégées :
 * - `detectImageFormat` : le format est décidé par la SIGNATURE BINAIRE,
 *   jamais par l'extension ni le type annoncé ; JPEG (FF D8 FF), PNG
 *   (8 octets de la RFC 2083) et HEIC (boîte `ftyp`, marque principale ou
 *   marque compatible HEIF) sont reconnus ; tout autre contenu (GIF, WebP,
 *   PDF, texte, AVIF) est refusé (`null`) ; des octets tronqués ne sont
 *   jamais lus au-delà de leur fin ; une boîte `ftyp` de taille absurde ne
 *   fait pas lire au-delà des octets reçus, et une marque placée APRÈS la fin
 *   déclarée de la boîte n'est pas prise en compte ;
 * - `fitWithin` : proportions gardées, plus grand côté ramené à la limite,
 *   jamais d'agrandissement, au moins 1 × 1, `RangeError` pour toute
 *   dimension non entière ou non positive.
 */
import { describe, expect, it } from 'vitest';

import { detectImageFormat, fitWithin, IMAGE_SIGNATURE_BYTES } from './image-format';

/**
 * Octets ASCII d'un texte court.
 *
 * @param text - Texte ASCII.
 * @returns Les octets.
 */
function ascii(text: string): number[] {
  return Array.from({ length: text.length }, (_value, index) => text.charCodeAt(index));
}

/**
 * Taille d'une boîte, sur 4 octets gros-boutistes.
 *
 * @param size - Taille.
 * @returns Les 4 octets.
 */
function boxSize(size: number): number[] {
  return [(size >>> 24) & 0xff, (size >>> 16) & 0xff, (size >>> 8) & 0xff, size & 0xff];
}

/**
 * Début d'un fichier ISO BMFF : boîte `ftyp` avec sa marque principale, sa
 * version (0) et ses marques compatibles.
 *
 * @param major - Marque principale (4 caractères).
 * @param compatible - Marques compatibles.
 * @param declaredSize - Taille déclarée de la boîte (par défaut, la vraie).
 * @returns Les octets.
 */
function ftyp(major: string, compatible: readonly string[], declaredSize?: number): Uint8Array {
  const body = [...ascii('ftyp'), ...ascii(major), 0, 0, 0, 0, ...compatible.flatMap(ascii)];
  return Uint8Array.from([...boxSize(declaredSize ?? body.length + 4), ...body]);
}

describe('detectImageFormat', () => {
  it.each([
    ['JFIF (FF D8 FF E0)', [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, ...ascii('JFIF')]],
    ['EXIF (FF D8 FF E1)', [0xff, 0xd8, 0xff, 0xe1, 0x00, 0x10, ...ascii('Exif')]],
    ['trois octets exactement', [0xff, 0xd8, 0xff]],
  ])('reconnaît un JPEG (%s)', (_label, bytes) => {
    expect(detectImageFormat(Uint8Array.from(bytes))).toBe('jpeg');
  });

  it('reconnaît un PNG à sa signature de 8 octets', () => {
    // Arrange : signature puis début de la boîte IHDR.
    const bytes = Uint8Array.from([
      0x89,
      0x50,
      0x4e,
      0x47,
      0x0d,
      0x0a,
      0x1a,
      0x0a,
      0,
      0,
      0,
      13,
      ...ascii('IHDR'),
    ]);

    // Act + Assert
    expect(detectImageFormat(bytes)).toBe('png');
  });

  it.each(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'msf1'])(
    'reconnaît un HEIC à sa marque principale %s',
    (brand) => {
      expect(detectImageFormat(ftyp(brand, []))).toBe('heic');
    },
  );

  it('reconnaît un HEIC par une marque compatible quand la marque principale est inconnue', () => {
    // Arrange : marque principale quelconque, « heic » en troisième marque compatible.
    const bytes = ftyp('abcd', ['isom', 'mp41', 'heic']);

    // Act + Assert
    expect(detectImageFormat(bytes)).toBe('heic');
  });

  it('refuse un fichier ISO BMFF sans aucune marque HEIF (vidéo MP4)', () => {
    expect(detectImageFormat(ftyp('isom', ['isom', 'iso2', 'avc1', 'mp41']))).toBeNull();
  });

  it('refuse un AVIF dont les marques sont avif et miaf', () => {
    expect(detectImageFormat(ftyp('avif', ['avif', 'miaf']))).toBeNull();
  });

  // Un AVIF réel (libavif, Chrome, GIMP) déclare `mif1` parmi ses marques
  // compatibles (ISO/IEC 23000-22) : la marque principale `avif` est donc
  // refusée AVANT l'examen des marques compatibles (défaut trouvé par
  // test-writer en 5c-2, corrigé).
  it('refuse un AVIF réel, qui déclare aussi la marque générique mif1', () => {
    expect(detectImageFormat(ftyp('avif', ['avif', 'mif1', 'miaf', 'MA1B']))).toBeNull();
  });

  it.each([
    ['GIF89a', ascii('GIF89a')],
    ['GIF87a', ascii('GIF87a')],
    ['WebP', [...ascii('RIFF'), 0x24, 0, 0, 0, ...ascii('WEBPVP8 ')]],
    ['PDF', ascii('%PDF-1.7')],
    ['BMP', ascii('BM')],
    ['texte renommé en .jpg', ascii('Bonjour, ceci est un texte')],
    ['HTML', ascii('<!doctype html>')],
    ['SVG', ascii('<svg xmlns="http://www.w3.org/2000/svg">')],
    ['vide', []],
  ])('refuse un contenu qui n’est pas une image acceptée (%s)', (_label, bytes) => {
    expect(detectImageFormat(Uint8Array.from(bytes))).toBeNull();
  });

  it.each([
    ['JPEG à 2 octets', [0xff, 0xd8]],
    ['JPEG au second octet faux', [0xff, 0xd9, 0xff]],
    ['PNG à 7 octets', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a]],
    ['PNG au dernier octet faux', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0b]],
    ['ftyp sans marque', [0, 0, 0, 24, ...ascii('ftyp')]],
    ['ftyp à marque principale tronquée', [0, 0, 0, 24, ...ascii('ftyphei')]],
    ['« ftyp » mal placé', [0, 0, 0, ...ascii('ftypheic')]],
  ])('refuse des octets tronqués ou décalés (%s)', (_label, bytes) => {
    expect(detectImageFormat(Uint8Array.from(bytes))).toBeNull();
  });

  it('borne la recherche aux octets reçus quand la boîte ftyp déclare une taille absurde', () => {
    // Arrange : taille déclarée de 4 Gio, aucune marque HEIF dans les octets reçus.
    const bytes = ftyp('abcd', ['isom', 'mp41'], 0xffffffff);

    // Act + Assert : aucune lecture hors limites, refus.
    expect(detectImageFormat(bytes)).toBeNull();
  });

  it('trouve une marque compatible présente malgré une taille de boîte absurde', () => {
    expect(detectImageFormat(ftyp('abcd', ['isom', 'heic'], 0xffffffff))).toBe('heic');
  });

  it('ignore une marque HEIF placée après la fin déclarée de la boîte ftyp', () => {
    // Arrange : boîte de 20 octets (une seule marque compatible, « isom ») ;
    // « heic » suit, hors de la boîte.
    const bytes = ftyp('abcd', ['isom', 'heic'], 20);

    // Act + Assert
    expect(detectImageFormat(bytes)).toBeNull();
  });

  it('ignore les marques compatibles quand la boîte ftyp déclare une taille trop petite', () => {
    expect(detectImageFormat(ftyp('abcd', ['heic'], 8))).toBeNull();
  });

  it('se contente des 64 premiers octets annoncés (IMAGE_SIGNATURE_BYTES)', () => {
    // Arrange : un JPEG de 64 octets exactement.
    const bytes = new Uint8Array(IMAGE_SIGNATURE_BYTES);
    bytes.set([0xff, 0xd8, 0xff, 0xdb]);

    // Act + Assert
    expect(IMAGE_SIGNATURE_BYTES).toBe(64);
    expect(detectImageFormat(bytes)).toBe('jpeg');
  });
});

describe('fitWithin', () => {
  it.each([
    ['paysage', { width: 4000, height: 3000 }, { width: 2048, height: 1536 }],
    ['portrait', { width: 3000, height: 4000 }, { width: 1536, height: 2048 }],
    ['carré', { width: 5000, height: 5000 }, { width: 2048, height: 2048 }],
    ['déjà à la limite', { width: 2048, height: 1000 }, { width: 2048, height: 1000 }],
    ['plus petit que la limite', { width: 800, height: 600 }, { width: 800, height: 600 }],
    ['1 × 1', { width: 1, height: 1 }, { width: 1, height: 1 }],
  ])('ramène une image %s dans 2 048 px sans jamais l’agrandir', (_label, size, expected) => {
    expect(fitWithin(size, 2048)).toEqual(expected);
  });

  it('arrondit au pixel le plus proche (miniature de 480 px)', () => {
    expect(fitWithin({ width: 4032, height: 3024 }, 480)).toEqual({ width: 480, height: 360 });
    expect(fitWithin({ width: 1000, height: 333 }, 480)).toEqual({ width: 480, height: 160 });
  });

  it('garde au moins 1 pixel pour un côté très fin', () => {
    expect(fitWithin({ width: 10_000, height: 1 }, 2048)).toEqual({ width: 2048, height: 1 });
    expect(fitWithin({ width: 1, height: 10_000 }, 480)).toEqual({ width: 1, height: 480 });
  });

  it.each([
    ['largeur nulle', { width: 0, height: 10 }, 2048],
    ['hauteur négative', { width: 10, height: -1 }, 2048],
    ['largeur fractionnaire', { width: 1.5, height: 10 }, 2048],
    ['hauteur NaN', { width: 10, height: Number.NaN }, 2048],
    ['largeur infinie', { width: Number.POSITIVE_INFINITY, height: 10 }, 2048],
    ['limite nulle', { width: 10, height: 10 }, 0],
    ['limite fractionnaire', { width: 10, height: 10 }, 2.5],
  ])('lève une RangeError pour une dimension invalide (%s)', (_label, size, maxSide) => {
    expect(() => fitWithin(size, maxSide)).toThrow(RangeError);
  });
});
