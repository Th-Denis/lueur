/**
 * Tests unitaires des calculs de l'appareil photo de Lueur (ADR 0035) :
 * cadrage `captureRect`, options qui bouclent `nextOption`, zoom `clampZoom`.
 *
 * Pourquoi ces tests comptent : la photo gardée doit être exactement ce que
 * le cadre montrait (proportion, orientation de l'écran, centrage), et le
 * rectangle sert à `drawImage` ; un rectangle hors de l'image, vide ou non
 * entier donnerait une photo tronquée, noire ou une exception au déclencheur.
 *
 * Les propriétés (dans l'image, centré, au moins 1 × 1, plus grand possible,
 * rapport respecté à l'arrondi près) sont vérifiées sur une grille de tailles
 * réalistes et extrêmes, pour chaque proportion et chaque orientation.
 */
import { describe, expect, it } from 'vitest';

import {
  CAMERA_ASPECTS,
  captureRect,
  clampZoom,
  nextOption,
  TIMER_OPTIONS,
  type CameraAspectId,
  type FrameOrientation,
  type FrameRect,
} from './camera-math';

/** Orientations de l'écran. */
const ORIENTATIONS: readonly FrameOrientation[] = ['portrait', 'landscape'];

/**
 * Tailles d'images de caméra : paysage, portrait, carrée, très allongées,
 * impaires, minuscules et énormes.
 */
const SIZES: readonly (readonly [number, number])[] = [
  [4032, 3024],
  [3024, 4032],
  [1920, 1080],
  [1080, 1920],
  [640, 480],
  [480, 640],
  [1000, 1000],
  [1001, 999],
  [999, 1001],
  [3840, 17],
  [17, 3840],
  [7, 5],
  [5, 7],
  [16, 9],
  [9, 16],
  [3, 3],
  [2, 1],
  [1, 2],
  [1, 1],
  [1, 4000],
  [4000, 1],
  [16_384, 16_384],
];

/**
 * Rapport largeur / hauteur attendu pour une proportion et une orientation.
 *
 * @param aspect - Proportion.
 * @param orientation - Orientation de l'écran.
 * @returns Le rapport largeur / hauteur du cadre.
 */
function expectedRatio(aspect: CameraAspectId, orientation: FrameOrientation): number {
  const entry = CAMERA_ASPECTS.find((candidate) => candidate.id === aspect);
  if (entry === undefined) {
    throw new Error(`proportion inconnue : ${aspect}`);
  }
  return orientation === 'landscape' ? entry.long / entry.short : entry.short / entry.long;
}

/**
 * Rectangle non nul (échoue sinon).
 *
 * @param rect - Résultat de `captureRect`.
 * @returns Le rectangle.
 */
function present(rect: FrameRect | null): FrameRect {
  if (rect === null) {
    throw new Error('rectangle attendu, null obtenu');
  }
  return rect;
}

describe('constantes', () => {
  it('propose 4:3, Carré et 16:9, dans cet ordre, en « grand côté : petit côté »', () => {
    expect(CAMERA_ASPECTS.map((entry) => [entry.id, entry.label])).toEqual([
      ['4:3', '4:3'],
      ['1:1', 'Carré'],
      ['16:9', '16:9'],
    ]);
    for (const entry of CAMERA_ASPECTS) {
      expect(entry.long).toBeGreaterThanOrEqual(entry.short);
    }
  });

  it('propose un minuteur désactivé, de 3 s ou de 10 s', () => {
    expect(TIMER_OPTIONS).toEqual([0, 3, 10]);
  });
});

describe('captureRect : image sans taille utilisable', () => {
  const invalid: readonly (readonly [number, number])[] = [
    [0, 0],
    [0, 480],
    [640, 0],
    [-640, 480],
    [640, -480],
    [-1, -1],
    [0.5, 480],
    [640, 0.99],
    [Number.NaN, 480],
    [640, Number.NaN],
    [Number.POSITIVE_INFINITY, 480],
    [640, Number.POSITIVE_INFINITY],
    [Number.NEGATIVE_INFINITY, 480],
    [640, Number.NEGATIVE_INFINITY],
  ];

  it.each(invalid)('renvoie null pour une image de %s × %s', (width, height) => {
    for (const aspect of CAMERA_ASPECTS) {
      for (const orientation of ORIENTATIONS) {
        expect(captureRect(width, height, aspect.id, orientation)).toBeNull();
      }
    }
  });
});

