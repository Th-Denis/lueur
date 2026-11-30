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
 * 4. redessin dans un canevas, réduit à 2 048 px sur le plus grand côté, et
 *    miniature de 480 px ;
 * 5. ré-encodage en JPEG.
 *
 * Pourquoi le ré-encodage suffit à retirer les EXIF (localisation, appareil,
 * date) : le canevas ne contient que des pixels ; le JPEG produit n'a aucune
 * métadonnée de l'original. Rien n'est envoyé au serveur avant le
 * chiffrement (règle 1).
 *
 * Limite assumée : le HEIC n'est décodé que par les navigateurs qui le
 * savent (Safari) ; ailleurs, l'utilisateur est invité à convertir la photo.
 * Aucune dépendance n'est ajoutée pour cela (règle 9).
 */
import { detectImageFormat, fitWithin, IMAGE_SIGNATURE_BYTES, MAX_MEDIA_BYTES } from '@lueur/core';

/** Plus grand côté de la photo envoyée (specs). */
export const PHOTO_MAX_SIDE = 2048;
/** Plus grand côté de la miniature. */
export const THUMBNAIL_MAX_SIDE = 480;
/** Qualité JPEG de la photo : bon compromis taille / fidélité. */
const PHOTO_QUALITY = 0.86;
/** Qualité JPEG de la miniature. */
const THUMBNAIL_QUALITY = 0.8;

/** Photo prête à être chiffrée. */
export interface PreparedPhoto {
  /** JPEG ré-encodé, sans métadonnées. */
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
interface DecodedImage {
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
 * Redessine une image à la taille voulue et l'encode en JPEG.
 *
 * @param image - Image décodée.
 * @param maxSide - Plus grand côté.
 * @param quality - Qualité JPEG.
 * @returns Les octets du JPEG.
 * @throws {PhotoPreparationError} `undecodable` si l'encodage échoue.
 */
async function encodeJpeg(
  image: DecodedImage,
  maxSide: number,
  quality: number,
): Promise<Uint8Array> {
  const size = fitWithin({ width: image.width, height: image.height }, maxSide);
  const canvas = document.createElement('canvas');
  canvas.width = size.width;
  canvas.height = size.height;
  const context = canvas.getContext('2d');
  if (context === null) {
    throw new PhotoPreparationError('undecodable');
  }
  // Fond blanc : un PNG transparent deviendrait noir en JPEG.
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, size.width, size.height);
  context.imageSmoothingQuality = 'high';
  context.drawImage(image.source, 0, 0, size.width, size.height);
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
 * Prépare une photo choisie par l'utilisateur : contrôle, décodage,
 * redimensionnement, ré-encodage sans métadonnées, miniature.
 *
 * @param file - Fichier choisi.
 * @returns La photo et sa miniature, prêtes à être chiffrées.
 * @throws {PhotoPreparationError} `too_large` (plus de 25 Mio),
 *   `unsupported` (ni JPEG, ni PNG, ni HEIC), `undecodable` (illisible par
 *   ce navigateur).
 * @example
 * ```ts
 * const { photo, thumbnail } = await preparePhoto(input.files[0]);
 * ```
 */
export async function preparePhoto(file: Blob): Promise<PreparedPhoto> {
  if (file.size > MAX_MEDIA_BYTES) {
    throw new PhotoPreparationError('too_large');
  }
  // Seuls les premiers octets sont lus pour reconnaître le format : un fichier
  // refusé n'est jamais décodé.
  const head = new Uint8Array(await file.slice(0, IMAGE_SIGNATURE_BYTES).arrayBuffer());
  if (detectImageFormat(head) === null) {
    throw new PhotoPreparationError('unsupported');
  }
  const image = await decodeImage(file);
  try {
    const photo = await encodeJpeg(image, PHOTO_MAX_SIDE, PHOTO_QUALITY);
    const thumbnail = await encodeJpeg(image, THUMBNAIL_MAX_SIDE, THUMBNAIL_QUALITY);
    // Un JPEG de 2 048 px pèse quelques Mo : ce plafond n'est qu'une garde.
    if (photo.length > MAX_MEDIA_BYTES || thumbnail.length > MAX_MEDIA_BYTES) {
      throw new PhotoPreparationError('too_large');
    }
    return { photo, thumbnail };
  } finally {
    image.release();
  }
}
