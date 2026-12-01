/**
 * Tests des calculs du zoom de la photo en plein écran (visionneuse du jour).
 *
 * Règles protégées :
 * - échelle toujours bornée entre `MIN_SCALE` et `MAX_SCALE`, y compris pour
 *   une valeur non finie (NaN, ±Infinity) : jamais de transformation absurde ;
 * - à l'échelle 1, la photo est entière et centrée (état `IDENTITY` exact) ;
 * - le déplacement est borné : le bord de la photo agrandie ne rentre jamais
 *   dans la zone ; un axe plus petit que la zone reste centré ;
 * - zoom (molette, boutons) et pincement : le point de la photo sous les
 *   doigts (ou la souris) reste immobile tant qu'aucune borne n'intervient ;
 * - double-toucher : agrandit à `DOUBLE_TAP_SCALE`, puis revient à la photo
 *   entière ;
 * - image non chargée (dimensions nulles) : aucun déplacement possible, aucune
 *   division par zéro ;
 * - rendu CSS de l'état.
 *
 * Repère : les points focaux sont exprimés par rapport au CENTRE de la zone
 * (voir l'en-tête de zoom-math.ts).
 */
import { describe, expect, it } from 'vitest';

import {
  clampPan,
  clampScale,
  containedSize,
  DOUBLE_TAP_SCALE,
  IDENTITY,
  MAX_SCALE,
  MIN_SCALE,
  panBy,
  pinchTo,
  toggleZoom,
  toTransform,
  zoomAt,
  type FocalPoint,
  type ZoomGeometry,
  type ZoomState,
} from './zoom-math';

/**
 * Photo paysage (400 × 300) dans une zone portrait (400 × 800) : à l'échelle
 * 2, elle déborde en largeur (débord 200 de chaque côté) mais pas en hauteur
 * (600 < 800) ; à l'échelle 4, elle déborde sur les deux axes (600 et 200).
 */
const PORTRAIT_PHONE: ZoomGeometry = {
  viewport: { width: 400, height: 800 },
  content: { width: 400, height: 300 },
};

/**
 * Photo qui remplit exactement une zone carrée : dès qu'elle est agrandie,
 * elle déborde sur les deux axes (débord = 500 × (échelle − 1)).
 */
const SQUARE: ZoomGeometry = {
  viewport: { width: 1000, height: 1000 },
  content: { width: 1000, height: 1000 },
};

/** Image pas encore chargée : `containedSize` renvoie des dimensions nulles. */
const NOT_LOADED: ZoomGeometry = {
  viewport: { width: 400, height: 800 },
  content: { width: 0, height: 0 },
};

/**
 * Point de la photo (dans son propre repère, à l'échelle 1, centre = 0) qui
 * se trouve sous un point de l'écran.
 *
 * @param state - État du zoom.
 * @param focal - Point de l'écran, par rapport au centre de la zone.
 * @returns Le point de la photo sous ce point de l'écran.
 */
function photoPointUnder(state: ZoomState, focal: FocalPoint): FocalPoint {
  return { x: (focal.x - state.x) / state.scale, y: (focal.y - state.y) / state.scale };
}

/**
 * Débord maximal autorisé sur chaque axe, pour une échelle donnée.
 *
 * @param scale - Échelle.
 * @param geometry - Dimensions.
 * @returns Le débord horizontal et vertical (≥ 0).
 */
function maxPan(scale: number, geometry: ZoomGeometry): { x: number; y: number } {
  return {
    x: Math.max(0, (geometry.content.width * scale - geometry.viewport.width) / 2),
    y: Math.max(0, (geometry.content.height * scale - geometry.viewport.height) / 2),
  };
}

describe('constantes', () => {
  it('bornes cohérentes : 1 ≤ double-toucher ≤ maximum', () => {
    // Assert
    expect(MIN_SCALE).toBe(1);
    expect(MAX_SCALE).toBe(4);
    expect(DOUBLE_TAP_SCALE).toBeGreaterThan(MIN_SCALE);
    expect(DOUBLE_TAP_SCALE).toBeLessThanOrEqual(MAX_SCALE);
    expect(IDENTITY).toEqual({ scale: 1, x: 0, y: 0 });
  });
});

