/**
 * Mouvement de la visionneuse d'un jour (ADR 0042) : types de transition,
 * classes des View Transitions et suivi du doigt pendant un balayage.
 *
 * Pourquoi la View Transitions API (par `<ViewTransition>` de React 19.3) :
 * native, sans dépendance (règle 9), elle anime l'étape qui part et celle qui
 * arrive à partir d'instantanés, sans garder deux photos montées. Les classes
 * nommées ici sont décrites dans globals.css (`::view-transition-*`), avec
 * leur variante « mouvement réduit ».
 *
 * Module sans React ni DOM (hors `prefersReducedMotion`) : testé seul
 * (viewer-motion.test.ts).
 */

/** Sens d'un changement d'étape. */
export type StepDirection = 'next' | 'previous';

/** Type de transition React d'un passage à l'étape suivante. */
export const NEXT_STEP_TRANSITION = 'viewer-next';
/** Type de transition React d'un retour à l'étape précédente. */
export const PREVIOUS_STEP_TRANSITION = 'viewer-previous';
/** Type de transition React de l'apparition d'une photo (porte → Polaroid). */
export const MEDIA_SHOWN_TRANSITION = 'viewer-media-shown';

/**
 * Classes de l'étape qui arrive, selon le sens (prop `enter` de
 * `<ViewTransition>`). `default: 'none'` : une mise à jour qui n'est pas un
 * changement d'étape (fermeture, plein écran) n'anime pas l'étape.
 */
export const STEP_ENTER_CLASSES = {
  [NEXT_STEP_TRANSITION]: 'viewer-step-from-right',
  [PREVIOUS_STEP_TRANSITION]: 'viewer-step-from-left',
  default: 'none',
} as const;

/** Classes de l'étape qui part, selon le sens (prop `exit`). */
export const STEP_EXIT_CLASSES = {
  [NEXT_STEP_TRANSITION]: 'viewer-step-to-left',
  [PREVIOUS_STEP_TRANSITION]: 'viewer-step-to-right',
  default: 'none',
} as const;

/**
 * Classe de la transformation porte → Polaroid (prop `share`), seulement à
 * l'apparition d'une photo : pendant un changement d'étape, le cadre suit
 * l'étape, il ne se transforme pas.
 */
export const MEDIA_SHARE_CLASSES = {
  [MEDIA_SHOWN_TRANSITION]: 'viewer-media-morph',
  default: 'none',
} as const;

/**
 * Type de transition d'un changement d'étape.
 *
 * @param direction - Sens demandé.
 * @returns Le type à passer à `addTransitionType`.
 * @example
 * ```ts
 * addTransitionType(stepTransitionType('next')); // 'viewer-next'
 * ```
 */
export function stepTransitionType(
  direction: StepDirection,
): typeof NEXT_STEP_TRANSITION | typeof PREVIOUS_STEP_TRANSITION {
  return direction === 'next' ? NEXT_STEP_TRANSITION : PREVIOUS_STEP_TRANSITION;
}

/**
 * Sens d'un passage d'une étape à une autre (bouton « Ouvrir » ou « Passer »
 * d'un intercalaire, flèches, balayage).
 *
 * @param from - Étape affichée.
 * @param to - Étape demandée.
 * @returns `'next'` si l'on avance, `'previous'` si l'on recule, `null` si
 *   l'étape ne change pas (aucune transition).
 */
export function directionBetween(from: number, to: number): StepDirection | null {
  if (to === from) {
    return null;
  }
  return to > from ? 'next' : 'previous';
}

/**
 * Fraction du déplacement du doigt appliquée à l'étape pendant un balayage.
 *
 * Pourquoi moins que 1 : l'étape suit le doigt en restant « lourde », ce qui
 * dit qu'un geste plus long est nécessaire, sans donner l'impression de
 * déchirer la page.
 */
export const DRAG_FOLLOW_RATIO = 0.6;

/**
 * Déplacement maximal de l'étape pendant un balayage, en pixels : au-delà,
 * le geste est de toute façon décidé (seuil de `classifySwipe`).
 */
export const MAX_DRAG_OFFSET = 120;

/**
 * Décalage horizontal de l'étape qui suit le doigt.
 *
 * - Bornes : jamais plus de `MAX_DRAG_OFFSET` pixels dans un sens.
 * - Résistance aux extrémités : sur la première étape on ne recule pas, sur la
 *   dernière on n'avance pas ; le doigt n'y déplace l'étape que d'un quart,
 *   pour dire « rien de ce côté » sans bloquer net.
 *
 * @param dx - Déplacement du doigt depuis le début du geste (pixels, positif
 *   vers la droite, c'est-à-dire vers l'étape précédente).
 * @param canGoPrevious - `false` sur la première étape.
 * @param canGoNext - `false` sur la dernière étape.
 * @returns Le décalage à appliquer, en pixels.
 * @example
 * ```ts
 * dragOffset(100, true, true); // 60
 * dragOffset(100, false, true); // 15 (première étape : résistance)
 * ```
 */
export function dragOffset(dx: number, canGoPrevious: boolean, canGoNext: boolean): number {
  if (!Number.isFinite(dx) || dx === 0) {
    return 0;
  }
  const blocked = (dx > 0 && !canGoPrevious) || (dx < 0 && !canGoNext);
  const followed = dx * DRAG_FOLLOW_RATIO * (blocked ? 0.25 : 1);
  return Math.max(-MAX_DRAG_OFFSET, Math.min(MAX_DRAG_OFFSET, followed));
}

/**
 * Préférence « réduire les animations » du système.
 *
 * Pourquoi aussi en JS (et pas seulement en CSS) : le suivi du doigt écrit un
 * décalage directement sur l'élément ; il ne doit pas exister quand
 * l'utilisateur a demandé moins de mouvement.
 *
 * @returns `true` si l'utilisateur demande moins de mouvement ; `false` hors
 *   navigateur.
 */
export function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}
