/**
 * Retouches d'une photo avant chiffrement (éditeur de l'expéditeur, ADR
 * 0033, D2) : rotation par quarts de tour, recadrage, filtre de couleur.
 *
 * Fonctions pures, sans DOM : le navigateur (et plus tard l'application
 * mobile) s'en sert pour dessiner. Elles décrivent QUOI dessiner ; le dessin
 * lui-même (canevas) reste dans l'interface.
 *
 * Repères :
 * - la rotation s'applique d'abord, dans le sens des aiguilles d'une montre ;
 * - le recadrage est exprimé en fractions (0 à 1) de l'image DÉJÀ tournée :
 *   il ne dépend pas de la taille en pixels, et survit au redimensionnement ;
 * - le filtre est une matrice de couleur appliquée aux pixels du résultat.
 *
 * Pourquoi une matrice plutôt que `CanvasRenderingContext2D.filter` : ce
 * dernier n'existe pas sur tous les navigateurs visés (Safari ancien), et le
 * résultat doit être identique dans l'aperçu et dans la photo envoyée.
 *
 * Aucune donnée ne sort : ces retouches portent sur des pixels déjà décodés
 * sur l'appareil, avant chiffrement (règle 1), et le ré-encodage final retire
 * toujours les métadonnées.
 */
import { z } from 'zod';

/** Nombre de quarts de tour, dans le sens des aiguilles d'une montre. */
export type QuarterTurns = 0 | 1 | 2 | 3;

/** Filtres proposés (liste fermée). */
export const PHOTO_FILTERS = ['none', 'warm', 'cool', 'mono', 'vivid', 'faded'] as const;

/** Filtre de couleur. */
export type PhotoFilter = (typeof PHOTO_FILTERS)[number];

/** Libellés français des filtres, dans l'ordre d'affichage. */
export const PHOTO_FILTER_LABELS: Readonly<Record<PhotoFilter, string>> = {
  none: 'Original',
  warm: 'Chaud',
  cool: 'Froid',
  mono: 'Noir et blanc',
  vivid: 'Éclatant',
  faded: 'Doux',
};

/** Rectangle en fractions (0 à 1) de l'image tournée. */
export interface CropRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Retouches d'une photo. */
export interface PhotoEdits {
  readonly turns: QuarterTurns;
  readonly crop: CropRect;
  readonly filter: PhotoFilter;
}

/** Taille en pixels. */
export interface PixelSize {
  readonly width: number;
  readonly height: number;
}

/** Rectangle en pixels (entiers). */
export interface PixelRect extends PixelSize {
  readonly x: number;
  readonly y: number;
}

/** Recadrage minimal, en fraction de chaque côté : évite un recadrage vide. */
export const MIN_CROP_FRACTION = 0.05;

/** Image entière. */
export const FULL_CROP: CropRect = { x: 0, y: 0, width: 1, height: 1 };

/** Aucune retouche. */
export const NO_EDITS: PhotoEdits = { turns: 0, crop: FULL_CROP, filter: 'none' };

/** Tolérance des comparaisons de fractions. */
const EPSILON = 1e-6;

/**
 * Schéma des retouches (règle 13 ; défense en profondeur sur une entrée
 * reçue) : `preparePhoto` le réapplique avant tout dessin, pour qu'une valeur
 * hors bornes donne un refus typé plutôt qu'un canevas vide (relecture
 * photos, N1).
 *
 * @example
 * ```ts
 * if (!photoEditsSchema.safeParse(edits).success) {
 *   throw new PhotoPreparationError('undecodable');
 * }
 * ```
 */
export const photoEditsSchema = z
  .object({
    turns: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]),
    crop: z
      .object({
        x: z.number().min(0).max(1),
        y: z.number().min(0).max(1),
        width: z.number().min(MIN_CROP_FRACTION).max(1),
        height: z.number().min(MIN_CROP_FRACTION).max(1),
      })
      .strict()
      .refine(
        (crop) => crop.x + crop.width <= 1 + EPSILON && crop.y + crop.height <= 1 + EPSILON,
        'Recadrage hors de l’image.',
      ),
    filter: z.enum(PHOTO_FILTERS),
  })
  .strict();

/**
 * Borne une valeur.
 *
 * @param value - Valeur.
 * @param min - Minimum.
 * @param max - Maximum.
 * @returns La valeur bornée.
 */