describe('clampScale', () => {
  it('laisse passer une échelle comprise entre les bornes', () => {
    expect(clampScale(2)).toBe(2);
    expect(clampScale(MIN_SCALE)).toBe(MIN_SCALE);
    expect(clampScale(MAX_SCALE)).toBe(MAX_SCALE);
  });

  it('ramène une échelle trop petite, nulle ou négative à la photo entière', () => {
    expect(clampScale(0.5)).toBe(MIN_SCALE);
    expect(clampScale(0)).toBe(MIN_SCALE);
    expect(clampScale(-3)).toBe(MIN_SCALE);
  });

  it('plafonne une échelle trop grande au maximum', () => {
    expect(clampScale(4.0001)).toBe(MAX_SCALE);
    expect(clampScale(1e9)).toBe(MAX_SCALE);
  });

  it('ramène toute valeur non finie (NaN, ±Infinity) à la photo entière', () => {
    expect(clampScale(Number.NaN)).toBe(MIN_SCALE);
    expect(clampScale(Number.POSITIVE_INFINITY)).toBe(MIN_SCALE);
    expect(clampScale(Number.NEGATIVE_INFINITY)).toBe(MIN_SCALE);
  });
});

describe('clampPan', () => {
  it('renvoie exactement IDENTITY à l’échelle 1, quel que soit le décalage demandé', () => {
    // Act
    const state = clampPan({ scale: 1, x: 150, y: -90 }, PORTRAIT_PHONE);

    // Assert : photo entière et centrée, sans reste de décalage.
    expect(state).toEqual(IDENTITY);
  });

  it('renvoie IDENTITY pour une échelle inférieure à 1 ou non finie', () => {
    expect(clampPan({ scale: 0.3, x: 10, y: 10 }, SQUARE)).toEqual(IDENTITY);
    expect(clampPan({ scale: Number.NaN, x: 10, y: 10 }, SQUARE)).toEqual(IDENTITY);
    expect(clampPan({ scale: Number.POSITIVE_INFINITY, x: 10, y: 10 }, SQUARE)).toEqual(IDENTITY);
  });

  it('plafonne l’échelle au maximum en bornant le décalage à ce maximum', () => {
    // Act
    const state = clampPan({ scale: 10, x: 1e6, y: -1e6 }, SQUARE);

    // Assert : débord à l'échelle 4 = 500 × 3 = 1500.
    expect(state).toEqual({ scale: MAX_SCALE, x: 1500, y: -1500 });
  });

  it('laisse passer un décalage qui garde la zone couverte', () => {
    expect(clampPan({ scale: 2, x: 120, y: -300 }, SQUARE)).toEqual({ scale: 2, x: 120, y: -300 });
  });

  it('borne le décalage au bord exact de la photo, des deux côtés', () => {
    // Arrange : à l'échelle 2, débord de 500 de chaque côté.
    // Act + Assert
    expect(clampPan({ scale: 2, x: 501, y: 0 }, SQUARE)).toEqual({ scale: 2, x: 500, y: 0 });
    expect(clampPan({ scale: 2, x: -501, y: 0 }, SQUARE)).toEqual({ scale: 2, x: -500, y: 0 });
    expect(clampPan({ scale: 2, x: 0, y: 9999 }, SQUARE)).toEqual({ scale: 2, x: 0, y: 500 });
    expect(clampPan({ scale: 2, x: 0, y: -9999 }, SQUARE)).toEqual({ scale: 2, x: 0, y: -500 });
  });

  it('garde centré l’axe où la photo agrandie reste plus petite que la zone', () => {
    // Arrange : à l'échelle 2, la photo paysage fait 800 × 600 dans 400 × 800.
    // Act
    const state = clampPan({ scale: 2, x: 50, y: 250 }, PORTRAIT_PHONE);

    // Assert : déplacement horizontal libre (débord 200), vertical figé à 0.
    expect(state).toEqual({ scale: 2, x: 50, y: 0 });
  });

  it('ouvre le second axe dès que la photo y dépasse la zone', () => {
    // Arrange : à l'échelle 4, la photo fait 1600 × 1200 : débords 600 et 200.
    // Act
    const state = clampPan({ scale: 4, x: -9999, y: 9999 }, PORTRAIT_PHONE);

    // Assert
    expect(state).toEqual({ scale: 4, x: -600, y: 200 });
  });

  it('image non chargée : échelle conservée, aucun décalage possible', () => {
    // Act
    const state = clampPan({ scale: 3, x: 80, y: -80 }, NOT_LOADED);

    // Assert : les débords sont nuls (jamais négatifs) → photo centrée.
    expect(state.scale).toBe(3);
    expect(Math.abs(state.x)).toBe(0);
    expect(Math.abs(state.y)).toBe(0);
  });
});

