/**
 * Web Worker de préparation d'une vidéo (ADR 0037, D2 et D4).
 *
 * Pourquoi un Worker (2e passe de la relecture de sécurité vidéos, N2) :
 * `prepareVideo` parcourt un fichier de 50 Mio au plus ; même borné par la
 * taille du fichier, ce travail ne doit jamais figer la page. Le Worker reçoit
 * les octets du fichier choisi, renvoie la copie nettoyée (métadonnées
 * neutralisées, sans réencodage) ou un motif de refus, et ne voit rien d'autre :
 * ni clé, ni réseau, ni stockage.
 *
 * Les octets voyagent par transfert (`postMessage` avec liste de transfert) :
 * aucune copie de plus de la vidéo en mémoire.
 *
 * La page (`prepareInWorker`, `components/video-processing.ts`) arrête le
 * Worker après sa réponse ou au bout de 30 s ; une demande mal formée ou une
 * erreur inattendue donnent un refus sans détail (règle 5).
 */
import { MAX_VIDEO_MEDIA_BYTES, prepareVideo, type VideoRejection } from '@lueur/core';
import { z } from 'zod';

/**
 * Demande reçue de la page, validée avant usage (règle 13) : un tableau
 * d'octets d'au plus 50 Mio.
 */
const requestSchema = z
  .object({
    bytes: z.instanceof(Uint8Array).refine((bytes) => bytes.length <= MAX_VIDEO_MEDIA_BYTES),
  })
  .strict();

/**
 * Réponse du Worker : vidéo nettoyée et sa durée, refus motivé par
 * `prepareVideo` (liste fermée), ou échec sans détail (demande invalide).
 */
export type VideoWorkerResponse =
  | { readonly status: 'prepared'; readonly bytes: Uint8Array; readonly durationSeconds: number }
  | { readonly status: 'rejected'; readonly reason: VideoRejection }
  | { readonly status: 'failed' };

/**
 * Envoie la réponse à la page, en transférant les octets d'une vidéo prête.
 *
 * @param response - Réponse.
 */
function reply(response: VideoWorkerResponse): void {
  const transfer = response.status === 'prepared' ? [response.bytes.buffer] : [];
  (self as unknown as Worker).postMessage(response, transfer as Transferable[]);
}

/**
 * Vrai si le message vient de la page qui a créé ce Worker.
 *
 * Pourquoi : un Worker dédié ne reçoit que les messages de sa page, dont
 * l'événement porte une origine vide (canal implicite) ; on refuse tout de même
 * explicitement toute autre origine que la nôtre, par défense en profondeur
 * (alerte CodeQL `js/missing-origin-check`, comme `key-generation.worker.ts`).
 *
 * @param event - Message reçu.
 * @returns `true` si l'origine est acceptable.
 */
function isFromOwnerPage(event: MessageEvent<unknown>): boolean {
  return event.origin === '' || event.origin === self.location.origin;
}

// Une seule demande par Worker : la page en crée un par vidéo et l'arrête
// après la réponse. Le message est traité comme `unknown` jusqu'à sa
// validation par `requestSchema`.
self.onmessage = (event: MessageEvent<unknown>) => {
  // Message d'une autre origine : ignoré, sans réponse.
  if (!isFromOwnerPage(event)) {
    return;
  }
  const request = requestSchema.safeParse(event.data);
  if (!request.success) {
    reply({ status: 'failed' });
    return;
  }
  let prepared: ReturnType<typeof prepareVideo>;
  try {
    prepared = prepareVideo(request.data.bytes);
  } catch {
    // Erreur inattendue : refus fermé, sans détail (règle 5).
    prepared = { ok: false, reason: 'malformed' };
  } finally {
    // La source reçue n'est plus utile, quelle que soit l'issue : effacée,
    // elle ne garde pas les métadonnées d'origine en mémoire.
    request.data.bytes.fill(0);
  }
  if (prepared.ok) {
    reply({
      status: 'prepared',
      bytes: prepared.bytes,
      durationSeconds: prepared.durationSeconds,
    });
  } else {
    reply({ status: 'rejected', reason: prepared.reason });
  }
};