function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/**
 * Indique si les retouches ne changent rien.
 *
 * @param edits - Retouches.
 * @returns `true` sans rotation, recadrage ni filtre.
 */
export function isIdentityEdit(edits: PhotoEdits): boolean {
  return (
    edits.turns === 0 &&
    edits.filter === 'none' &&
    Math.abs(edits.crop.x) < EPSILON &&
    Math.abs(edits.crop.y) < EPSILON &&
    Math.abs(edits.crop.width - 1) < EPSILON &&
    Math.abs(edits.crop.height - 1) < EPSILON
  );
}

/**
 * Tourne d'un quart de tour de plus (ou de moins).
 *
 * Le recadrage est tourné avec l'image : la même zone reste choisie.
 *
 * @param edits - Retouches.
 * @param direction - `1` : sens des aiguilles d'une montre ; `-1` : inverse.
 * @returns Les nouvelles retouches.
 */
export function rotateEdits(edits: PhotoEdits, direction: 1 | -1): PhotoEdits {
  const { x, y, width, height } = edits.crop;
  // Quart de tour horaire en fractions : (x, y) → (1 − y, x) ; le coin
  // haut-gauche du rectangle tourné est donc (1 − y − h, x).
  const crop =
    direction === 1
      ? { x: 1 - y - height, y: x, width: height, height: width }
      : { x: y, y: 1 - x - width, width: height, height: width };
  return {
    ...edits,
    turns: ((((edits.turns + direction) % 4) + 4) % 4) as QuarterTurns,
    crop: clampCrop(crop),
  };
}

/**
 * Taille de l'image une fois tournée.
 *
 * @param size - Taille de l'image d'origine.
 * @param turns - Quarts de tour.
 * @returns La taille tournée (côtés échangés pour un nombre impair).
 */
export function rotatedSize(size: PixelSize, turns: QuarterTurns): PixelSize {
  return turns % 2 === 1 ? { width: size.height, height: size.width } : size;
}

/**
 * Remet un recadrage dans l'image, avec une taille minimale.
 *
 * @param crop - Recadrage demandé.
 * @returns Le recadrage permis.
 */
export function clampCrop(crop: CropRect): CropRect {
  const width = clamp(Number.isFinite(crop.width) ? crop.width : 1, MIN_CROP_FRACTION, 1);
  const height = clamp(Number.isFinite(crop.height) ? crop.height : 1, MIN_CROP_FRACTION, 1);
  return {
    x: clamp(Number.isFinite(crop.x) ? crop.x : 0, 0, 1 - width),
    y: clamp(Number.isFinite(crop.y) ? crop.y : 0, 0, 1 - height),
    width,
    height,
  };
}

/**
 * Zone de l'image D'ORIGINE (non tournée) qui correspond au recadrage choisi
 * sur l'image tournée : c'est elle qu'on lit avant de tourner en dessinant.
 *
 * @param crop - Recadrage, en fractions de l'image tournée.
 * @param turns - Quarts de tour.
 * @returns Le rectangle, en fractions de l'image d'origine.
 */
export function sourceCrop(crop: CropRect, turns: QuarterTurns): CropRect {
  const { x, y, width, height } = crop;
  switch (turns) {
    case 1:
      // Tourné d'un quart horaire : (x', y') = (1 − y, x), donc x = y' et
      // y = 1 − x'.
      return { x: y, y: 1 - x - width, width: height, height: width };
    case 2:
      return { x: 1 - x - width, y: 1 - y - height, width, height };
    case 3:
      // Quart antihoraire : (x', y') = (y, 1 − x), donc x = 1 − y', y = x'.
      return { x: 1 - y - height, y: x, width: height, height: width };
    default:
      return crop;
  }
}

/**
 * Recadrage en pixels entiers, toujours dans l'image et d'au moins 1 pixel.
 *
 * @param crop - Recadrage en fractions.
 * @param size - Taille de l'image (dans le même repère que le recadrage).
 * @returns Le rectangle en pixels.
 */
