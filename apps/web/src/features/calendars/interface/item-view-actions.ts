'use server';

/**
 * Action serveur « case vue » du destinataire (ADR 0038, D1).
 *
 * Appelée par la vue « Reçus » quand une photo ou une vidéo vient d'être
 * affichée. Protection CSRF native des actions serveur ; entrée revalidée par
 * Zod dans le cas d'usage (règle 13) ; compteur `item_view` par compte.
 *
 * Pourquoi `itemIds: unknown` : une action serveur est un point d'entrée HTTP
 * public, appelable avec n'importe quel corps ; seule la validation compte.
 * La réponse ne dit jamais quels identifiants la base a retenus (aucun
 * oracle) ; rien n'est journalisé (règle 5).
 */
import { markItemsSeen } from '../application/item-views';
import { createItemViewDependencies } from './composition';

/** Réponse de l'action, sans détail (codes fermés). */
export type MarkSeenActionResult = { readonly status: 'ok' } | { readonly status: 'error' };

/**
 * Marque des cases comme vues par le compte de la session.
 *
 * @param itemIds - Identifiants d'items (1 à 250, sans doublon).
 * @returns `ok`, ou `error` sans détail (la case redeviendra « à voir »).
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @throws {Error} toute erreur inattendue du compteur, propagée par
 *   `markItemsSeen` (bug, et non panne).
 * @example
 * ```ts
 * await markItemsSeenAction([itemId]);
 * ```
 */
export async function markItemsSeenAction(itemIds: unknown): Promise<MarkSeenActionResult> {
  const result = await markItemsSeen(await createItemViewDependencies(), itemIds);
  return result.outcome === 'done' ? { status: 'ok' } : { status: 'error' };
}