describe('zoomAt', () => {
  it('garde immobile le point de la photo sous la souris tant qu’aucune borne n’intervient', () => {
    // Arrange : déjà agrandie à 2, légèrement décalée, souris hors du centre.
    const start: ZoomState = { scale: 2, x: 100, y: -50 };
    const focal: FocalPoint = { x: 220, y: -130 };
    const before = photoPointUnder(start, focal);

    // Act
    const after = zoomAt(start, 1.5, focal, SQUARE);

    // Assert : échelle × 1.5, et le même point de la photo sous la souris.
    expect(after.scale).toBeCloseTo(3, 10);
    const under = photoPointUnder(after, focal);
    expect(under.x).toBeCloseTo(before.x, 10);
    expect(under.y).toBeCloseTo(before.y, 10);
  });

  it('agrandit autour du centre sans décaler la photo (boutons, clavier)', () => {
    // Act
    const state = zoomAt(IDENTITY, 1.5, { x: 0, y: 0 }, SQUARE);

    // Assert
    expect(state.scale).toBeCloseTo(1.5, 10);
    expect(Math.abs(state.x)).toBe(0);
    expect(Math.abs(state.y)).toBe(0);
  });

  it('ne dépasse jamais le maximum, même par pas successifs', () => {
    // Arrange
    let state: ZoomState = IDENTITY;

    // Act : dix pas « Agrandir ».
    for (let step = 0; step < 10; step += 1) {
      state = zoomAt(state, 1.5, { x: 0, y: 0 }, SQUARE);
    }

    // Assert
    expect(state.scale).toBe(MAX_SCALE);
  });

  it('revient exactement à IDENTITY en réduisant sous l’échelle 1', () => {
    // Arrange : agrandie et décalée.
    const start: ZoomState = { scale: 1.2, x: 60, y: -40 };

    // Act
    const state = zoomAt(start, 0.5, { x: 300, y: 300 }, SQUARE);

    // Assert : plus aucun décalage résiduel.
    expect(state).toEqual(IDENTITY);
  });

  it('borne le décalage quand le point focal est au bord de la zone', () => {
    // Arrange : molette tout au bord droit, à la limite de la zone.
    // Act
    const state = zoomAt(IDENTITY, 4, { x: 500, y: 500 }, SQUARE);

    // Assert : le point focal impose x = y = −1500, exactement la borne.
    expect(state.scale).toBe(MAX_SCALE);
    const bound = maxPan(MAX_SCALE, SQUARE);
    expect(Math.abs(state.x)).toBeLessThanOrEqual(bound.x);
    expect(Math.abs(state.y)).toBeLessThanOrEqual(bound.y);
  });

  it('garde centré l’axe trop petit pendant le zoom à la souris', () => {
    // Act : molette au bas de la photo paysage, dans la zone portrait.
    const state = zoomAt(IDENTITY, 2, { x: 100, y: 140 }, PORTRAIT_PHONE);

    // Assert : à 2, la photo (600 de haut) reste plus petite que la zone (800).
    expect(state.scale).toBe(2);
    expect(state.x).toBe(-100);
    expect(Math.abs(state.y)).toBe(0);
  });

  it('ignore un facteur non fini ou nul : photo entière, jamais NaN', () => {
    // Arrange
    const start: ZoomState = { scale: 2, x: 100, y: 100 };

    // Act + Assert
    for (const factor of [Number.NaN, Number.POSITIVE_INFINITY, 0, -2]) {
      expect(zoomAt(start, factor, { x: 10, y: 10 }, SQUARE)).toEqual(IDENTITY);
    }
  });

  it('image non chargée : la molette change l’échelle sans décaler la photo', () => {
    // Act
    const state = zoomAt(IDENTITY, 2, { x: 150, y: -150 }, NOT_LOADED);

    // Assert : rien de NaN, rien de décalé.
    expect(state.scale).toBe(2);
    expect(Math.abs(state.x)).toBe(0);
    expect(Math.abs(state.y)).toBe(0);
  });

  it('laisse toujours la zone couverte, quel que soit le geste (balayage de valeurs)', () => {
    // Arrange : combinaisons d'états, de facteurs et de points focaux.
    const starts: ZoomState[] = [
      IDENTITY,
      { scale: 2, x: 200, y: 0 },
      { scale: 3.5, x: -500, y: 100 },
    ];
    const factors = [0.5, 0.9, 1.1, 1.5, 3, 10];
    const focals: FocalPoint[] = [
      { x: 0, y: 0 },
      { x: 200, y: 400 },
      { x: -200, y: -400 },
      { x: 5000, y: -5000 },
    ];

    for (const geometry of [SQUARE, PORTRAIT_PHONE]) {
      for (const start of starts) {
        for (const factor of factors) {
          for (const focal of focals) {
            // Act
            const state = zoomAt(start, factor, focal, geometry);

            // Assert : échelle dans les bornes, décalage dans le débord.
            expect(state.scale).toBeGreaterThanOrEqual(MIN_SCALE);
            expect(state.scale).toBeLessThanOrEqual(MAX_SCALE);
            const bound = maxPan(state.scale, geometry);
            expect(Math.abs(state.x)).toBeLessThanOrEqual(bound.x + 1e-9);
            expect(Math.abs(state.y)).toBeLessThanOrEqual(bound.y + 1e-9);
          }
        }
      }
    }
  });
});