export function cropToPixels(crop: CropRect, size: PixelSize): PixelRect {
  const x = clamp(Math.round(crop.x * size.width), 0, size.width - 1);
  const y = clamp(Math.round(crop.y * size.height), 0, size.height - 1);
  const width = clamp(Math.round(crop.width * size.width), 1, size.width - x);
  const height = clamp(Math.round(crop.height * size.height), 1, size.height - y);
  return { x, y, width, height };
}

/** Proportions proposées au recadrage (`null` : libre). */
export const CROP_ASPECTS = [
  { id: 'free', label: 'Libre', ratio: null },
  { id: 'square', label: 'Carré', ratio: 1 },
  { id: 'portrait', label: '3:4', ratio: 3 / 4 },
  { id: 'landscape', label: '4:3', ratio: 4 / 3 },
] as const;

/**
 * Plus grand recadrage aux proportions voulues, centré sur le recadrage
 * actuel et contenu dans l'image.
 *
 * @param crop - Recadrage actuel (fractions).
 * @param ratio - Largeur / hauteur voulue, en pixels.
 * @param image - Taille de l'image tournée (pour passer des fractions aux
 *   pixels : un carré en pixels n'est pas un carré en fractions).
 * @returns Le nouveau recadrage.
 */
export function fitCropToAspect(crop: CropRect, ratio: number, image: PixelSize): CropRect {
  if (!(ratio > 0) || image.width <= 0 || image.height <= 0) {
    return clampCrop(crop);
  }
  // En fractions, largeur / hauteur = ratio × (hauteur image / largeur image).
  const fractionRatio = (ratio * image.height) / image.width;
  const centerX = crop.x + crop.width / 2;
  const centerY = crop.y + crop.height / 2;
  let width = crop.width;
  let height = width / fractionRatio;
  if (height > crop.height) {
    height = crop.height;
    width = height * fractionRatio;
  }
  // Agrandi au plus grand possible dans l'image, à proportions gardées.
  const grow = Math.min(1 / width, 1 / height);
  width *= grow;
  height *= grow;
  return clampCrop({ x: centerX - width / 2, y: centerY - height / 2, width, height });
}

/** Poignée de recadrage déplacée. */
export type CropHandle = 'move' | 'nw' | 'ne' | 'sw' | 'se';

/**
 * Déplace le recadrage entier, ou un de ses coins.
 *
 * @param crop - Recadrage au début du geste.
 * @param handle - Poignée saisie (`move` : tout le cadre).
 * @param dx - Déplacement horizontal, en fraction de l'image.
 * @param dy - Déplacement vertical, en fraction de l'image.
 * @param ratio - Proportions imposées en fractions (largeur / hauteur), ou
 *   `null` (libre).
 * @returns Le nouveau recadrage, toujours dans l'image et d'au moins
 *   `MIN_CROP_FRACTION` de côté ; avec des proportions imposées, elles sont
 *   gardées même à la taille minimale.
 * @example
 * ```ts
 * // Coin bas-droit tiré de 10 % vers le haut-gauche, recadrage libre.
 * dragCrop(FULL_CROP, 'se', -0.1, -0.1, null);
 * // → { x: 0, y: 0, width: 0.9, height: 0.9 }
 * ```
 */
export function dragCrop(
  crop: CropRect,
  handle: CropHandle,
  dx: number,
  dy: number,
  ratio: number | null,
): CropRect {
  if (handle === 'move') {
    return {
      ...crop,
      x: clamp(crop.x + dx, 0, 1 - crop.width),
      y: clamp(crop.y + dy, 0, 1 - crop.height),
    };
  }
  // Coin opposé fixe ; le coin saisi suit le doigt, borné à l'image.
  const west = handle === 'nw' || handle === 'sw';
  const north = handle === 'nw' || handle === 'ne';
  const fixedX = west ? crop.x + crop.width : crop.x;
  const fixedY = north ? crop.y + crop.height : crop.y;
  const movedX = clamp((west ? crop.x : crop.x + crop.width) + dx, 0, 1);
  const movedY = clamp((north ? crop.y : crop.y + crop.height) + dy, 0, 1);
  let width = Math.max(MIN_CROP_FRACTION, Math.abs(fixedX - movedX));
  let height = Math.max(MIN_CROP_FRACTION, Math.abs(fixedY - movedY));
  // Bornes depuis le coin fixe, côté du coin saisi.
  const maxWidth = west ? fixedX : 1 - fixedX;
  const maxHeight = north ? fixedY : 1 - fixedY;
  width = Math.min(width, maxWidth);
  height = Math.min(height, maxHeight);
  if (ratio !== null && ratio > 0) {
    // Proportions imposées : le plus petit des deux côtés commande.
    if (width / height > ratio) {
      width = height * ratio;
    } else {
      height = width / ratio;
    }
    // Taille minimale atteinte : on agrandit les DEUX côtés ensemble, pour
    // garder les proportions (sinon `clampCrop` relèverait un seul côté),
    // sans dépasser la place disponible depuis le coin fixe.
    const grow = Math.min(
      Math.max(1, MIN_CROP_FRACTION / width, MIN_CROP_FRACTION / height),
      maxWidth / width,
      maxHeight / height,
    );
    width *= grow;
    height *= grow;
  }
  return clampCrop({
    x: west ? fixedX - width : fixedX,
    y: north ? fixedY - height : fixedY,
    width,
    height,
  });
}

