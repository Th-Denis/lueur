/**
 * Tests des retouches d'une photo avant chiffrement (éditeur de
 * l'expéditeur) : rotation par quarts de tour, recadrage, filtre de couleur.
 *
 * Règles protégées :
 * - `rotateEdits` : quatre quarts de tour dans un sens ramènent aux retouches
 *   de départ (recadrage compris) ; un quart dans un sens puis dans l'autre
 *   aussi ; la zone choisie tourne avec l'image ;
 * - `sourceCrop` : pour chaque nombre de quarts, la zone lue dans l'image
 *   d'origine est celle que l'utilisateur a choisie sur l'image tournée (un
 *   point de l'image d'origine retombe au même endroit) ;
 * - `cropToPixels` : rectangle entier, toujours dans l'image, d'au moins
 *   1 pixel, même pour des fractions extrêmes ;
 * - `clampCrop` : valeurs non finies ou hors bornes ramenées dans l'image ;
 * - `fitCropToAspect` : le rapport demandé est obtenu en PIXELS (pas en
 *   fractions), le cadre reste dans l'image et est le plus grand possible ;
 * - `dragCrop` : cadre borné à l'image, taille minimale, proportions
 *   respectées, coin opposé immobile ;
 * - `photoEditsSchema` : champs en trop, valeurs hors bornes et recadrage
 *   débordant refusés ;
 * - `applyColorMatrix` / `filterMatrix` : alpha intact, valeurs bornées à
 *   0..255, noir et blanc gris (R = G = B), aucun filtre pour l'original.
 *
 * Tout est déterministe : les cas « nombreux » viennent d'un générateur
 * pseudo-aléatoire à graine fixe, jamais de `Math.random`.
 */
import { describe, expect, it } from 'vitest';

import {
  applyColorMatrix,
  clampCrop,
  CROP_ASPECTS,
  cropToPixels,
  dragCrop,
  filterMatrix,
  fitCropToAspect,
  FULL_CROP,
  isIdentityEdit,
  MIN_CROP_FRACTION,
  NO_EDITS,
  PHOTO_FILTER_LABELS,
  PHOTO_FILTERS,
  photoEditsSchema,
  rotatedSize,
  rotateEdits,
  sourceCrop,
  type CropHandle,
  type CropRect,
  type PhotoEdits,
  type QuarterTurns,
} from './photo-edits';

/** Précision des comparaisons de fractions (chiffres après la virgule). */
const DIGITS = 9;

/**
 * Générateur pseudo-aléatoire déterministe (mulberry32).
 *
 * @param seed - Graine.
 * @returns Une fonction qui rend un nombre dans [0, 1).
 */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Recadrages valides tirés au hasard (graine fixe).
 *
 * @param count - Nombre de recadrages.
 * @param seed - Graine.
 * @returns Les recadrages, tous dans l'image et au-dessus du minimum.
 */
function randomCrops(count: number, seed: number): CropRect[] {
  const next = seeded(seed);
  return Array.from({ length: count }, () => {
    const width = MIN_CROP_FRACTION + next() * (1 - MIN_CROP_FRACTION);
    const height = MIN_CROP_FRACTION + next() * (1 - MIN_CROP_FRACTION);
    return { x: next() * (1 - width), y: next() * (1 - height), width, height };
  });
}

/**
 * Vérifie que deux recadrages sont égaux à la précision près.
 *
 * @param actual - Recadrage obtenu.
 * @param expected - Recadrage attendu.
 */
function expectCropClose(actual: CropRect, expected: CropRect): void {
  expect(actual.x).toBeCloseTo(expected.x, DIGITS);
  expect(actual.y).toBeCloseTo(expected.y, DIGITS);
  expect(actual.width).toBeCloseTo(expected.width, DIGITS);
  expect(actual.height).toBeCloseTo(expected.height, DIGITS);
}

/**
 * Vérifie qu'un recadrage est dans l'image et au-dessus du minimum.
 *
 * @param crop - Recadrage.
 */
function expectCropInside(crop: CropRect): void {
  expect(crop.x).toBeGreaterThanOrEqual(0);
  expect(crop.y).toBeGreaterThanOrEqual(0);
  expect(crop.width).toBeGreaterThanOrEqual(MIN_CROP_FRACTION - 1e-12);
  expect(crop.height).toBeGreaterThanOrEqual(MIN_CROP_FRACTION - 1e-12);
  expect(crop.x + crop.width).toBeLessThanOrEqual(1 + 1e-12);
  expect(crop.y + crop.height).toBeLessThanOrEqual(1 + 1e-12);
}

