'use client';

/**
 * Envoi d'UNE photo, ou d'une vidéo courte (ADR 0037, D4), par son
 * propriétaire (étape 5c-2, ADR 0017), extrait de l'ancienne liste des
 * photos pour l'édition d'un jour (ADR 0026, D4) : le parcours est
 * EXACTEMENT le même, fichier par fichier. Les noms (`sendPhoto`,
 * `PhotoOutcome`…) datent d'avant les vidéos et valent pour les deux.
 *
 * Entièrement dans le navigateur jusqu'au chiffrement :
 * 1. préparation : pour une photo (`preparePhoto`), format réel, retouches
 *    de l'éditeur revalidées puis appliquées (ADR 0033), 2 048 px, JPEG sans
 *    EXIF ; pour une vidéo courte (`prepareVideoFile`, ADR 0037), format
 *    réel, 30 s et 50 Mio au plus, métadonnées neutralisées sans réencodage,
 *    miniature tirée de la vidéo. Le type est reconnu à la signature du
 *    fichier, jamais à son extension ;
 * 2. chiffrement et accès de chaque membre (`sealPhoto`), avec les clés du
 *    coffre local, effacées aussitôt ; refus si la clé d'un destinataire a
 *    changé (ADR 0016, D4) ;
 * 3. création de l'item en attente, ou remplacement (action serveur) ;
 * 4. dépôt des deux fichiers chiffrés par la route de notre origine ;
 * 5. confirmation (action serveur) : l'item est prêt.
 *
 * Le serveur ne voit que des fichiers chiffrés, des empreintes, des tailles,
 * des clés enveloppées et des signatures (règle 1). Plusieurs photos d'un
 * même jour sont envoyées l'une après l'autre par l'appelant
 * (`sendInOrder`) : chacune reste un item, avec ses propres clés et
 * signatures (ADR 0026, D4).
 */
import { generateUuidV7, NO_EDITS, type MediaType, type PhotoEdits } from '@lueur/core';

import type { OwnedItem } from '../../../application/item-ports';
import {
  confirmItemUploadAction,
  createItemAction,
  replaceItemAction,
  type ItemActionResult,
} from '../../item-actions';
import { sealPhoto, type SealedPhoto } from '../../item-sealing';
import type { TitleRecipient } from '../../title-copies';
import { PhotoPreparationError, preparePhoto, type PreparedPhoto } from '../image-processing';
import {
  GENERIC_ERROR,
  itemErrorMessage,
  KEYS_UNAVAILABLE,
  PHOTO_REJECTION_MESSAGES,
  VIDEO_REJECTION_MESSAGES,
} from '../messages';
import { OwnerKeysUnavailableError, sharedItemRevisionMemory, withOwnerKeys } from '../owner-keys';
import { isVideoFile, prepareVideoFile, VideoPreparationError } from '../video-processing';

/** Issue de l'envoi d'une photo ou d'une vidéo. */
export type PhotoOutcome = ItemActionResult | 'blocked' | 'upload_failed';

/** Message d'un envoi bloqué par la clé d'un destinataire. */
export const SEAL_BLOCKED =
  'La clé d’un destinataire a changé ou est illisible : vérifiez-le de nouveau, ou retirez-le, avant d’envoyer une photo.';

/** Étape en cours, pour l'affichage de la progression. */
export type SendingStep = 'preparing' | 'sealing' | 'uploading';

/** Cible d'un envoi : nouvel item (avec sa date) ou item remplacé. */
export type PhotoTarget =
  | { readonly kind: 'create'; readonly revealLocal: string }
  | { readonly kind: 'replace'; readonly item: OwnedItem };

/** Contexte d'un envoi. */
export interface PhotoSendingContext {
  /** Compte de la session : expéditeur et clé du coffre local. */
  readonly ownerId: string;
  /** Calendrier de la photo. */
  readonly calendarId: string;
  /**
   * Destinataires actuels à qui sceller, ou `null` si l'un d'eux ne peut pas
   * recevoir de copie (clé changée, clés illisibles, état en cours de calcul).
   */
  readonly sealRecipients: () => readonly TitleRecipient[] | null;
  /** Étape en cours (affichage seulement). */
  readonly onStep?: (step: SendingStep) => void;
}

/**
 * Dépose un fichier chiffré par la route de notre origine.
 *
 * @param itemId - Item.
 * @param revision - Révision.
 * @param part - Rôle du fichier.
 * @param envelope - Fichier chiffré.
 * @returns `true` si le fichier est en place (déposé, ou déjà présent après
 *   une reprise : un fichier n'est jamais remplacé, et la confirmation
 *   vérifiera sa taille).
 */