/**
 * Matrice de couleur 3 × 4 : pour chaque canal de sortie (R, G, B), les
 * coefficients appliqués à (R, G, B) d'entrée, puis un décalage (0 à 255).
 */
export type ColorMatrix = readonly [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];

/** Poids de luminance (Rec. 709) : base du noir et blanc et de la saturation. */
const LUMA = [0.2126, 0.7152, 0.0722] as const;

/**
 * Matrice de saturation, puis contraste autour du gris moyen, puis décalages.
 *
 * @param saturation - 1 : inchangée ; 0 : noir et blanc.
 * @param contrast - 1 : inchangé.
 * @param offsets - Décalages ajoutés à R, G, B.
 * @param gains - Gains par canal (teinte chaude ou froide).
 * @returns La matrice.
 */
function grade(
  saturation: number,
  contrast: number,
  offsets: readonly [number, number, number] = [0, 0, 0],
  gains: readonly [number, number, number] = [1, 1, 1],
): ColorMatrix {
  const rows = [0, 1, 2].map((channel) => {
    const coefficients = LUMA.map(
      (weight, source) =>
        ((1 - saturation) * weight + (source === channel ? saturation : 0)) *
        contrast *
        (gains[channel] ?? 1),
    );
    // Contraste autour de 128 : v' = (v − 128) × c + 128.
    const offset = 128 * (1 - contrast) + (offsets[channel] ?? 0);
    return [...coefficients, offset];
  });
  return rows.flat() as unknown as ColorMatrix;
}

/** Matrices des filtres : réglages volontairement doux. */
const FILTER_MATRICES: Readonly<Record<Exclude<PhotoFilter, 'none'>, ColorMatrix>> = {
  warm: grade(1.05, 1.03, [10, 3, -8], [1.04, 1, 0.92]),
  cool: grade(1, 1.03, [-6, 2, 10], [0.94, 1, 1.06]),
  mono: grade(0, 1.1),
  vivid: grade(1.35, 1.1),
  faded: grade(0.8, 0.85, [12, 10, 14]),
};

/**
 * Matrice d'un filtre.
 *
 * @param filter - Filtre.
 * @returns Sa matrice, ou `null` pour l'original.
 */
export function filterMatrix(filter: PhotoFilter): ColorMatrix | null {
  return filter === 'none' ? null : FILTER_MATRICES[filter];
}

/**
 * Applique une matrice de couleur à des pixels RGBA, sur place. L'alpha est
 * gardé ; les valeurs sont bornées à 0..255 par le tableau lui-même.
 *
 * @param pixels - Pixels RGBA (`ImageData.data`).
 * @param matrix - Matrice de couleur.
 */
export function applyColorMatrix(pixels: Uint8ClampedArray, matrix: ColorMatrix): void {
  const [rr, rg, rb, ro, gr, gg, gb, go, br, bg, bb, bo] = matrix;
  for (let index = 0; index + 3 < pixels.length; index += 4) {
    const red = pixels[index] ?? 0;
    const green = pixels[index + 1] ?? 0;
    const blue = pixels[index + 2] ?? 0;
    pixels[index] = rr * red + rg * green + rb * blue + ro;
    pixels[index + 1] = gr * red + gg * green + gb * blue + go;
    pixels[index + 2] = br * red + bg * green + bb * blue + bo;
  }
}