/**
 * Point de l'image après un quart de tour horaire, en fractions. Référence
 * indépendante du code testé : (u, v) → (1 − v, u).
 *
 * @param point - Point (u, v) de l'image avant le quart de tour.
 * @returns Le point dans l'image tournée.
 */
function rotatePointClockwise(point: readonly [number, number]): [number, number] {
  return [1 - point[1], point[0]];
}

/**
 * Point de l'image d'origine après plusieurs quarts de tour horaires.
 *
 * @param point - Point de l'image d'origine.
 * @param turns - Quarts de tour.
 * @returns Le point dans l'image tournée.
 */
function rotatePoint(point: readonly [number, number], turns: number): [number, number] {
  let current: [number, number] = [point[0], point[1]];
  for (let turn = 0; turn < turns; turn += 1) {
    current = rotatePointClockwise(current);
  }
  return current;
}

/**
 * Indique si un point est dans un rectangle (bords compris, à la précision près).
 *
 * @param point - Point.
 * @param rect - Rectangle.
 * @returns `true` si le point est dedans.
 */
function contains(point: readonly [number, number], rect: CropRect): boolean {
  const tolerance = 1e-9;
  return (
    point[0] >= rect.x - tolerance &&
    point[0] <= rect.x + rect.width + tolerance &&
    point[1] >= rect.y - tolerance &&
    point[1] <= rect.y + rect.height + tolerance
  );
}

const ALL_TURNS: readonly QuarterTurns[] = [0, 1, 2, 3];

describe('constantes', () => {
  it('« aucune retouche » est l’image entière, sans rotation ni filtre', () => {
    expect(NO_EDITS).toEqual({ turns: 0, crop: FULL_CROP, filter: 'none' });
    expect(FULL_CROP).toEqual({ x: 0, y: 0, width: 1, height: 1 });
  });

  it('chaque filtre a un libellé français, l’original en premier', () => {
    expect(PHOTO_FILTERS[0]).toBe('none');
    for (const filter of PHOTO_FILTERS) {
      expect(PHOTO_FILTER_LABELS[filter]).toMatch(/\S/);
    }
  });

  it('les proportions proposées sont Libre, Carré, 3:4 et 4:3', () => {
    expect(CROP_ASPECTS.map((entry) => [entry.label, entry.ratio])).toEqual([
      ['Libre', null],
      ['Carré', 1],
      ['3:4', 3 / 4],
      ['4:3', 4 / 3],
    ]);
  });
});

describe('isIdentityEdit', () => {
  it('reconnaît l’absence de retouche, même à une imprécision de calcul près', () => {
    expect(isIdentityEdit(NO_EDITS)).toBe(true);
    expect(
      isIdentityEdit({
        ...NO_EDITS,
        crop: { x: 1e-9, y: -1e-9, width: 1 - 1e-9, height: 1 + 1e-9 },
      }),
    ).toBe(true);
  });

  it.each<[string, PhotoEdits]>([
    ['une rotation', { ...NO_EDITS, turns: 2 }],
    ['un filtre', { ...NO_EDITS, filter: 'mono' }],
    ['un décalage horizontal', { ...NO_EDITS, crop: { x: 0.1, y: 0, width: 0.9, height: 1 } }],
    ['un décalage vertical', { ...NO_EDITS, crop: { x: 0, y: 0.1, width: 1, height: 0.9 } }],
    ['une largeur réduite', { ...NO_EDITS, crop: { x: 0, y: 0, width: 0.5, height: 1 } }],
    ['une hauteur réduite', { ...NO_EDITS, crop: { x: 0, y: 0, width: 1, height: 0.5 } }],
  ])('voit une retouche dès qu’il y a %s', (_label, edits) => {
    expect(isIdentityEdit(edits)).toBe(false);
  });
});

describe('rotatedSize', () => {
  it('échange largeur et hauteur pour un nombre impair de quarts de tour', () => {
    const size = { width: 4000, height: 3000 };
    expect(rotatedSize(size, 0)).toEqual(size);
    expect(rotatedSize(size, 1)).toEqual({ width: 3000, height: 4000 });
    expect(rotatedSize(size, 2)).toEqual(size);
    expect(rotatedSize(size, 3)).toEqual({ width: 3000, height: 4000 });
  });
});

