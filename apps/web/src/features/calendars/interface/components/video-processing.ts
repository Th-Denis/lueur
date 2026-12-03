'use client';

/**
 * Préparation d'une vidéo courte dans le navigateur, avant tout chiffrement
 * (ADR 0037, D2 et D4) :
 *
 * 1. taille avant lecture : 50 Mio au plus (`MAX_VIDEO_MEDIA_BYTES`) ;
 * 2. format RÉEL (MP4 ou MOV) reconnu à la signature binaire, jamais à
 *    l'extension ni au type annoncé (`detectVideoFormat`) ;
 * 3. durée (30 s au plus) et neutralisation des métadonnées, sans
 *    réencodage, par `prepareVideo` (`@lueur/core`), exécuté dans un Web
 *    Worker pour ne jamais figer la page ;
 * 4. miniature : une image tirée de la vidéo NETTOYÉE (ce qui est montré est
 *    ce qui part), dessinée dans un canevas, réduite à 480 px et ré-encodée
 *    en JPEG, donc sans métadonnées.
 *
 * Rien n'est envoyé au serveur avant le chiffrement (règle 1). Aucune
 * dépendance (règle 9) : ni recompression, ni lecteur tiers.
 */
import {
  detectVideoFormat,
  fitWithin,
  MAX_MEDIA_BYTES,
  MAX_VIDEO_MEDIA_BYTES,
  VIDEO_SIGNATURE_BYTES,
} from '@lueur/core';

import type { VideoWorkerResponse } from '../video-preparation.worker';
import { encodeJpeg, THUMBNAIL_MAX_SIDE, type PreparedPhoto } from './image-processing';

/** Qualité JPEG de la miniature d'une vidéo (comme celle d'une photo). */
const THUMBNAIL_QUALITY = 0.8;

/** Instant de la vidéo tiré en miniature, en secondes (au plus). */
const THUMBNAIL_TIME_SECONDS = 0.5;

/**
 * Délai maximal d'une étape de lecture de la vidéo (métadonnées, image) :
 * au-delà, le navigateur ne sait pas la lire.
 */
const DECODE_TIMEOUT_MS = 15_000;

/**
 * Délai maximal de la préparation dans le Worker. Le travail est borné par
 * la taille du fichier (quelques secondes au plus sur un téléphone) ; au-delà,
 * le Worker est arrêté et l'envoi refusé (relecture de l'interface, N1).
 */
const WORKER_TIMEOUT_MS = 30_000;

/**
 * Type annoncé au navigateur pour une vidéo déchiffrée ou préparée. Pourquoi
 * `video/mp4` aussi pour un MOV : les MOV des téléphones sont des fichiers
 * ISO BMFF que Chrome et Firefox ne lisent que sous ce type, et Safari lit
 * les deux.
 */
export const VIDEO_BLOB_TYPE = 'video/mp4';

/** Motif d'un refus, traduit en message par le composant. */
export type VideoPreparationRejection =
  'too_large' | 'too_long' | 'unsupported' | 'malformed' | 'undecodable';

/** Erreur levée quand une vidéo ne peut pas être préparée. */
export class VideoPreparationError extends Error {
  /** Motif, dans une liste fermée. */
  public readonly reason: VideoPreparationRejection;

  /**
   * @param reason - Motif du refus.
   */
  public constructor(reason: VideoPreparationRejection) {
    super('Vidéo refusée.');
    this.name = 'VideoPreparationError';
    this.reason = reason;
  }
}

/**
 * Indication d'affichage seulement : le fichier se présente-t-il comme une
 * vidéo (type annoncé ou extension) ? Sert à la liste « Avant l'envoi »
 * (pas de retouche, vignette « vidéo ») ; le contrôle réel, binaire, a lieu
 * à l'envoi (`isVideoFile`, `prepareVideoFile`).
 *
 * @param file - Fichier choisi.
 * @returns `true` si le fichier se dit vidéo.
 * @example
 * ```ts
 * const canEdit = !looksLikeVideo(file);
 * ```
 */
export function looksLikeVideo(file: File): boolean {
  return file.type.startsWith('video/') || /\.(?:mp4|m4v|mov)$/iu.test(file.name);
}

/**
 * Dit si un fichier choisi est une vidéo MP4 ou MOV, d'après ses seuls
 * premiers octets.
 *
 * @param file - Fichier choisi.
 * @returns `true` pour une vidéo reconnue.
 * @example
 * ```ts
 * const send = (await isVideoFile(file)) ? 'video' : 'photo';
 * ```
 */
export async function isVideoFile(file: Blob): Promise<boolean> {
  const head = new Uint8Array(await file.slice(0, VIDEO_SIGNATURE_BYTES).arrayBuffer());
  return detectVideoFormat(head) !== null;
}

/**
 * Exécute `prepareVideo` dans un Web Worker.
 *
 * @param bytes - Octets du fichier choisi, transférés au Worker (le tableau
 *   devient inutilisable ici).
 * @returns La réponse du Worker ; `failed` si le Worker échoue.
 */
function prepareInWorker(bytes: Uint8Array): Promise<VideoWorkerResponse> {
  return new Promise((resolve) => {
    // `new URL(…, import.meta.url)` : forme reconnue par le bundler de Next.js,
    // qui émet le Worker comme un fichier de notre origine (`worker-src 'self'`).
    const worker = new Worker(new URL('../video-preparation.worker.ts', import.meta.url), {
      type: 'module',
    });
    // Une seule issue : réponse, erreur, réponse illisible ou délai dépassé ;
    // le Worker est toujours arrêté.
    let settled = false;
    const finish = (response: VideoWorkerResponse): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      worker.terminate();
      resolve(response);
    };
    const timer = setTimeout(() => {
      finish({ status: 'failed' });
    }, WORKER_TIMEOUT_MS);
    worker.onmessage = (event: MessageEvent<VideoWorkerResponse>) => {
      finish(event.data);
    };
    worker.onerror = () => {
      finish({ status: 'failed' });
    };
    worker.onmessageerror = () => {
      finish({ status: 'failed' });
    };
    worker.postMessage({ bytes }, [bytes.buffer]);
  });
}

