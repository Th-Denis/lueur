/**
 * Tests unitaires du mouvement de la visionneuse d'un jour (ADR 0042).
 *
 * Pourquoi ces tests comptent : le sens d'une transition (glisser vers la
 * gauche ou la droite) et le suivi du doigt sont de la logique pure ; une
 * erreur de signe ou de borne ferait partir l'étape dans le mauvais sens, ou
 * la déplacerait sans limite. On vérifie aussi que les tables de classes des
 * View Transitions n'animent rien par défaut (fermeture, plein écran) et que
 * la préférence « réduire les animations » est lue sans planter hors
 * navigateur.
 *
 * Environnement node : `window` n'existe pas ; il est simulé par
 * `vi.stubGlobal` le temps d'un test, puis retiré.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  directionBetween,
  DRAG_FOLLOW_RATIO,
  dragOffset,
  MAX_DRAG_OFFSET,
  MEDIA_SHARE_CLASSES,
  MEDIA_SHOWN_TRANSITION,
  NEXT_STEP_TRANSITION,
  prefersReducedMotion,
  PREVIOUS_STEP_TRANSITION,
  STEP_ENTER_CLASSES,
  STEP_EXIT_CLASSES,
  stepTransitionType,
} from './viewer-motion';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('stepTransitionType', () => {
  it('donne le type « suivant » pour avancer et « précédent » pour reculer', () => {
    expect(stepTransitionType('next')).toBe(NEXT_STEP_TRANSITION);
    expect(stepTransitionType('previous')).toBe(PREVIOUS_STEP_TRANSITION);
    expect(NEXT_STEP_TRANSITION).not.toBe(PREVIOUS_STEP_TRANSITION);
  });
});

describe('directionBetween', () => {
  it('dit « next » quand l’étape demandée est plus loin', () => {
    expect(directionBetween(0, 1)).toBe('next');
    expect(directionBetween(2, 5)).toBe('next');
  });

  it('dit « previous » quand l’étape demandée est avant', () => {
    expect(directionBetween(1, 0)).toBe('previous');
    expect(directionBetween(5, 2)).toBe('previous');
  });

  it('ne donne aucun sens (null) quand l’étape ne change pas', () => {
    expect(directionBetween(0, 0)).toBeNull();
    expect(directionBetween(3, 3)).toBeNull();
  });
});

describe('dragOffset', () => {
  it('suit le doigt à DRAG_FOLLOW_RATIO au milieu de la séquence', () => {
    expect(dragOffset(100, true, true)).toBeCloseTo(100 * DRAG_FOLLOW_RATIO);
    expect(dragOffset(-100, true, true)).toBeCloseTo(-100 * DRAG_FOLLOW_RATIO);
    expect(dragOffset(100, true, true)).toBeCloseTo(60);
  });

  it('ne dépasse jamais ±MAX_DRAG_OFFSET', () => {
    expect(dragOffset(10_000, true, true)).toBe(MAX_DRAG_OFFSET);
    expect(dragOffset(-10_000, true, true)).toBe(-MAX_DRAG_OFFSET);
    expect(dragOffset(Number.MAX_SAFE_INTEGER, true, true)).toBe(MAX_DRAG_OFFSET);
  });

  it('résiste au quart sur la première étape quand on tire vers la précédente', () => {
    // Doigt vers la droite (dx > 0) = vers l'étape précédente, qui n'existe pas.
    expect(dragOffset(100, false, true)).toBeCloseTo(100 * DRAG_FOLLOW_RATIO * 0.25);
    expect(dragOffset(100, false, true)).toBeCloseTo(15);
    // Vers la suivante, la première étape suit normalement.
    expect(dragOffset(-100, false, true)).toBeCloseTo(-60);
  });

  it('résiste au quart sur la dernière étape quand on tire vers la suivante', () => {
    expect(dragOffset(-100, true, false)).toBeCloseTo(-15);
    // Vers la précédente, la dernière étape suit normalement.
    expect(dragOffset(100, true, false)).toBeCloseTo(60);
  });

  it('résiste dans les deux sens sur une étape unique', () => {
    expect(dragOffset(100, false, false)).toBeCloseTo(15);
    expect(dragOffset(-100, false, false)).toBeCloseTo(-15);
  });

  it('borne aussi le déplacement freiné', () => {
    expect(dragOffset(100_000, false, true)).toBe(MAX_DRAG_OFFSET);
    expect(dragOffset(-100_000, true, false)).toBe(-MAX_DRAG_OFFSET);
  });

  it.each([0, -0, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    'renvoie 0 pour un déplacement nul ou non fini (%s)',
    (dx) => {
      // `toBe(0)` distingue 0 et -0 : on compare avec `+ 0` pour les confondre.
      expect(dragOffset(dx, true, true) + 0).toBe(0);
    },
  );
});

describe('tables de classes des View Transitions', () => {
  it('n’animent rien par défaut (fermeture, plein écran, simple mise à jour)', () => {
    expect(STEP_ENTER_CLASSES.default).toBe('none');
    expect(STEP_EXIT_CLASSES.default).toBe('none');
    expect(MEDIA_SHARE_CLASSES.default).toBe('none');
  });

  it('font arriver et partir l’étape du même côté selon le sens', () => {
    // Avancer : la nouvelle arrive par la droite, l'ancienne part à gauche.
    expect(STEP_ENTER_CLASSES[NEXT_STEP_TRANSITION]).toBe('viewer-step-from-right');
    expect(STEP_EXIT_CLASSES[NEXT_STEP_TRANSITION]).toBe('viewer-step-to-left');
    // Reculer : l'inverse.
    expect(STEP_ENTER_CLASSES[PREVIOUS_STEP_TRANSITION]).toBe('viewer-step-from-left');
    expect(STEP_EXIT_CLASSES[PREVIOUS_STEP_TRANSITION]).toBe('viewer-step-to-right');
  });

  it('ne transforme le cadre porte → Polaroid qu’à l’apparition d’une photo', () => {
    expect(MEDIA_SHARE_CLASSES[MEDIA_SHOWN_TRANSITION]).toBe('viewer-media-morph');
    expect(Object.keys(MEDIA_SHARE_CLASSES).sort()).toEqual(
      [MEDIA_SHOWN_TRANSITION, 'default'].sort(),
    );
    // Un changement d'étape ne déclenche pas la transformation.
    expect(Object.keys(MEDIA_SHARE_CLASSES)).not.toContain(NEXT_STEP_TRANSITION);
    expect(Object.keys(MEDIA_SHARE_CLASSES)).not.toContain(PREVIOUS_STEP_TRANSITION);
  });

  it('ne connaissent que les types de transition déclarés', () => {
    const stepKeys = [NEXT_STEP_TRANSITION, PREVIOUS_STEP_TRANSITION, 'default'].sort();
    expect(Object.keys(STEP_ENTER_CLASSES).sort()).toEqual(stepKeys);
    expect(Object.keys(STEP_EXIT_CLASSES).sort()).toEqual(stepKeys);
  });
});

describe('prefersReducedMotion', () => {
  it('renvoie false hors navigateur (pas de window)', () => {
    expect(typeof window).toBe('undefined');
    expect(prefersReducedMotion()).toBe(false);
  });

  it('renvoie false si window.matchMedia est absent', () => {
    vi.stubGlobal('window', {});

    expect(prefersReducedMotion()).toBe(false);
  });

  it('renvoie true quand le système demande moins de mouvement, en interrogeant la bonne requête', () => {
    // Arrange
    const matchMedia = vi.fn((query: string) => ({ matches: true, media: query }));
    vi.stubGlobal('window', { matchMedia });

    // Act
    const reduced = prefersReducedMotion();

    // Assert
    expect(reduced).toBe(true);
    expect(matchMedia).toHaveBeenCalledWith('(prefers-reduced-motion: reduce)');
  });

  it('renvoie false quand le système ne demande rien', () => {
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });

    expect(prefersReducedMotion()).toBe(false);
  });
});