describe('toggleZoom (double-toucher, double-clic)', () => {
  it('agrandit la photo entière à DOUBLE_TAP_SCALE vers le point touché', () => {
    // Arrange
    const focal: FocalPoint = { x: 120, y: -80 };
    const before = photoPointUnder(IDENTITY, focal);

    // Act
    const state = toggleZoom(IDENTITY, focal, SQUARE);

    // Assert : le point touché reste sous le doigt.
    expect(state.scale).toBe(DOUBLE_TAP_SCALE);
    const under = photoPointUnder(state, focal);
    expect(under.x).toBeCloseTo(before.x, 10);
    expect(under.y).toBeCloseTo(before.y, 10);
  });

  it('revient à la photo entière si elle était agrandie, quelle que soit l’échelle', () => {
    expect(toggleZoom({ scale: 1.01, x: 3, y: 4 }, { x: 0, y: 0 }, SQUARE)).toEqual(IDENTITY);
    expect(toggleZoom({ scale: MAX_SCALE, x: -900, y: 900 }, { x: 0, y: 0 }, SQUARE)).toEqual(
      IDENTITY,
    );
  });

  it('aller-retour : deux doubles-touchers ramènent exactement à l’état de départ', () => {
    // Act
    const zoomed = toggleZoom(IDENTITY, { x: -150, y: 220 }, SQUARE);
    const back = toggleZoom(zoomed, { x: 40, y: 40 }, SQUARE);

    // Assert
    expect(zoomed.scale).toBe(DOUBLE_TAP_SCALE);
    expect(back).toEqual(IDENTITY);
  });

  it('au centre de la zone : agrandit sans décaler', () => {
    // Act
    const state = toggleZoom(IDENTITY, { x: 0, y: 0 }, PORTRAIT_PHONE);

    // Assert
    expect(state.scale).toBe(DOUBLE_TAP_SCALE);
    expect(Math.abs(state.x)).toBe(0);
    expect(Math.abs(state.y)).toBe(0);
  });

  it('touché dans un coin : décalage borné pour que la zone reste couverte', () => {
    // Act : coin bas droit de la zone portrait.
    const state = toggleZoom(IDENTITY, { x: 200, y: 400 }, PORTRAIT_PHONE);

    // Assert : à 2,5, la photo fait 1000 × 750 : débord horizontal 300,
    // vertical nul (750 < 800) → y centré.
    expect(state.scale).toBe(DOUBLE_TAP_SCALE);
    expect(state.x).toBe(-300);
    expect(Math.abs(state.y)).toBe(0);
  });
});