describe('captureRect : exemples connus', () => {
  it.each([
    // Image paysage 4032 × 3024 (capteur 4:3).
    [4032, 3024, '1:1', 'portrait', { x: 504, y: 0, width: 3024, height: 3024 }],
    [4032, 3024, '1:1', 'landscape', { x: 504, y: 0, width: 3024, height: 3024 }],
    [4032, 3024, '4:3', 'landscape', { x: 0, y: 0, width: 4032, height: 3024 }],
    [4032, 3024, '4:3', 'portrait', { x: 882, y: 0, width: 2268, height: 3024 }],
    [4032, 3024, '16:9', 'landscape', { x: 0, y: 378, width: 4032, height: 2268 }],
    [4032, 3024, '16:9', 'portrait', { x: 1165, y: 0, width: 1701, height: 3024 }],
    // Image portrait 3024 × 4032.
    [3024, 4032, '4:3', 'portrait', { x: 0, y: 0, width: 3024, height: 4032 }],
    [3024, 4032, '4:3', 'landscape', { x: 0, y: 882, width: 3024, height: 2268 }],
    [3024, 4032, '1:1', 'portrait', { x: 0, y: 504, width: 3024, height: 3024 }],
    // 4032 × 9 / 16 = 2268 : toute la hauteur, rognée en largeur.
    [3024, 4032, '16:9', 'portrait', { x: 378, y: 0, width: 2268, height: 4032 }],
    [3024, 4032, '16:9', 'landscape', { x: 0, y: 1165, width: 3024, height: 1701 }],
    // Caméra simulée de Chromium (640 × 480).
    [640, 480, '1:1', 'landscape', { x: 80, y: 0, width: 480, height: 480 }],
    [640, 480, '4:3', 'portrait', { x: 140, y: 0, width: 360, height: 480 }],
    [640, 480, '16:9', 'landscape', { x: 0, y: 60, width: 640, height: 360 }],
  ] as const)('%s × %s en %s, écran %s → %o', (width, height, aspect, orientation, expected) => {
    expect(captureRect(width, height, aspect, orientation)).toEqual(expected);
  });

  it('rend la photo en hauteur écran debout et en largeur écran couché, même depuis une image paysage', () => {
    // Arrange : image de caméra en paysage, proportion non carrée.
    const width = 1920;
    const height = 1080;

    // Act
    const standing = present(captureRect(width, height, '4:3', 'portrait'));
    const lying = present(captureRect(width, height, '4:3', 'landscape'));

    // Assert : l'orientation suit l'écran, pas l'image.
    expect(standing.height).toBeGreaterThan(standing.width);
    expect(lying.width).toBeGreaterThan(lying.height);
  });

  it('se rabat sur 4:3 pour une proportion inconnue plutôt que d’échouer', () => {
    expect(captureRect(640, 480, 'inconnue' as CameraAspectId, 'landscape')).toEqual(
      captureRect(640, 480, '4:3', 'landscape'),
    );
  });
});

