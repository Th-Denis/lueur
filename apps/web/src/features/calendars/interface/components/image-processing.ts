'use client';

/**
 * Préparation d'une photo dans le navigateur, avant tout chiffrement (étape
 * 5c-2, ADR 0017, D2 ; specs, section 5 « Formats de médias ») :
 *
 * 1. taille avant traitement : 25 Mio au plus (`MAX_MEDIA_BYTES`), contrôlée
 *    avant toute lecture du contenu ;
 * 2. format RÉEL vérifié à la signature binaire (JPEG, PNG, HEIC), jamais à
 *    l'extension ni au type annoncé (`detectImageFormat`, `@lueur/core`) ;
 * 3. décodage par le navigateur, orientation de l'appareil photo appliquée ;
 * 4. retouches de l'éditeur (rotation, recadrage, filtre : `photo-edits` de
 *    `@lueur/core`, ADR 0033), revalidées par leur schéma, puis redessin
 *    dans un canevas, réduit à 2 048 px sur le plus grand côté, et miniature
 *    de 480 px (tirée de la photo retouchée) ;
 * 5. ré-encodage en JPEG, TOUJOURS, retouches ou non.
 *
 * L'aperçu de l'éditeur et les vignettes « Avant l'envoi » passent par les
 * mêmes fonctions (`decodeCheckedPhoto`, `renderEdited`) : les contrôles de
 * taille et de format précèdent tout décodage, et ce qui est montré est ce
 * qui part.
 *
 * Pourquoi le ré-encodage suffit à retirer les EXIF (localisation, appareil,
 * date) : le canevas ne contient que des pixels ; le JPEG produit n'a aucune
 * métadonnée de l'original. Rien n'est envoyé au serveur avant le
 * chiffrement (règle 1).
 *
 * Limite assumée : le HEIC n'est décodé que par les navigateurs qui le
 * savent (Safari) ; ailleurs, l'utilisateur est invité à convertir la photo.
 * Aucune dépendance n'est ajoutée pour cela (règle 9).
 *
 * La préparation des vidéos courtes (`video-processing.ts`, ADR 0037) réutilise
 * `encodeJpeg`, `THUMBNAIL_MAX_SIDE` et `PreparedPhoto` pour leur miniature :
 * même taille, même ré-encodage sans métadonnées.
 */
import {
  applyColorMatrix,
  cropToPixels,
  detectImageFormat,
  filterMatrix,
  fitWithin,
  IMAGE_SIGNATURE_BYTES,
  MAX_MEDIA_BYTES,
  NO_EDITS,
  photoEditsSchema,
  rotatedSize,
  sourceCrop,
  type PhotoEdits,
} from '@lueur/core';

/** Plus grand côté de la photo envoyée (specs). */
export const PHOTO_MAX_SIDE = 2048;
/** Plus grand côté de la miniature, d'une photo comme d'une vidéo. */
export const THUMBNAIL_MAX_SIDE = 480;
/** Qualité JPEG de la photo : bon compromis taille / fidélité. */
const PHOTO_QUALITY = 0.86;
/** Qualité JPEG de la miniature. */
const THUMBNAIL_QUALITY = 0.8;

/**
 * Média prêt à être chiffré. Le nom date d'avant les vidéos : pour une vidéo
 * courte (`prepareVideoFile`), `photo` porte la vidéo nettoyée.
 */
export interface PreparedPhoto {
  /**
   * Fichier principal : JPEG ré-encodé, sans métadonnées ; ou, pour une
   * vidéo, MP4/MOV aux métadonnées neutralisées (ADR 0037, D2).
   */
  readonly photo: Uint8Array;
  /** Miniature JPEG, sans métadonnées. */
  readonly thumbnail: Uint8Array;
}

/** Motif d'un refus, traduit en message par le composant. */
export type PhotoRejection = 'too_large' | 'unsupported' | 'undecodable';

/** Erreur levée quand une photo ne peut pas être préparée. */
export class PhotoPreparationError extends Error {
  /** Motif, dans une liste fermée. */
  public readonly reason: PhotoRejection;

  /**
   * @param reason - Motif du refus.
   */
  public constructor(reason: PhotoRejection) {
    super('Photo refusée.');
    this.name = 'PhotoPreparationError';
    this.reason = reason;
  }
}

/** Image décodée, prête à être dessinée. */
export interface DecodedImage {
  /** Image dessinable dans un canevas. */
  readonly source: CanvasImageSource;
  /** Largeur après orientation, en pixels. */
  readonly width: number;
  /** Hauteur après orientation, en pixels. */
  readonly height: number;
  /** Libère les ressources du décodage. */
  readonly release: () => void;
}

/**
 * Décode une image : `createImageBitmap` d'abord (orientation EXIF
 * appliquée), puis un élément `<img>` en repli (certains navigateurs ne
 * décodent le HEIC que par cette voie).
 *
 * @param file - Fichier choisi.
 * @returns L'image décodée.
 * @throws {PhotoPreparationError} `undecodable` si le navigateur ne sait pas
 *   la lire.
 */
