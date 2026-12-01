/**
 * Reconnaissance d'un balayage horizontal (ADR 0026, D1 et D2), logique pure.
 *
 * Utilisée par la grille du mois (mois précédent ou suivant) et par la
 * visionneuse (photo précédente ou suivante). Le geste n'est reconnu que s'il
 * est franchement horizontal : un défilement vertical un peu de travers ne
 * doit jamais changer de mois.
 */

/** Sens reconnu : `next` pour un geste vers la gauche (on « tourne la page »). */
export type SwipeDirection = 'previous' | 'next';

/** Déplacement mesuré entre le début et la fin du geste, en pixels CSS. */
export interface SwipeMovement {
  /** Déplacement horizontal (positif : vers la droite). */
  readonly dx: number;
  /** Déplacement vertical (positif : vers le bas). */
  readonly dy: number;
}

/**
 * Distance horizontale minimale d'un balayage, en pixels CSS.
 *
 * Pourquoi 48 : un peu plus qu'une cible tactile (44 px), assez pour qu'un
 * tap légèrement glissé ne compte pas comme un balayage.
 */
export const SWIPE_THRESHOLD_PX = 48;

/**
 * Rapport minimal entre déplacement horizontal et vertical.
 *
 * Pourquoi 1,5 : un geste à moins de ~34° de l'horizontale ; au-delà, c'est
 * un défilement vertical.
 */
const HORIZONTAL_DOMINANCE = 1.5;

/**
 * Classe un geste.
 *
 * @param movement - Déplacement mesuré.
 * @param threshold - Distance minimale (par défaut `SWIPE_THRESHOLD_PX`).
 * @returns `next` (vers la gauche), `previous` (vers la droite), ou `null`
 *   si le geste n'est pas un balayage horizontal.
 * @example
 * ```ts
 * classifySwipe({ dx: -80, dy: 10 }); // 'next'
 * ```
 */
export function classifySwipe(
  movement: SwipeMovement,
  threshold: number = SWIPE_THRESHOLD_PX,
): SwipeDirection | null {
  const horizontal = Math.abs(movement.dx);
  if (horizontal < threshold || horizontal < HORIZONTAL_DOMINANCE * Math.abs(movement.dy)) {
    return null;
  }
  return movement.dx < 0 ? 'next' : 'previous';
}