describe('captureRect : propriétés pour chaque proportion × orientation × taille', () => {
  const cases = CAMERA_ASPECTS.flatMap((aspect) =>
    ORIENTATIONS.flatMap((orientation) =>
      SIZES.map(([width, height]) => [aspect.id, orientation, width, height] as const),
    ),
  );

  it.each(cases)(
    '%s, écran %s, image %s × %s : entier, dans l’image, centré, au moins 1 × 1, maximal',
    (aspect, orientation, width, height) => {
      // Act
      const rect = present(captureRect(width, height, aspect, orientation));

      // Assert : coordonnées entières (drawImage au pixel près).
      for (const value of [rect.x, rect.y, rect.width, rect.height]) {
        expect(Number.isInteger(value)).toBe(true);
      }
      // Au moins 1 × 1.
      expect(rect.width).toBeGreaterThanOrEqual(1);
      expect(rect.height).toBeGreaterThanOrEqual(1);
      // Toujours dans l'image.
      expect(rect.x).toBeGreaterThanOrEqual(0);
      expect(rect.y).toBeGreaterThanOrEqual(0);
      expect(rect.x + rect.width).toBeLessThanOrEqual(width);
      expect(rect.y + rect.height).toBeLessThanOrEqual(height);
      // Centré : marges gauche/droite et haut/bas égales à un pixel près.
      const right = width - rect.x - rect.width;
      const bottom = height - rect.y - rect.height;
      expect(Math.abs(rect.x - right)).toBeLessThanOrEqual(1);
      expect(Math.abs(rect.y - bottom)).toBeLessThanOrEqual(1);
      // Plus grand possible : il touche deux bords opposés de l'image.
      expect(rect.width === width || rect.height === height).toBe(true);
    },
  );

  const sizable = cases.filter(([, , width, height]) => width >= 16 && height >= 16);

  it.each(sizable)(
    '%s, écran %s, image %s × %s : rapport respecté à l’arrondi d’un pixel près',
    (aspect, orientation, width, height) => {
      // Arrange
      const ratio = expectedRatio(aspect, orientation);

      // Act
      const rect = present(captureRect(width, height, aspect, orientation));

      // Assert : le côté calculé est l'arrondi de l'autre côté × rapport,
      // à un pixel près (arrondi, puis éventuel rognage au bord de l'image).
      const widthError = Math.abs(rect.width - rect.height * ratio);
      const heightError = Math.abs(rect.height - rect.width / ratio);
      expect(Math.min(widthError, heightError)).toBeLessThanOrEqual(1);
      // Orientation : en largeur écran couché, en hauteur écran debout
      // (sauf le carré).
      if (ratio > 1) {
        expect(rect.width).toBeGreaterThan(rect.height);
      } else if (ratio < 1) {
        expect(rect.height).toBeGreaterThan(rect.width);
      } else {
        expect(rect.width).toBe(rect.height);
      }
    },
  );

  it('donne un carré exact (côté = plus petit côté de l’image) pour « Carré »', () => {
    for (const [width, height] of SIZES) {
      for (const orientation of ORIENTATIONS) {
        const rect = present(captureRect(width, height, '1:1', orientation));
        const side = Math.min(width, height);
        expect([rect.width, rect.height]).toEqual([side, side]);
      }
    }
  });
});

describe('nextOption', () => {
  it('passe à l’option suivante et boucle après la dernière (minuteur 0 → 3 → 10 → 0)', () => {
    expect(nextOption(TIMER_OPTIONS, 0)).toBe(3);
    expect(nextOption(TIMER_OPTIONS, 3)).toBe(10);
    expect(nextOption(TIMER_OPTIONS, 10)).toBe(0);
  });

  it('revient à l’option de départ après un tour complet', () => {
    // Autant d'appuis que d'options.
    const current = TIMER_OPTIONS.reduce<(typeof TIMER_OPTIONS)[number]>(
      (option) => nextOption(TIMER_OPTIONS, option),
      0,
    );
    expect(current).toBe(0);
  });

  it('renvoie la première option si l’option actuelle est inconnue', () => {
    expect(nextOption(['a', 'b', 'c'], 'z')).toBe('a');
    expect(nextOption([0, 3, 10], 7)).toBe(0);
  });

  it('reste sur l’unique option d’une liste à un élément', () => {
    expect(nextOption(['seul'], 'seul')).toBe('seul');
  });
});

describe('clampZoom', () => {
  it('garde un zoom compris entre les bornes', () => {
    expect(clampZoom(2.5, 1, 10)).toBe(2.5);
    expect(clampZoom(1, 1, 10)).toBe(1);
    expect(clampZoom(10, 1, 10)).toBe(10);
  });

  it('ramène un zoom trop faible au minimum et trop fort au maximum', () => {
    expect(clampZoom(0.5, 1, 10)).toBe(1);
    expect(clampZoom(-3, 1, 10)).toBe(1);
    expect(clampZoom(42, 1, 10)).toBe(10);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    'renvoie le minimum pour une valeur non finie (%s)',
    (value) => {
      expect(clampZoom(value, 1, 10)).toBe(1);
    },
  );
});
