/**
 * Calculs de l'appareil photo de Lueur (ADR 0035), sans DOM : cadrage selon
 * les proportions choisies, minuteur, zoom. Fonctions pures, testées à part.
 *
 * Les proportions sont données « grand côté : petit côté » (4:3, 1:1, 16:9)
 * et s'orientent comme l'ÉCRAN : téléphone debout, photo en hauteur ;
 * couché, en largeur, comme sur l'appareil de l'iPhone. Pourquoi l'écran et
 * pas l'image de la caméra : le cadre affiché suit l'écran, et la photo doit
 * être exactement ce qui a été vu, même si la caméra livre une image dans
 * l'autre sens.
 */

/** Proportions proposées, du plus courant au moins courant. */
export const CAMERA_ASPECTS = [
  { id: '4:3', label: '4:3', long: 4, short: 3 },
  { id: '1:1', label: 'Carré', long: 1, short: 1 },
  { id: '16:9', label: '16:9', long: 16, short: 9 },
] as const;

/** Identifiant d'une proportion. */
export type CameraAspectId = (typeof CAMERA_ASPECTS)[number]['id'];

/** Durées du minuteur proposées, en secondes (0 : sans minuteur). */
export const TIMER_OPTIONS = [0, 3, 10] as const;

/** Durée du minuteur. */
export type TimerSeconds = (typeof TIMER_OPTIONS)[number];

/** Orientation de l'écran, donc du cadre et de la photo. */
export type FrameOrientation = 'portrait' | 'landscape';

/** Rectangle en pixels (entiers). */
export interface FrameRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Plus grand rectangle centré aux proportions voulues dans l'image de la
 * caméra, orienté comme l'écran : c'est la partie que l'aperçu montre
 * (`object-fit: cover`, centré).
 *
 * @param width - Largeur de l'image de la caméra (pixels).
 * @param height - Hauteur de l'image de la caméra (pixels).
 * @param aspect - Proportion choisie.
 * @param orientation - Orientation de l'écran.
 * @returns La zone à garder (au moins 1 × 1, toujours dans l'image), ou
 *   `null` si l'image n'a pas encore de taille.
 * @example
 * ```ts
 * captureRect(4032, 3024, '1:1', 'portrait'); // { x: 504, y: 0, width: 3024, height: 3024 }
 * ```
 */
export function captureRect(
  width: number,
  height: number,
  aspect: CameraAspectId,
  orientation: FrameOrientation,
): FrameRect | null {
  if (!(width >= 1) || !(height >= 1) || !Number.isFinite(width) || !Number.isFinite(height)) {
    return null;
  }
  const chosen = CAMERA_ASPECTS.find((entry) => entry.id === aspect) ?? CAMERA_ASPECTS[0];
  // Largeur / hauteur de la photo : en largeur si l'écran est couché.
  const target =
    orientation === 'landscape' ? chosen.long / chosen.short : chosen.short / chosen.long;
  let cropWidth = width;
  let cropHeight = Math.round(width / target);
  if (cropHeight > height) {
    cropHeight = height;
    cropWidth = Math.round(height * target);
  }
  cropWidth = Math.max(1, Math.min(width, cropWidth));
  cropHeight = Math.max(1, Math.min(height, cropHeight));
  return {
    x: Math.floor((width - cropWidth) / 2),
    y: Math.floor((height - cropHeight) / 2),
    width: cropWidth,
    height: cropHeight,
  };
}

/**
 * Option suivante d'une liste qui boucle (bouton qui change à chaque appui).
 *
 * @param options - Options, dans l'ordre.
 * @param current - Option actuelle.
 * @returns L'option suivante (la première si l'actuelle est inconnue).
 */
export function nextOption<T>(options: readonly T[], current: T): T {
  const index = options.indexOf(current);
  return options[(index + 1) % options.length] ?? (options[0] as T);
}

/**
 * Borne un niveau de zoom aux capacités de la caméra.
 *
 * @param value - Zoom demandé.
 * @param min - Zoom minimal de la caméra.
 * @param max - Zoom maximal de la caméra.
 * @returns Le zoom permis (`min` pour une valeur non finie).
 */
export function clampZoom(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.min(Math.max(value, min), max);
}