async function uploadEnvelope(
  itemId: string,
  revision: number,
  part: 'photo' | 'thumbnail',
  envelope: Uint8Array,
): Promise<boolean> {
  let response: Response;
  try {
    response = await fetch(`/api/item-media/${itemId}/${String(revision)}/${part}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      // Blob : type de corps accepté partout, sans copie du contenu en texte.
      body: new Blob([envelope as Uint8Array<ArrayBuffer>], { type: 'application/octet-stream' }),
      credentials: 'same-origin',
      cache: 'no-store',
    });
  } catch {
    // Coupure réseau : même issue qu'un dépôt refusé (« envoi inachevé »).
    return false;
  }
  return response.status === 204 || response.status === 409;
}

/**
 * Prépare le fichier choisi selon son type réel.
 *
 * Pourquoi la signature binaire et non `looksLikeVideo` : le type annoncé et
 * l'extension se falsifient ; seul ce contrôle décide du parcours, et donc du
 * type de média qui sera signé.
 *
 * @param file - Fichier choisi.
 * @param edits - Retouches de l'éditeur (photos seulement : une vidéo n'est
 *   jamais réencodée, ADR 0037).
 * @returns Le type de média, le fichier principal et la miniature.
 * @throws {PhotoPreparationError} si une photo est refusée.
 * @throws {VideoPreparationError} si une vidéo est refusée.
 */
async function prepareMedia(
  file: File,
  edits: PhotoEdits,
): Promise<{ readonly mediaType: MediaType; readonly prepared: PreparedPhoto }> {
  if (await isVideoFile(file)) {
    return { mediaType: 'video', prepared: await prepareVideoFile(file) };
  }
  return { mediaType: 'photo', prepared: await preparePhoto(file, edits) };
}

/**
 * Chiffre puis envoie une photo ou une vidéo courte : création (révision 1)
 * ou remplacement.
 *
 * @param context - Compte, calendrier, destinataires, suivi des étapes.
 * @param file - Fichier choisi.
 * @param target - Nouvel item (avec sa date) ou item remplacé.
 * @param edits - Retouches de l'éditeur, appliquées avant chiffrement à une
 *   photo ; ignorées pour une vidéo, jamais réencodée (ADR 0037).
 * @returns L'issue (`ok`, un refus fermé du serveur, `blocked` ou
 *   `upload_failed`).
 * @throws {PhotoPreparationError} si la photo est refusée avant tout envoi.
 * @throws {VideoPreparationError} si la vidéo est refusée avant tout envoi.
 * @throws {OwnerKeysUnavailableError} si le coffre n'a pas de clés actives.
 * @example
 * ```ts
 * await sendPhoto(context, file, { kind: 'create', revealLocal: '2026-12-24T08:00:00' });
 * ```
 */
export async function sendPhoto(
  context: PhotoSendingContext,
  file: File,
  target: PhotoTarget,
  edits: PhotoEdits = NO_EDITS,
): Promise<PhotoOutcome> {
  const { ownerId, calendarId, onStep } = context;
  const recipients = context.sealRecipients();
  if (recipients === null) {
    return 'blocked';
  }
  onStep?.('preparing');
  const { mediaType, prepared } = await prepareMedia(file, edits);
  onStep?.('sealing');
  const revision = target.kind === 'create' ? 1 : target.item.revision + 1;
  // Au remplacement, la date reprise est celle de la liste du serveur, sans
  // revérifier l'ancienne signature : limite assumée (relecture 5c-2, N4).
  const revealLocal = target.kind === 'create' ? target.revealLocal : target.item.revealLocal;
  const { itemId, sealed } = await withOwnerKeys(ownerId, (crypto, keys) => {
    // Aléa de libsodium (règle 2) ; l'identifiant est signé avec l'item.
    const id =
      target.kind === 'create'
        ? generateUuidV7((bytes) => {
            bytes.set(crypto.randomBytes(bytes.length));
          })
        : target.item.id;
    try {
      const result: { itemId: string; sealed: SealedPhoto } = {
        itemId: id,
        sealed: sealPhoto(crypto, {
          calendarId,
          itemId: id,
          revision,
          ownerId,
          revealLocal,
          // Signé avec l'item : le destinataire choisit image ou lecteur
          // vidéo d'après ce type authentifié (ADR 0037, relecture N7).
          mediaType,
          photo: prepared.photo,
          thumbnail: prepared.thumbnail,
          ownerKeys: keys,
          recipients,
        }),
      };
      return result;
    } finally {
      // Les octets en clair ne servent plus, même après un échec
      // (relecture 5c-2, N5).
      crypto.wipe(prepared.photo);
      crypto.wipe(prepared.thumbnail);
    }
  });
  onStep?.('uploading');
  const created =
    target.kind === 'create'
      ? await createItemAction({
          calendarId,
          itemId,
          revealLocal,
          ...sealed.media,
        })
      : await replaceItemAction({ itemId, revision, ...sealed.media });
  if (created.status !== 'ok') {
    return created;
  }
  // Un fichier à la fois (la route n'accorde que 2 places par compte) ; la
  // miniature n'est pas envoyée si la photo a échoué.
  const uploaded =
    (await uploadEnvelope(itemId, revision, 'photo', sealed.photoEnvelope)) &&
    (await uploadEnvelope(itemId, revision, 'thumbnail', sealed.thumbnailEnvelope));
  if (!uploaded) {
    return 'upload_failed';
  }
  const confirmed = await confirmItemUploadAction({ itemId, revision });
  if (confirmed.status === 'ok') {
    sharedItemRevisionMemory().remember(ownerId, itemId, revision);
  }
  return confirmed;
}

/**
 * Message d'une issue refusée.
 *
 * @param outcome - Issue autre que `ok`.
 * @returns Le message, sans détail technique (règle 5).
 */
export function photoOutcomeMessage(outcome: Exclude<PhotoOutcome, { status: 'ok' }>): string {
  if (outcome === 'blocked') {
    return SEAL_BLOCKED;
  }
  if (outcome === 'upload_failed') {
    return itemErrorMessage('incomplete');
  }
  return itemErrorMessage(outcome.reason);
}

/**
 * Message d'une erreur levée pendant un envoi (préparation, coffre).
 *
 * @param caught - Erreur levée.
 * @returns Le message, sans détail technique.
 */
export function photoErrorMessage(caught: unknown): string {
  if (caught instanceof PhotoPreparationError) {
    return PHOTO_REJECTION_MESSAGES[caught.reason];
  }
  if (caught instanceof VideoPreparationError) {
    return VIDEO_REJECTION_MESSAGES[caught.reason];
  }
  if (caught instanceof OwnerKeysUnavailableError) {
    return KEYS_UNAVAILABLE;
  }
  return GENERIC_ERROR;
}