describe('pinchTo', () => {
  it('suit l’écartement des doigts : distance doublée → échelle doublée', () => {
    // Act
    const state = pinchTo(
      { state: IDENTITY, distance: 100, midpoint: { x: 0, y: 0 } },
      200,
      { x: 0, y: 0 },
      SQUARE,
    );

    // Assert
    expect(state).toEqual({ scale: 2, x: 0, y: 0 });
  });

  it('garde sous le milieu des doigts le point de la photo qui y était au départ', () => {
    // Arrange
    const start: ZoomState = { scale: 1.5, x: 40, y: -20 };
    const midpoint: FocalPoint = { x: 100, y: 60 };
    const before = photoPointUnder(start, midpoint);

    // Act : écartement × 1.6, doigts immobiles.
    const state = pinchTo({ state: start, distance: 150, midpoint }, 240, midpoint, SQUARE);

    // Assert
    expect(state.scale).toBeCloseTo(2.4, 10);
    const under = photoPointUnder(state, midpoint);
    expect(under.x).toBeCloseTo(before.x, 10);
    expect(under.y).toBeCloseTo(before.y, 10);
  });

  it('pincer et déplacer d’un même geste : le point suit le milieu des doigts', () => {
    // Arrange
    const startMidpoint: FocalPoint = { x: -50, y: 30 };
    const before = photoPointUnder({ scale: 2, x: 0, y: 0 }, startMidpoint);
    const movedMidpoint: FocalPoint = { x: 70, y: -90 };

    // Act : écartement inchangé, milieu déplacé.
    const state = pinchTo(
      { state: { scale: 2, x: 0, y: 0 }, distance: 120, midpoint: startMidpoint },
      120,
      movedMidpoint,
      SQUARE,
    );

    // Assert : même échelle, le point de la photo a suivi les doigts.
    expect(state.scale).toBe(2);
    const under = photoPointUnder(state, movedMidpoint);
    expect(under.x).toBeCloseTo(before.x, 10);
    expect(under.y).toBeCloseTo(before.y, 10);
  });

  it('plafonne au maximum en écartant beaucoup', () => {
    // Act
    const state = pinchTo(
      { state: IDENTITY, distance: 50, midpoint: { x: 0, y: 0 } },
      5000,
      { x: 0, y: 0 },
      SQUARE,
    );

    // Assert
    expect(state.scale).toBe(MAX_SCALE);
  });

  it('revient exactement à IDENTITY en pinçant sous l’échelle 1', () => {
    // Act
    const state = pinchTo(
      { state: { scale: 1.5, x: 100, y: 100 }, distance: 300, midpoint: { x: 0, y: 0 } },
      100,
      { x: 80, y: 80 },
      SQUARE,
    );

    // Assert
    expect(state).toEqual(IDENTITY);
  });

  it('distance de départ ou courante nulle ou négative : l’état de départ, sans division par zéro', () => {
    // Arrange
    const start: ZoomState = { scale: 2, x: 30, y: -30 };

    // Act + Assert
    for (const [from, to] of [
      [0, 100],
      [100, 0],
      [-10, 100],
      [100, -10],
    ] as const) {
      expect(
        pinchTo(
          { state: start, distance: from, midpoint: { x: 0, y: 0 } },
          to,
          { x: 0, y: 0 },
          SQUARE,
        ),
      ).toBe(start);
    }
  });

  it('distance non finie : photo entière, jamais NaN', () => {
    // Act
    const state = pinchTo(
      { state: { scale: 2, x: 10, y: 10 }, distance: 100, midpoint: { x: 0, y: 0 } },
      Number.NaN,
      { x: 0, y: 0 },
      SQUARE,
    );

    // Assert
    expect(state).toEqual(IDENTITY);
  });

  it('borne le décalage pendant le pincement (axe trop petit centré)', () => {
    // Act : pincement à 2 avec les doigts tout en haut de la zone portrait.
    const state = pinchTo(
      { state: IDENTITY, distance: 100, midpoint: { x: 0, y: -400 } },
      200,
      { x: 0, y: -400 },
      PORTRAIT_PHONE,
    );

    // Assert : la photo fait 600 de haut dans 800 → reste centrée verticalement.
    expect(state.scale).toBe(2);
    expect(Math.abs(state.y)).toBe(0);
  });
});

