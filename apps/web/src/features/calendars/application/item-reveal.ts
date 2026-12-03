/**
 * Livraison d'un fichier chiffré au navigateur (étape 6, ADR 0018, D4).
 *
 * Le navigateur ne détient pas son jeton (cookie `httpOnly`) et ne parle
 * jamais à Supabase (ADR 0009) : ce cas d'usage, appelé par la route
 * `GET /api/item-reveal/{item}/{part}`, demande l'URL signée à l'Edge
 * Function de révélation AVEC le jeton de la session, télécharge le fichier
 * par cette URL et le renvoie tel quel. L'URL signée ne quitte jamais le
 * serveur (règle 11) ; le serveur ne voit qu'un fichier chiffré (règle 1).
 *
 * Toute la décision (destinataire, date atteinte dans son fuseau effectif à
 * l'heure du serveur, gel définitif à la première livraison) est prise en
 * base, derrière l'Edge Function (règle 3). Ce cas d'usage ajoute : session
 * et étape MFA, validation Zod (règle 13) et compteur par IP `item_download`.
 */
import { maxPartEnvelopeBytes, mediaPartSchema, itemIdSchema } from '@lueur/core';
import { z } from 'zod';

import type { RequestContext } from '../../auth/application/ports';
import { consumeIpAttempt } from './download-limit';
import { requireCalendarSession, type CalendarRefusal } from './calendar-management';
import type { ItemDependencies } from './item-ports';

/** Adresse d'un fichier à révéler, tirée du chemin de la route. */
const revealTargetSchema = z
  .object({
    itemId: itemIdSchema,
    part: mediaPartSchema,
  })
  .strict();

/** Fichier chiffré livré : flux et taille annoncée. */
export interface DeliveredEnvelope {
  /** Octets chiffrés, relayés sans être lus ni gardés en mémoire. */
  readonly body: ReadableStream<Uint8Array>;
  /** Taille annoncée par le stockage, bornée par `maxPartEnvelopeBytes(part)`. */
  readonly size: number;
}

/**
 * Issue d'une demande de livraison :
 * - `delivered` : fichier chiffré à renvoyer tel quel ;
 * - `not_found` : tout refus d'accès (pas destinataire, pas encore ouvert,
 *   inexistant, autre compte), sans distinction ;
 * - `rejected` : adresse mal formée ;
 * - `forbidden` : appareil non vérifié ou session révoquée, ou étape MFA
 *   refusée par la base (`authorize_item_delivery`, 42501) ;
 * - `throttled` : compteur par IP ou par compte épuisé.
 */
export type RevealOutcome =
  | { readonly outcome: 'delivered'; readonly envelope: DeliveredEnvelope }
  | { readonly outcome: 'not_found' | 'rejected' | 'forbidden' | 'throttled' }
  | CalendarRefusal;

/** Réponse de l'Edge Function, vue par le serveur web. */
export type RevealGrant =
  | { readonly outcome: 'granted'; readonly signedPath: string }
  | {
      readonly outcome:
        'not_found' | 'forbidden' | 'throttled' | 'rejected' | 'unauthorized' | 'failed';
    };

/** Port : l'Edge Function de révélation et le téléchargement par URL signée. */
export interface ItemRevealer {
  /**
   * Demande l'URL signée à l'Edge Function, au nom de la session.
   *
   * @param itemId - Item.
   * @param part - Fichier voulu.
   * @returns Le chemin signé relatif, ou un refus fermé.
   */
  requestSignedPath(itemId: string, part: 'photo' | 'thumbnail'): Promise<RevealGrant>;
  /**
   * Télécharge le fichier par le chemin signé, préfixé par l'adresse de
   * Supabase de la configuration (jamais un hôte reçu).
   *
   * @param signedPath - Chemin relatif reçu de l'Edge Function.
   * @param maxBytes - Taille maximale acceptée.
   * @returns Le fichier, ou `null` (absent, trop grand, panne).
   */
  download(signedPath: string, maxBytes: number): Promise<DeliveredEnvelope | null>;
}

/** Dépendances de la livraison. */
export interface RevealDependencies extends Pick<ItemDependencies, 'auth'> {
  /** Edge Function de révélation et téléchargement par URL signée. */
  readonly revealer: ItemRevealer;
}

/**
 * Livre un fichier chiffré d'un item au navigateur.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête (compteur `item_download`).
 * @param target - `{ itemId, part }` tirés du chemin (revalidés par Zod).
 * @returns L'issue, sans détail. `unavailable` couvre toute panne (compteur,
 *   Edge Function, stockage) ; `not_signed_in` aussi une session fermée
 *   entre la vérification et l'appel à l'Edge Function.
 * @throws {Error} toute erreur inattendue du compteur par IP, propagée par
 *   `consumeIpAttempt` (seule `AttemptLimiterError` y devient `unavailable`).
 * @example
 * ```ts
 * const result = await revealItemMedia(await createRevealDependencies(), context, await params);
 * ```
 */
export async function revealItemMedia(
  dependencies: RevealDependencies,
  context: RequestContext,
  target: unknown,
): Promise<RevealOutcome> {
  const authorization = await requireCalendarSession(dependencies);
  if (!('session' in authorization)) {
    return authorization;
  }
  const parsed = revealTargetSchema.safeParse(target);
  if (!parsed.success) {
    return { outcome: 'rejected' };
  }
  const ipCheck = await consumeIpAttempt(dependencies, context, 'item_download');
  if (ipCheck !== 'allowed') {
    return { outcome: ipCheck };
  }
  const grant = await dependencies.revealer.requestSignedPath(parsed.data.itemId, parsed.data.part);
  switch (grant.outcome) {
    case 'granted':
      break;
    case 'unauthorized':
      // Jeton refusé par l'Edge Function alors que la session vient d'être
      // vérifiée : session fermée entre-temps.
      return { outcome: 'not_signed_in' };
    case 'failed':
      return { outcome: 'unavailable' };
    default:
      return { outcome: grant.outcome };
  }
  // Plafond du rôle : le fichier principal peut être une vidéo (ADR 0037) ;
  // le navigateur vérifie ensuite la borne du type signé.
  const envelope = await dependencies.revealer.download(
    grant.signedPath,
    maxPartEnvelopeBytes(parsed.data.part),
  );
  return envelope === null ? { outcome: 'unavailable' } : { outcome: 'delivered', envelope };
}