/**
 * Attend un évènement d'un élément `<video>`, ou échoue sur une erreur de
 * lecture ou au bout du délai.
 *
 * @param video - Élément vidéo.
 * @param name - Évènement attendu.
 * @returns Une promesse résolue à l'évènement.
 * @throws {VideoPreparationError} `undecodable` sur erreur ou délai dépassé.
 */
function waitForVideo(video: HTMLVideoElement, name: 'loadedmetadata' | 'seeked'): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      clearTimeout(timer);
      video.removeEventListener(name, onDone);
      video.removeEventListener('error', onError);
    };
    const onDone = (): void => {
      cleanup();
      resolve();
    };
    const onError = (): void => {
      cleanup();
      reject(new VideoPreparationError('undecodable'));
    };
    const timer = setTimeout(onError, DECODE_TIMEOUT_MS);
    video.addEventListener(name, onDone);
    video.addEventListener('error', onError);
  });
}

/**
 * Tire la miniature d'une vidéo préparée : une image vers 0,5 s, réduite à
 * 480 px et encodée en JPEG.
 *
 * Pourquoi « chercher » un instant plutôt que lire : une recherche force le
 * décodage d'une image, y compris sur iOS où une vidéo non lue ne charge
 * parfois que ses métadonnées.
 *
 * @param video - Octets de la vidéo nettoyée.
 * @returns Les octets du JPEG.
 * @throws {VideoPreparationError} `undecodable` si le navigateur ne sait pas
 *   lire la vidéo (HEVC hors Safari, par exemple).
 */
async function extractThumbnail(video: Uint8Array): Promise<Uint8Array> {
  const url = URL.createObjectURL(
    new Blob([video as Uint8Array<ArrayBuffer>], { type: VIDEO_BLOB_TYPE }),
  );
  const element = document.createElement('video');
  element.muted = true;
  element.playsInline = true;
  element.preload = 'auto';
  try {
    const metadata = waitForVideo(element, 'loadedmetadata');
    element.src = url;
    await metadata;
    if (element.videoWidth < 1 || element.videoHeight < 1) {
      throw new VideoPreparationError('undecodable');
    }
    const duration = Number.isFinite(element.duration) ? element.duration : 0;
    const seeked = waitForVideo(element, 'seeked');
    // Un instant strictement positif : une recherche à 0 ne déclenche pas
    // toujours `seeked`.
    element.currentTime = Math.max(0.001, Math.min(THUMBNAIL_TIME_SECONDS, duration / 2));
    await seeked;
    const size = fitWithin(
      { width: element.videoWidth, height: element.videoHeight },
      THUMBNAIL_MAX_SIDE,
    );
    const canvas = document.createElement('canvas');
    canvas.width = size.width;
    canvas.height = size.height;
    const context = canvas.getContext('2d');
    if (context === null) {
      throw new VideoPreparationError('undecodable');
    }
    context.drawImage(element, 0, 0, size.width, size.height);
    try {
      return await encodeJpeg(canvas, THUMBNAIL_QUALITY);
    } catch {
      throw new VideoPreparationError('undecodable');
    }
  } finally {
    // Le lecteur lâche la vidéo, puis l'URL est révoquée.
    element.removeAttribute('src');
    element.load();
    URL.revokeObjectURL(url);
  }
}

/**
 * Prépare une vidéo choisie : contrôles, métadonnées neutralisées (Worker),
 * miniature.
 *
 * @param file - Fichier choisi.
 * @returns La vidéo nettoyée (champ `photo` : le fichier principal de
 *   l'item) et sa miniature, prêtes à être chiffrées.
 * @throws {VideoPreparationError} `too_large`, `too_long`, `unsupported`,
 *   `malformed` ou `undecodable`.
 * @example
 * ```ts
 * const { photo: video, thumbnail } = await prepareVideoFile(file);
 * ```
 */
export async function prepareVideoFile(file: Blob): Promise<PreparedPhoto> {
  // Refus avant toute lecture du contenu.
  if (file.size > MAX_VIDEO_MEDIA_BYTES) {
    throw new VideoPreparationError('too_large');
  }
  if (!(await isVideoFile(file))) {
    throw new VideoPreparationError('unsupported');
  }
  const response = await prepareInWorker(new Uint8Array(await file.arrayBuffer()));
  // Worker en panne, réponse illisible ou délai de 30 s dépassé : refus
  // fermé, présenté comme un fichier abîmé, sans détail (règle 5).
  if (response.status === 'failed') {
    throw new VideoPreparationError('malformed');
  }
  if (response.status === 'rejected') {
    throw new VideoPreparationError(
      response.reason === 'unsupported_format' ? 'unsupported' : response.reason,
    );
  }
  try {
    const thumbnail = await extractThumbnail(response.bytes);
    // Une miniature de 480 px pèse quelques dizaines de Ko : simple garde.
    if (thumbnail.length > MAX_MEDIA_BYTES) {
      thumbnail.fill(0);
      throw new VideoPreparationError('undecodable');
    }
    return { photo: response.bytes, thumbnail };
  } catch (caught) {
    // La vidéo en clair ne sert plus : effacée avant de rendre l'erreur
    // (relecture de l'interface, N2 ; comme les photos, relecture 5c-2, N5).
    response.bytes.fill(0);
    throw caught;
  }
}
