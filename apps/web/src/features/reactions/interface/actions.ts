'use server';

/**
 * Actions serveur des réactions sur une photo reçue (ADR 0036) : réagir,
 * retirer sa réaction, relire la sienne, et, pour l'expéditeur, lire les
 * réactions reçues sur un calendrier.
 *
 * Protection CSRF native des actions serveur ; entrées revalidées par Zod
 * dans les cas d'usage (règle 13). Le contenu n'arrive jamais ici en clair
 * (règle 1) : deux scellés et une signature. Réponses en codes fermés, sans
 * détail (règle 5).
 */
import { readRequestContext } from '../../auth/interface/composition';
import type { StoredReaction } from '../application/ports';
import {
  listCalendarReactions,
  reactToItem,
  readMyReaction,
  removeItemReaction,
  type ReactionChangeOutcome,
} from '../application/reactions';
import { createReactionDependencies } from './composition';

/** Réponse d'une écriture, sans donnée sensible (codes fermés). */
export type ReactionActionResult =
  | { readonly status: 'ok' }
  | {
      readonly status: 'error';
      /** Motif, dans une liste fermée, traduit en message par le client. */
      readonly reason: Exclude<ReactionChangeOutcome['outcome'], 'done'>;
    };

/** Réponse d'une lecture : les réactions, ou un échec sans détail. */
export type ReactionReadResult<T> =
  { readonly status: 'ok'; readonly value: T } | { readonly status: 'error' };

/**
 * Traduit l'issue d'un cas d'usage en réponse d'action.
 *
 * @param result - Issue du cas d'usage.
 * @returns La réponse.
 */
function toActionResult(result: ReactionChangeOutcome): ReactionActionResult {
  return result.outcome === 'done' ? { status: 'ok' } : { status: 'error', reason: result.outcome };
}

/**
 * Enregistre ma réaction sur une photo.
 *
 * @param input - Voir `itemReactionInputSchema` (`@lueur/core`).
 * @returns `ok`, ou un motif de la liste fermée (`stale` : relire).
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @example
 * ```ts
 * await reactToItemAction(sealedReactionInput);
 * ```
 */
export async function reactToItemAction(input: unknown): Promise<ReactionActionResult> {
  return toActionResult(
    await reactToItem(await createReactionDependencies(), await readRequestContext(), input),
  );
}

/**
 * Retire ma réaction sur une photo.
 *
 * @param input - Voir `itemReactionDeletionInputSchema` (`@lueur/core`).
 * @returns `ok`, ou un motif de la liste fermée.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @example
 * ```ts
 * await removeItemReactionAction({ itemId, revision, signature });
 * ```
 */
export async function removeItemReactionAction(input: unknown): Promise<ReactionActionResult> {
  return toActionResult(
    await removeItemReaction(await createReactionDependencies(), await readRequestContext(), input),
  );
}

/**
 * Lit ma réaction sur une photo.
 *
 * @param itemId - Photo.
 * @returns Ma réaction (`null` si aucune), ou un échec sans détail.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @example
 * ```ts
 * const mine = await readMyReactionAction(itemId);
 * ```
 */
export async function readMyReactionAction(
  itemId: unknown,
): Promise<ReactionReadResult<StoredReaction | null>> {
  const result = await readMyReaction(await createReactionDependencies(), itemId);
  return result.outcome === 'found'
    ? { status: 'ok', value: result.reaction }
    : { status: 'error' };
}

/**
 * Lit les réactions reçues sur les photos d'un de mes calendriers.
 *
 * @param calendarId - Calendrier.
 * @returns Les réactions, ou un échec sans détail.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @example
 * ```ts
 * const received = await listCalendarReactionsAction(calendarId);
 * ```
 */
export async function listCalendarReactionsAction(
  calendarId: unknown,
): Promise<ReactionReadResult<readonly StoredReaction[]>> {
  const result = await listCalendarReactions(await createReactionDependencies(), calendarId);
  return result.outcome === 'listed'
    ? { status: 'ok', value: result.reactions }
    : { status: 'error' };
}