describe('rotateEdits', () => {
  const crops = randomCrops(200, 0xc0ffee);

  it('quatre quarts de tour dans un même sens ramènent aux retouches de départ', () => {
    for (const direction of [1, -1] as const) {
      for (const crop of crops) {
        // Arrange
        const start: PhotoEdits = { turns: 0, crop, filter: 'warm' };

        // Act
        let edits = start;
        for (let turn = 0; turn < 4; turn += 1) {
          edits = rotateEdits(edits, direction);
        }

        // Assert
        expect(edits.turns).toBe(0);
        expect(edits.filter).toBe('warm');
        expectCropClose(edits.crop, crop);
      }
    }
  });

  it('un quart dans un sens puis dans l’autre ramène au départ, quel que soit le point de départ', () => {
    for (const turns of ALL_TURNS) {
      for (const crop of crops) {
        const start: PhotoEdits = { turns, crop, filter: 'none' };
        const forthBack = rotateEdits(rotateEdits(start, 1), -1);
        const backForth = rotateEdits(rotateEdits(start, -1), 1);
        expect(forthBack.turns).toBe(turns);
        expect(backForth.turns).toBe(turns);
        expectCropClose(forthBack.crop, crop);
        expectCropClose(backForth.crop, crop);
      }
    }
  });

  it('fait tourner le compteur modulo 4 dans les deux sens', () => {
    expect(rotateEdits({ ...NO_EDITS, turns: 3 }, 1).turns).toBe(0);
    expect(rotateEdits({ ...NO_EDITS, turns: 0 }, -1).turns).toBe(3);
    expect(rotateEdits({ ...NO_EDITS, turns: 1 }, 1).turns).toBe(2);
  });

  it('fait tourner la zone choisie avec l’image (quart horaire : le haut-gauche passe en haut-droite)', () => {
    // Arrange : quart supérieur gauche de l'image.
    const edits: PhotoEdits = {
      ...NO_EDITS,
      crop: { x: 0, y: 0, width: 0.5, height: 0.25 },
    };

    // Act
    const clockwise = rotateEdits(edits, 1);
    const counter = rotateEdits(edits, -1);

    // Assert : côtés échangés, coin haut-gauche → haut-droite (horaire) ou
    // bas-gauche (antihoraire).
    expectCropClose(clockwise.crop, { x: 0.75, y: 0, width: 0.25, height: 0.5 });
    expectCropClose(counter.crop, { x: 0, y: 0.5, width: 0.25, height: 0.5 });
  });

  it('garde un recadrage tourné toujours dans l’image', () => {
    for (const crop of crops) {
      let edits: PhotoEdits = { turns: 0, crop, filter: 'none' };
      for (let turn = 0; turn < 4; turn += 1) {
        edits = rotateEdits(edits, 1);
        expectCropInside(edits.crop);
      }
    }
  });

  it('laisse l’image entière entière', () => {
    expect(rotateEdits(NO_EDITS, 1).crop).toEqual(FULL_CROP);
    expect(rotateEdits(NO_EDITS, -1).crop).toEqual(FULL_CROP);
  });
});

describe('sourceCrop', () => {
  const crops = randomCrops(200, 0xbada55);

  it('sans rotation, rend le recadrage tel quel', () => {
    const crop = { x: 0.1, y: 0.2, width: 0.3, height: 0.4 };
    expect(sourceCrop(crop, 0)).toEqual(crop);
  });

  it.each(ALL_TURNS)(
    'retrouve la zone d’origine choisie avant %i quart(s) de tour (cohérent avec rotateEdits)',
    (turns) => {
      for (const crop of crops) {
        // Arrange : zone choisie sur l'image d'origine, puis tournée.
        let edits: PhotoEdits = { turns: 0, crop, filter: 'none' };
        for (let turn = 0; turn < turns; turn += 1) {
          edits = rotateEdits(edits, 1);
        }

        // Act
        const source = sourceCrop(edits.crop, edits.turns);

        // Assert
        expect(edits.turns).toBe(turns);
        expectCropClose(source, crop);
      }
    },
  );

  it.each(ALL_TURNS)(
    'avec %i quart(s) de tour, un point de l’image d’origine tombe dans le recadrage tourné si et seulement s’il est dans la zone lue',
    (turns) => {
      const next = seeded(0x5eed + turns);
      for (const crop of crops.slice(0, 50)) {
        // Arrange : zone source lue pour ce recadrage de l'image tournée.
        const source = sourceCrop(crop, turns);
        expectCropInside(source);
        for (let sample = 0; sample < 40; sample += 1) {
          const point: [number, number] = [next(), next()];

          // Act : le point d'origine, une fois l'image tournée (référence
          // indépendante du code testé).
          const moved = rotatePoint(point, turns);

          // Assert
          expect(contains(moved, crop)).toBe(contains(point, source));
        }
        // Les coins de la zone source retombent sur les coins du recadrage.
        const corners: [number, number][] = [
          [source.x, source.y],
          [source.x + source.width, source.y],
          [source.x, source.y + source.height],
          [source.x + source.width, source.y + source.height],
        ];
        for (const corner of corners) {
          expect(contains(rotatePoint(corner, turns), crop)).toBe(true);
        }
      }
    },
  );
});