async function decodeImage(file: Blob): Promise<DecodedImage> {
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    return {
      source: bitmap,
      width: bitmap.width,
      height: bitmap.height,
      release: () => {
        bitmap.close();
      },
    };
  } catch {
    // Repli ci-dessous.
  }
  // `blob:` est autorisé par la CSP (img-src) ; l'URL est révoquée aussitôt.
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.decoding = 'async';
    image.src = url;
    await image.decode();
    if (image.naturalWidth < 1 || image.naturalHeight < 1) {
      throw new PhotoPreparationError('undecodable');
    }
    return {
      source: image,
      width: image.naturalWidth,
      height: image.naturalHeight,
      release: () => {
        image.src = '';
      },
    };
  } catch {
    throw new PhotoPreparationError('undecodable');
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Dessine l'image retouchée (rotation, recadrage, filtre) dans un canevas,
 * réduite à `maxSide` sur le plus grand côté.
 *
 * Pourquoi lire la zone dans l'image d'origine puis tourner en dessinant :
 * un seul `drawImage`, sans canevas intermédiaire à la taille de l'original
 * (jusqu'à 25 Mio de photo, donc beaucoup de mémoire sur un téléphone).
 *
 * @param image - Image décodée (orientation de l'appareil déjà appliquée).
 * @param edits - Retouches choisies.
 * @param maxSide - Plus grand côté du résultat.
 * @returns Le canevas dessiné (à vider par l'appelant).
 * @throws {PhotoPreparationError} `undecodable` sans contexte 2D.
 */
export function renderEdited(
  image: Pick<DecodedImage, 'source' | 'width' | 'height'>,
  edits: PhotoEdits,
  maxSide: number,
): HTMLCanvasElement {
  const original = { width: image.width, height: image.height };
  // Zone recadrée, en pixels de l'image tournée : elle fixe la taille finale.
  const cropped = cropToPixels(edits.crop, rotatedSize(original, edits.turns));
  const size = fitWithin({ width: cropped.width, height: cropped.height }, maxSide);
  // La même zone, lue dans l'image d'origine (non tournée).
  const source = cropToPixels(sourceCrop(edits.crop, edits.turns), original);
  const canvas = document.createElement('canvas');
  canvas.width = size.width;
  canvas.height = size.height;
  const context = canvas.getContext('2d', { willReadFrequently: edits.filter !== 'none' });
  if (context === null) {
    throw new PhotoPreparationError('undecodable');
  }
  // Fond blanc : un PNG transparent deviendrait noir en JPEG.
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, size.width, size.height);
  context.imageSmoothingQuality = 'high';
  // Rotation autour du centre du résultat ; avant rotation, la zone dessinée
  // a les côtés échangés pour un nombre impair de quarts de tour.
  const odd = edits.turns % 2 === 1;
  const drawWidth = odd ? size.height : size.width;
  const drawHeight = odd ? size.width : size.height;
  context.translate(size.width / 2, size.height / 2);
  context.rotate((edits.turns * Math.PI) / 2);
  context.drawImage(
    image.source,
    source.x,
    source.y,
    source.width,
    source.height,
    -drawWidth / 2,
    -drawHeight / 2,
    drawWidth,
    drawHeight,
  );
  context.setTransform(1, 0, 0, 1, 0, 0);
  const matrix = filterMatrix(edits.filter);
  if (matrix !== null) {
    const pixels = context.getImageData(0, 0, size.width, size.height);
    applyColorMatrix(pixels.data, matrix);
    context.putImageData(pixels, 0, 0);
  }
  return canvas;
}

/**
 * Dessine l'image retouchée dans un canevas affiché (aperçu, vignettes), en
 * copiant le rendu puis en le vidant.
 *
 * Pourquoi capter l'erreur ici : un échec de dessin (pas de contexte 2D,
 * mémoire insuffisante) ne doit pas faire tomber toute la page sur l'écran
 * d'erreur ; l'appelant affiche un message ou laisse la vignette vide
 * (relecture photos, N4).
 *
 * @param target - Canevas affiché.
 * @param image - Image décodée.
 * @param edits - Retouches à montrer.
 * @param maxSide - Plus grand côté du rendu.
 * @returns `true` si le dessin a réussi.
 */
export function drawEditedInto(
  target: HTMLCanvasElement,
  image: Pick<DecodedImage, 'source' | 'width' | 'height'>,
  edits: PhotoEdits,
  maxSide: number,
): boolean {
  try {
    const rendered = renderEdited(image, edits, maxSide);
    target.width = rendered.width;
    target.height = rendered.height;
    target.getContext('2d')?.drawImage(rendered, 0, 0);
    rendered.width = 0;
    rendered.height = 0;
    return true;
  } catch {
    return false;
  }
}

/**
 * Encode un canevas en JPEG, puis le vide.
 *
 * Exportée pour la miniature d'une vidéo (`video-processing.ts`) : un seul
 * chemin d'encodage, donc une seule garantie « aucune métadonnée » (le
 * canevas ne porte que des pixels).
 *
 * @param canvas - Canevas dessiné ; vidé (0 × 0) une fois l'encodage
 *   terminé, réussi ou non.
 * @param quality - Qualité JPEG, entre 0 et 1.
 * @returns Les octets du JPEG.
 * @throws {PhotoPreparationError} `undecodable` si l'encodage échoue (un
 *   appelant vidéo la traduit en `VideoPreparationError`).
 * @example
 * ```ts
 * const thumbnail = await encodeJpeg(canvas, 0.8);
 * ```
 */
export async function encodeJpeg(canvas: HTMLCanvasElement, quality: number): Promise<Uint8Array> {
  const blob = await new Promise<Blob | null>((resolve) => {
    canvas.toBlob(resolve, 'image/jpeg', quality);
  });
  // Le canevas est vidé : les pixels ne restent pas en mémoire plus que
  // nécessaire.
  canvas.width = 0;
  canvas.height = 0;
  if (blob === null) {
    throw new PhotoPreparationError('undecodable');
  }
  return new Uint8Array(await blob.arrayBuffer());
}

/**
 * Contrôle un fichier choisi puis le décode (taille, format réel, décodage).
 *
 * @param file - Fichier choisi.
 * @returns L'image décodée, à libérer par l'appelant (`release`).
 * @throws {PhotoPreparationError} `too_large`, `unsupported` ou
 *   `undecodable`.
 */
export async function decodeCheckedPhoto(file: Blob): Promise<DecodedImage> {
  if (file.size > MAX_MEDIA_BYTES) {
    throw new PhotoPreparationError('too_large');
  }
  // Seuls les premiers octets sont lus pour reconnaître le format : un fichier
  // refusé n'est jamais décodé.
  const head = new Uint8Array(await file.slice(0, IMAGE_SIGNATURE_BYTES).arrayBuffer());
  if (detectImageFormat(head) === null) {
    throw new PhotoPreparationError('unsupported');
  }
  return decodeImage(file);
}

/**
 * Contrôle et décode un fichier, puis en garde une copie réduite (orientation
 * appliquée, sans retouche) et libère aussitôt l'image décodée en entier.
 *
 * Pourquoi : les vignettes « Avant l'envoi » sont redessinées à chaque
 * retouche ; les tirer de cette copie évite de garder ou de redécoder la
 * photo entière (ADR 0033, suivi N5). Les mêmes contrôles de taille et de
 * format précèdent le décodage (`decodeCheckedPhoto`).
 *
 * @param file - Fichier choisi.
 * @param maxSide - Plus grand côté de la copie.
 * @returns La copie, dessinable comme une image décodée (sans `release` :
 *   un canevas est libéré avec sa dernière référence).
 * @throws {PhotoPreparationError} `too_large`, `unsupported` ou
 *   `undecodable`.
 */
export async function decodeReducedPhoto(
  file: Blob,
  maxSide: number,
): Promise<Pick<DecodedImage, 'source' | 'width' | 'height'>> {
  const image = await decodeCheckedPhoto(file);
  try {
    const reduced = renderEdited(image, NO_EDITS, maxSide);
    return { source: reduced, width: reduced.width, height: reduced.height };
  } finally {
    image.release();
  }
}

/**
 * Prépare une photo choisie par l'utilisateur : contrôle, décodage,
 * retouches éventuelles, redimensionnement, ré-encodage sans métadonnées,
 * miniature (tirée de la photo retouchée).
 *
 * @param file - Fichier choisi.
 * @param edits - Retouches de l'éditeur (aucune par défaut).
 * @returns La photo et sa miniature, prêtes à être chiffrées.
 * @throws {PhotoPreparationError} `too_large` (plus de 25 Mio),
 *   `unsupported` (ni JPEG, ni PNG, ni HEIC), `undecodable` (illisible par
 *   ce navigateur).
 * @example
 * ```ts
 * const { photo, thumbnail } = await preparePhoto(input.files[0]);
 * ```
 */
export async function preparePhoto(
  file: Blob,
  edits: PhotoEdits = NO_EDITS,
): Promise<PreparedPhoto> {
  // Retouches revalidées (règle 13) : des valeurs hors bornes donnent un
  // refus typé, jamais un canevas vide (relecture photos, N1).
  if (!photoEditsSchema.safeParse(edits).success) {
    throw new PhotoPreparationError('undecodable');
  }
  const image = await decodeCheckedPhoto(file);
  try {
    const photo = await encodeJpeg(renderEdited(image, edits, PHOTO_MAX_SIDE), PHOTO_QUALITY);
    const thumbnail = await encodeJpeg(
      renderEdited(image, edits, THUMBNAIL_MAX_SIDE),
      THUMBNAIL_QUALITY,
    );
    // Un JPEG de 2 048 px pèse quelques Mo : ce plafond n'est qu'une garde.
    if (photo.length > MAX_MEDIA_BYTES || thumbnail.length > MAX_MEDIA_BYTES) {
      throw new PhotoPreparationError('too_large');
    }
    return { photo, thumbnail };
  } finally {
    image.release();
  }
}