describe('panBy', () => {
  it('déplace la photo agrandie du mouvement du pointeur', () => {
    // Act
    const state = panBy({ scale: 2, x: 0, y: 0 }, 120, -80, SQUARE);

    // Assert
    expect(state).toEqual({ scale: 2, x: 120, y: -80 });
  });

  it('cumule les déplacements, puis s’arrête au bord de la photo', () => {
    // Arrange
    let state: ZoomState = { scale: 2, x: 0, y: 0 };

    // Act : dix glissements de 100 vers la droite.
    for (let step = 0; step < 10; step += 1) {
      state = panBy(state, 100, 0, SQUARE);
    }

    // Assert : débord de 500 à l'échelle 2.
    expect(state).toEqual({ scale: 2, x: 500, y: 0 });
  });

  it('à l’échelle 1, ne déplace jamais la photo (le geste sert au balayage)', () => {
    expect(panBy(IDENTITY, 300, -200, SQUARE)).toEqual(IDENTITY);
  });

  it('ne déplace pas sur l’axe où la photo est plus petite que la zone', () => {
    // Act
    const state = panBy({ scale: 2, x: 0, y: 0 }, 50, 300, PORTRAIT_PHONE);

    // Assert
    expect(state).toEqual({ scale: 2, x: 50, y: 0 });
  });

  it('image non chargée : aucun déplacement', () => {
    // Act
    const state = panBy({ scale: 2, x: 0, y: 0 }, 50, 50, NOT_LOADED);

    // Assert
    expect(Math.abs(state.x)).toBe(0);
    expect(Math.abs(state.y)).toBe(0);
  });
});

describe('containedSize', () => {
  it('photo paysage dans une zone portrait : limitée par la largeur', () => {
    expect(containedSize({ width: 4000, height: 3000 }, { width: 400, height: 800 })).toEqual({
      width: 400,
      height: 300,
    });
  });

  it('photo portrait dans une zone paysage : limitée par la hauteur', () => {
    expect(containedSize({ width: 3000, height: 4000 }, { width: 1200, height: 800 })).toEqual({
      width: 600,
      height: 800,
    });
  });

  it('conserve les proportions de la photo', () => {
    // Act
    const size = containedSize({ width: 4032, height: 3024 }, { width: 375, height: 667 });

    // Assert
    expect(size.width / size.height).toBeCloseTo(4032 / 3024, 10);
    expect(size.width).toBeLessThanOrEqual(375);
    expect(size.height).toBeLessThanOrEqual(667);
  });

  it('image non chargée (dimensions nulles ou négatives) : taille nulle, sans NaN', () => {
    expect(containedSize({ width: 0, height: 0 }, { width: 400, height: 800 })).toEqual({
      width: 0,
      height: 0,
    });
    expect(containedSize({ width: 0, height: 300 }, { width: 400, height: 800 })).toEqual({
      width: 0,
      height: 0,
    });
    expect(containedSize({ width: 300, height: -1 }, { width: 400, height: 800 })).toEqual({
      width: 0,
      height: 0,
    });
  });

  it('zone de taille nulle (pas encore mesurée) : taille nulle', () => {
    expect(containedSize({ width: 4000, height: 3000 }, { width: 0, height: 0 })).toEqual({
      width: 0,
      height: 0,
    });
  });
});

describe('toTransform', () => {
  it('rend la photo entière sans décalage', () => {
    expect(toTransform(IDENTITY)).toBe('translate(0px, 0px) scale(1)');
  });

  it('rend le décalage puis l’échelle, dans cet ordre (origine au centre)', () => {
    expect(toTransform({ scale: 2.5, x: -300, y: 12.5 })).toBe(
      'translate(-300px, 12.5px) scale(2.5)',
    );
  });

  it('rend un double-toucher par une transformation contenant scale(2.5)', () => {
    expect(toTransform(toggleZoom(IDENTITY, { x: 0, y: 0 }, SQUARE))).toContain('scale(2.5)');
  });
});