describe('clampCrop', () => {
  it('laisse un recadrage valide inchangé', () => {
    const crop = { x: 0.1, y: 0.2, width: 0.5, height: 0.6 };
    expect(clampCrop(crop)).toEqual(crop);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    'remplace %s par l’image entière (taille) ou l’origine (position)',
    (bad) => {
      expect(clampCrop({ x: bad, y: bad, width: bad, height: bad })).toEqual(FULL_CROP);
      expect(clampCrop({ x: bad, y: 0.5, width: 0.2, height: 0.2 })).toEqual({
        x: 0,
        y: 0.5,
        width: 0.2,
        height: 0.2,
      });
    },
  );

  it('impose la taille minimale et ramène le cadre dans l’image', () => {
    expect(clampCrop({ x: -0.5, y: 2, width: 0, height: -1 })).toEqual({
      x: 0,
      y: 1 - MIN_CROP_FRACTION,
      width: MIN_CROP_FRACTION,
      height: MIN_CROP_FRACTION,
    });
    expect(clampCrop({ x: 0.9, y: 0.9, width: 3, height: 0.5 })).toEqual({
      x: 0,
      y: 0.5,
      width: 1,
      height: 0.5,
    });
  });

  it('rend toujours un recadrage accepté par le schéma', () => {
    const next = seeded(42);
    const wild = (): number => (next() - 0.3) * 3;
    for (let index = 0; index < 500; index += 1) {
      const crop = clampCrop({ x: wild(), y: wild(), width: wild(), height: wild() });
      expectCropInside(crop);
      expect(photoEditsSchema.safeParse({ ...NO_EDITS, crop }).success).toBe(true);
    }
  });
});

describe('cropToPixels', () => {
  it('convertit des fractions en pixels entiers', () => {
    expect(
      cropToPixels({ x: 0.25, y: 0.5, width: 0.5, height: 0.25 }, { width: 400, height: 200 }),
    ).toEqual({
      x: 100,
      y: 100,
      width: 200,
      height: 50,
    });
    expect(cropToPixels(FULL_CROP, { width: 4032, height: 3024 })).toEqual({
      x: 0,
      y: 0,
      width: 4032,
      height: 3024,
    });
  });

  it('reste dans l’image et fait au moins 1 pixel, même pour des fractions extrêmes', () => {
    // Arrange : tailles minuscules à grandes, fractions dans et hors bornes.
    const next = seeded(7);
    const sizes = [
      { width: 1, height: 1 },
      { width: 1, height: 9 },
      { width: 3, height: 2 },
      { width: 17, height: 5 },
      { width: 4032, height: 3024 },
    ];
    const extremes: CropRect[] = [
      { x: 1, y: 1, width: MIN_CROP_FRACTION, height: MIN_CROP_FRACTION },
      { x: 0.999, y: 0.999, width: 0.999, height: 0.999 },
      { x: 0, y: 0, width: 0, height: 0 },
      { x: -1, y: -1, width: 3, height: 3 },
      { x: 0.5, y: 0.5, width: 0.5, height: 0.5 },
      ...Array.from({ length: 300 }, () => ({
        x: next() * 1.2 - 0.1,
        y: next() * 1.2 - 0.1,
        width: next() * 1.2,
        height: next() * 1.2,
      })),
    ];

    for (const size of sizes) {
      for (const crop of extremes) {
        // Act
        const pixels = cropToPixels(crop, size);

        // Assert
        for (const value of [pixels.x, pixels.y, pixels.width, pixels.height]) {
          expect(Number.isInteger(value)).toBe(true);
        }
        expect(pixels.x).toBeGreaterThanOrEqual(0);
        expect(pixels.y).toBeGreaterThanOrEqual(0);
        expect(pixels.width).toBeGreaterThanOrEqual(1);
        expect(pixels.height).toBeGreaterThanOrEqual(1);
        expect(pixels.x + pixels.width).toBeLessThanOrEqual(size.width);
        expect(pixels.y + pixels.height).toBeLessThanOrEqual(size.height);
      }
    }
  });
});

describe('fitCropToAspect', () => {
  const images = [
    { width: 4000, height: 3000 },
    { width: 3000, height: 4000 },
    { width: 1080, height: 1920 },
    { width: 2048, height: 2048 },
    { width: 1201, height: 799 },
  ];
  const ratios = CROP_ASPECTS.flatMap((entry) => (entry.ratio === null ? [] : [entry.ratio]));

  it('donne le rapport demandé en PIXELS, pas en fractions', () => {
    for (const image of images) {
      for (const ratio of ratios) {
        for (const start of [FULL_CROP, ...randomCrops(20, image.width + image.height)]) {
          // Act
          const crop = fitCropToAspect(start, ratio, image);

          // Assert : largeur / hauteur en pixels = ratio.
          const pixelRatio = (crop.width * image.width) / (crop.height * image.height);
          expect(pixelRatio).toBeCloseTo(ratio, 9);
          expectCropInside(crop);
        }
      }
    }
  });

  it('un carré sur une photo paysage 4000 × 3000 occupe toute la hauteur et 3/4 de la largeur, centré', () => {
    const crop = fitCropToAspect(FULL_CROP, 1, { width: 4000, height: 3000 });
    expectCropClose(crop, { x: 0.125, y: 0, width: 0.75, height: 1 });
    // Et en pixels, après arrondi : un vrai carré.
    const pixels = cropToPixels(crop, { width: 4000, height: 3000 });
    expect(pixels.width).toBe(pixels.height);
  });

  it('prend le plus grand cadre possible : un côté touche toute l’image', () => {
    for (const image of images) {
      for (const ratio of ratios) {
        for (const start of randomCrops(20, image.height)) {
          const crop = fitCropToAspect(start, ratio, image);
          expect(Math.max(crop.width, crop.height)).toBeCloseTo(1, 9);
        }
      }
    }
  });

  it('reste centré sur le cadre actuel quand l’image le permet', () => {
    // Arrange : petit cadre au centre d'une image paysage.
    const start = { x: 0.4, y: 0.4, width: 0.2, height: 0.2 };

    // Act
    const crop = fitCropToAspect(start, 1, { width: 4000, height: 3000 });

    // Assert : centre inchangé.
    expect(crop.x + crop.width / 2).toBeCloseTo(0.5, 9);
    expect(crop.y + crop.height / 2).toBeCloseTo(0.5, 9);
  });

  it.each([
    ['un rapport nul', 0, { width: 100, height: 100 }],
    ['un rapport négatif', -1, { width: 100, height: 100 }],
    ['un rapport non numérique', Number.NaN, { width: 100, height: 100 }],
    ['une image sans largeur', 1, { width: 0, height: 100 }],
    ['une image sans hauteur', 1, { width: 100, height: 0 }],
  ])('se contente de borner le cadre pour %s', (_label, ratio, image) => {
    const start = { x: 0.9, y: 0.1, width: 0.5, height: 0.2 };
    expect(fitCropToAspect(start, ratio, image)).toEqual(clampCrop(start));
  });
});

describe('dragCrop', () => {
  it.each(['nw', 'ne', 'sw', 'se'] as const)(
    'garde les proportions et le coin opposé à la taille minimale (%s, rapport > 1)',
    (handle) => {
      // Arrange : 4:3 sur une photo portrait 3:4, en fractions ≈ 1,78.
      const ratio = (4 / 3) * (4 / 3);
      const crop = { x: 0.3, y: 0.3, width: 0.4, height: 0.4 / ratio };
      const fixedX = handle === 'nw' || handle === 'sw' ? crop.x + crop.width : crop.x;
      const fixedY = handle === 'nw' || handle === 'ne' ? crop.y + crop.height : crop.y;

      // Act : coin tiré jusque sur le coin opposé (taille nulle demandée).
      const result = dragCrop(
        crop,
        handle,
        handle === 'nw' || handle === 'sw' ? crop.width : -crop.width,
        handle === 'nw' || handle === 'ne' ? crop.height : -crop.height,
        ratio,
      );

      // Assert : au moins la taille minimale, proportions exactes, coin fixe.
      expect(result.width).toBeGreaterThanOrEqual(MIN_CROP_FRACTION - 1e-9);
      expect(result.height).toBeGreaterThanOrEqual(MIN_CROP_FRACTION - 1e-9);
      expect(result.width / result.height).toBeCloseTo(ratio, 9);
      const resultFixedX = handle === 'nw' || handle === 'sw' ? result.x + result.width : result.x;
      const resultFixedY = handle === 'nw' || handle === 'ne' ? result.y + result.height : result.y;
      expect(resultFixedX).toBeCloseTo(fixedX, 9);
      expect(resultFixedY).toBeCloseTo(fixedY, 9);
    },
  );

  const start: CropRect = { x: 0.2, y: 0.3, width: 0.4, height: 0.3 };

  /**
   * Coin opposé à une poignée (celui qui doit rester immobile).
   *
   * @param crop - Recadrage.
   * @param handle - Poignée saisie.
   * @returns Les coordonnées du coin opposé.
   */
  function oppositeCorner(crop: CropRect, handle: Exclude<CropHandle, 'move'>): [number, number] {
    const west = handle === 'nw' || handle === 'sw';
    const north = handle === 'nw' || handle === 'ne';
    return [west ? crop.x + crop.width : crop.x, north ? crop.y + crop.height : crop.y];
  }

  it('déplace le cadre entier sans changer sa taille', () => {
    expectCropClose(dragCrop(start, 'move', 0.1, -0.1, null), {
      x: 0.3,
      y: 0.2,
      width: 0.4,
      height: 0.3,
    });
  });

  it('bloque le déplacement du cadre aux bords de l’image', () => {
    expectCropClose(dragCrop(start, 'move', 5, 5, null), {
      x: 0.6,
      y: 0.7,
      width: 0.4,
      height: 0.3,
    });
    expectCropClose(dragCrop(start, 'move', -5, -5, null), { x: 0, y: 0, width: 0.4, height: 0.3 });
  });

  it.each<Exclude<CropHandle, 'move'>>(['nw', 'ne', 'sw', 'se'])(
    'le coin %s suit le doigt pendant que le coin opposé reste fixe',
    (handle) => {
      const next = seeded(handle.charCodeAt(0) * 31 + handle.charCodeAt(1));
      for (let index = 0; index < 200; index += 1) {
        // Arrange : geste quelconque, y compris au-delà de l'image.
        const dx = (next() - 0.5) * 0.6;
        const dy = (next() - 0.5) * 0.6;

        // Act
        const crop = dragCrop(start, handle, dx, dy, null);

        // Assert
        expectCropInside(crop);
        const [fixedX, fixedY] = oppositeCorner(crop, handle);
        const [expectedX, expectedY] = oppositeCorner(start, handle);
        expect(fixedX).toBeCloseTo(expectedX, DIGITS);
        expect(fixedY).toBeCloseTo(expectedY, DIGITS);
      }
    },
  );

  it('le coin saisi suit exactement le déplacement quand il reste dans l’image', () => {
    expectCropClose(dragCrop(start, 'se', 0.1, 0.05, null), {
      x: 0.2,
      y: 0.3,
      width: 0.5,
      height: 0.35,
    });
    expectCropClose(dragCrop(start, 'nw', -0.1, -0.05, null), {
      x: 0.1,
      y: 0.25,
      width: 0.5,
      height: 0.35,
    });
  });

  it('borne le coin saisi à l’image', () => {
    expectCropClose(dragCrop(start, 'se', 5, 5, null), { x: 0.2, y: 0.3, width: 0.8, height: 0.7 });
    expectCropClose(dragCrop(start, 'nw', -5, -5, null), { x: 0, y: 0, width: 0.6, height: 0.6 });
  });

  it('ne descend jamais sous la taille minimale', () => {
    // Le coin bas-droit ramené exactement sur le coin opposé.
    const crop = dragCrop(start, 'se', -0.4, -0.3, null);
    expect(crop.width).toBeCloseTo(MIN_CROP_FRACTION, DIGITS);
    expect(crop.height).toBeCloseTo(MIN_CROP_FRACTION, DIGITS);
    expect(crop.x).toBeCloseTo(start.x, DIGITS);
    expect(crop.y).toBeCloseTo(start.y, DIGITS);
  });

  it.each([1, 0.75, 4 / 3, 2.5])(
    'respecte des proportions imposées (%f en fractions) quel que soit le coin et le geste',
    (ratio) => {
      const square: CropRect = { x: 0.25, y: 0.25, width: 0.4, height: 0.4 / ratio };
      const next = seeded(Math.round(ratio * 1000));
      for (const handle of ['nw', 'ne', 'sw', 'se'] as const) {
        for (let index = 0; index < 100; index += 1) {
          // Arrange : gestes d'ampleur raisonnable (le cadre reste
          // nettement au-dessus de la taille minimale).
          const dx = (next() - 0.5) * 0.3;
          const dy = (next() - 0.5) * 0.3;

          // Act
          const crop = dragCrop(square, handle, dx, dy, ratio);

          // Assert
          expectCropInside(crop);
          expect(crop.width / crop.height).toBeCloseTo(ratio, 9);
          const [fixedX, fixedY] = oppositeCorner(crop, handle);
          const [expectedX, expectedY] = oppositeCorner(square, handle);
          expect(fixedX).toBeCloseTo(expectedX, DIGITS);
          expect(fixedY).toBeCloseTo(expectedY, DIGITS);
        }
      }
    },
  );

  it('avec des proportions imposées, borne le cadre à l’image sans les perdre', () => {
    // Coin bas-droit tiré très loin : le côté le plus contraint commande.
    const crop = dragCrop({ x: 0.5, y: 0.2, width: 0.2, height: 0.2 }, 'se', 5, 5, 1);
    expectCropClose(crop, { x: 0.5, y: 0.2, width: 0.5, height: 0.5 });
  });

  it('ignore des proportions nulles ou négatives (cadre libre)', () => {
    const free = dragCrop(start, 'se', 0.1, 0.05, null);
    expect(dragCrop(start, 'se', 0.1, 0.05, 0)).toEqual(free);
    expect(dragCrop(start, 'se', 0.1, 0.05, -1)).toEqual(free);
  });
});

describe('photoEditsSchema', () => {
  const valid: PhotoEdits = {
    turns: 1,
    crop: { x: 0.1, y: 0.2, width: 0.5, height: 0.8 },
    filter: 'vivid',
  };

  it('accepte des retouches valides, dont l’absence de retouche et le cadre au bord', () => {
    expect(photoEditsSchema.parse(valid)).toEqual(valid);
    expect(photoEditsSchema.parse(NO_EDITS)).toEqual(NO_EDITS);
    expect(
      photoEditsSchema.safeParse({
        ...NO_EDITS,
        crop: { x: 0.95, y: 0.95, width: MIN_CROP_FRACTION, height: MIN_CROP_FRACTION },
      }).success,
    ).toBe(true);
  });

  it.each<[string, unknown]>([
    ['un champ en trop à la racine', { ...valid, quality: 1 }],
    ['un champ en trop dans le recadrage', { ...valid, crop: { ...valid.crop, z: 0 } }],
    ['un nombre de quarts hors bornes', { ...valid, turns: 4 }],
    ['un nombre de quarts négatif', { ...valid, turns: -1 }],
    ['un nombre de quarts non entier', { ...valid, turns: 1.5 }],
    ['un filtre inconnu', { ...valid, filter: 'sepia' }],
    ['une position négative', { ...valid, crop: { ...valid.crop, x: -0.01 } }],
    ['une position au-delà de 1', { ...valid, crop: { ...valid.crop, y: 1.01, height: 0.05 } }],
    ['une largeur sous le minimum', { ...valid, crop: { ...valid.crop, width: 0.04 } }],
    ['une hauteur au-delà de 1', { ...valid, crop: { x: 0, y: 0, width: 1, height: 1.01 } }],
    [
      'un débordement horizontal (x + largeur > 1)',
      { ...valid, crop: { x: 0.6, y: 0, width: 0.5, height: 1 } },
    ],
    [
      'un débordement vertical (y + hauteur > 1)',
      { ...valid, crop: { x: 0, y: 0.6, width: 1, height: 0.5 } },
    ],
    ['une valeur non numérique', { ...valid, crop: { ...valid.crop, x: Number.NaN } }],
    ['une valeur infinie', { ...valid, crop: { ...valid.crop, width: Number.POSITIVE_INFINITY } }],
    ['une valeur texte', { ...valid, crop: { ...valid.crop, x: '0.1' } }],
    ['un recadrage absent', { turns: 0, filter: 'none' }],
    ['autre chose qu’un objet', 'NO_EDITS'],
  ])('refuse %s', (_label, input) => {
    expect(photoEditsSchema.safeParse(input).success).toBe(false);
  });
});

describe('filterMatrix et applyColorMatrix', () => {
  /**
   * Pixels RGBA de test couvrant les extrêmes et des teintes franches.
   *
   * @returns Les pixels (copie neuve à chaque appel).
   */
  function samplePixels(): Uint8ClampedArray {
    return Uint8ClampedArray.from([
      0,
      0,
      0,
      255, // noir opaque
      255,
      255,
      255,
      0, // blanc transparent
      255,
      0,
      0,
      128, // rouge semi-transparent
      0,
      255,
      0,
      1, // vert presque transparent
      0,
      0,
      255,
      254, // bleu
      128,
      128,
      128,
      77, // gris moyen
      12,
      200,
      99,
      200, // couleur quelconque
    ]);
  }

  it('l’original n’a pas de matrice (aucun calcul sur les pixels)', () => {
    expect(filterMatrix('none')).toBeNull();
  });

  it.each(PHOTO_FILTERS.filter((filter) => filter !== 'none'))(
    'le filtre %s a une matrice finie de 12 coefficients',
    (filter) => {
      const matrix = filterMatrix(filter);
      expect(matrix).not.toBeNull();
      expect(matrix).toHaveLength(12);
      for (const value of matrix ?? []) {
        expect(Number.isFinite(value)).toBe(true);
      }
    },
  );

  it.each(PHOTO_FILTERS.filter((filter) => filter !== 'none'))(
    'le filtre %s garde l’alpha intact et des valeurs entières dans 0..255',
    (filter) => {
      // Arrange
      const pixels = samplePixels();
      const before = samplePixels();
      const matrix = filterMatrix(filter);
      if (matrix === null) {
        throw new Error('matrice attendue');
      }

      // Act
      applyColorMatrix(pixels, matrix);

      // Assert
      for (let index = 0; index < pixels.length; index += 4) {
        expect(pixels[index + 3]).toBe(before[index + 3]);
      }
      for (const value of pixels) {
        expect(Number.isInteger(value)).toBe(true);
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThanOrEqual(255);
      }
      // Un filtre change effectivement l'image.
      expect(Array.from(pixels)).not.toEqual(Array.from(before));
    },
  );

  it('le noir et blanc donne R = G = B pour chaque pixel', () => {
    const pixels = samplePixels();
    const matrix = filterMatrix('mono');
    if (matrix === null) {
      throw new Error('matrice attendue');
    }
    applyColorMatrix(pixels, matrix);
    for (let index = 0; index < pixels.length; index += 4) {
      expect(pixels[index + 1]).toBe(pixels[index]);
      expect(pixels[index + 2]).toBe(pixels[index]);
    }
  });

  it('le noir et blanc rend le vert plus clair que le bleu (poids de luminance)', () => {
    const pixels = Uint8ClampedArray.from([0, 255, 0, 255, 0, 0, 255, 255]);
    const matrix = filterMatrix('mono');
    if (matrix === null) {
      throw new Error('matrice attendue');
    }
    applyColorMatrix(pixels, matrix);
    expect(pixels[0]).toBeGreaterThan(pixels[4] ?? 0);
  });

  it('borne à 0 et à 255 les valeurs qui débordent', () => {
    // Arrange : matrice qui triple le rouge et retire 300 au bleu.
    const pixels = Uint8ClampedArray.from([200, 10, 10, 42]);

    // Act
    applyColorMatrix(pixels, [3, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, -300]);

    // Assert
    expect(Array.from(pixels)).toEqual([255, 10, 0, 42]);
  });

  it('la matrice identité laisse les pixels inchangés', () => {
    const pixels = samplePixels();
    applyColorMatrix(pixels, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]);
    expect(Array.from(pixels)).toEqual(Array.from(samplePixels()));
  });

  it('ignore un reste de moins de 4 octets et accepte un tableau vide', () => {
    const pixels = Uint8ClampedArray.from([10, 20, 30, 40, 50, 60]);
    applyColorMatrix(pixels, [0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255]);
    expect(Array.from(pixels)).toEqual([255, 255, 255, 40, 50, 60]);
    expect(() => {
      applyColorMatrix(new Uint8ClampedArray(0), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]);
    }).not.toThrow();
  });

  it('les filtres sont doux : le gris moyen reste proche du gris moyen', () => {
    for (const filter of PHOTO_FILTERS.filter((entry) => entry !== 'none')) {
      const pixels = Uint8ClampedArray.from([128, 128, 128, 255]);
      const matrix = filterMatrix(filter);
      if (matrix === null) {
        throw new Error('matrice attendue');
      }
      applyColorMatrix(pixels, matrix);
      for (const value of pixels.subarray(0, 3)) {
        expect(Math.abs(value - 128)).toBeLessThanOrEqual(20);
      }
    }
  });
});
