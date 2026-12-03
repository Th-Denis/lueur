/**
 * Cas d'usage des réactions sur une photo reçue (ADR 0036).
 *
 * - `reactToItem` et `removeItemReaction` : appelés par des actions serveur,
 *   donc appelables par POST sans afficher la page. D'où, ici : session et
 *   étape MFA, validation Zod (règle 13), compteur par IP `calendar_change`
 *   AVANT l'écriture (ADR 0036, D3). La base décide du reste : appareil
 *   vérifié, case ouverte pour l'auteur (`can_access_item`), auteur
 *   différent de l'expéditeur, révision suivante exacte.
 * - `readMyReaction` et `listCalendarReactions` : lectures sous RLS.
 *
 * Le contenu n'arrive jamais ici en clair (règle 1) ; rien n'est journalisé
 * avec un identifiant (règle 5).
 */
import {
  calendarIdSchema,
  itemIdSchema,
  itemReactionDeletionInputSchema,
  itemReactionInputSchema,
} from '@lueur/core';

import type { RequestContext } from '../../auth/application/ports';
import {
  consumeCalendarAttempt,
  requireCalendarSession,
  type CalendarRefusal,
} from '../../calendars/application/calendar-management';
import type { ReactionDependencies, ReactionWriteResult, StoredReaction } from './ports';

/** Issue d'une écriture, telle que le client la voit. */
export type ReactionChangeOutcome =
  | { readonly outcome: 'done' }
  | { readonly outcome: 'invalid_input' | 'throttled' }
  | { readonly outcome: Exclude<ReactionWriteResult, 'done' | 'failed' | 'invalid_input'> }
  | CalendarRefusal;

/**
 * Enregistre ma réaction sur une photo (création ou modification).
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête (compteur).
 * @param input - Entrée de l'action (revalidée par Zod).
 * @returns L'issue, sans détail.
 * @example
 * ```ts
 * await reactToItem(dependencies, context, { itemId, revision: 1, sealedForSender, sealedForAuthor, signature });
 * ```
 */
export async function reactToItem(
  dependencies: ReactionDependencies,
  context: RequestContext,
  input: unknown,
): Promise<ReactionChangeOutcome> {
  const authorization = await requireCalendarSession(dependencies);
  if (!('session' in authorization)) {
    return authorization;
  }
  const parsed = itemReactionInputSchema.safeParse(input);
  if (!parsed.success) {
    return { outcome: 'invalid_input' };
  }
  const attempt = await consumeCalendarAttempt(dependencies, context);
  if (attempt !== 'allowed') {
    return { outcome: attempt };
  }
  const result = await dependencies.reactions.write(authorization.session, parsed.data);
  // `failed` devient `unavailable` : refus fermé, sans détail.
  return result === 'failed' ? { outcome: 'unavailable' } : { outcome: result };
}

/**
 * Retire ma réaction sur une photo : elle devient une tombe signée, à la
 * révision suivante (sans effet s'il n'y a rien à retirer).
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête (compteur).
 * @param input - `{ itemId, revision, signature }` (revalidé par Zod).
 * @returns L'issue, sans détail.
 * @example
 * ```ts
 * await removeItemReaction(dependencies, context, { itemId, revision: 3, signature });
 * ```
 */
export async function removeItemReaction(
  dependencies: ReactionDependencies,
  context: RequestContext,
  input: unknown,
): Promise<ReactionChangeOutcome> {
  const authorization = await requireCalendarSession(dependencies);
  if (!('session' in authorization)) {
    return authorization;
  }
  const parsed = itemReactionDeletionInputSchema.safeParse(input);
  if (!parsed.success) {
    return { outcome: 'invalid_input' };
  }
  const attempt = await consumeCalendarAttempt(dependencies, context);
  if (attempt !== 'allowed') {
    return { outcome: attempt };
  }
  const result = await dependencies.reactions.remove(authorization.session, parsed.data);
  return result === 'failed' ? { outcome: 'unavailable' } : { outcome: result };
}

/** Résultat de la lecture de ma réaction. */
export type MyReactionOutcome =
  | { readonly outcome: 'found'; readonly reaction: StoredReaction | null }
  | { readonly outcome: 'invalid_input' }
  | CalendarRefusal;

/**
 * Lit ma réaction sur une photo.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param itemId - Photo (revalidée par Zod).
 * @returns Ma réaction (`null` si aucune), ou un refus.
 * @example
 * ```ts
 * const result = await readMyReaction(dependencies, itemId);
 * ```
 */
export async function readMyReaction(
  dependencies: ReactionDependencies,
  itemId: unknown,
): Promise<MyReactionOutcome> {
  const authorization = await requireCalendarSession(dependencies);
  if (!('session' in authorization)) {
    return authorization;
  }
  const parsed = itemIdSchema.safeParse(itemId);
  if (!parsed.success) {
    return { outcome: 'invalid_input' };
  }
  const reaction = await dependencies.reactions.readMine(authorization.session, parsed.data);
  if (reaction === null) {
    return { outcome: 'unavailable' };
  }
  return { outcome: 'found', reaction: reaction === 'none' ? null : reaction };
}

/** Résultat de la lecture des réactions d'un calendrier. */
export type CalendarReactionsOutcome =
  | { readonly outcome: 'listed'; readonly reactions: readonly StoredReaction[] }
  | { readonly outcome: 'invalid_input' }
  | CalendarRefusal;

/**
 * Liste les réactions reçues sur les photos d'un de mes calendriers.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param calendarId - Calendrier (revalidé par Zod).
 * @returns Les réactions, ou un refus.
 * @example
 * ```ts
 * const result = await listCalendarReactions(dependencies, calendarId);
 * ```
 */
export async function listCalendarReactions(
  dependencies: ReactionDependencies,
  calendarId: unknown,
): Promise<CalendarReactionsOutcome> {
  const authorization = await requireCalendarSession(dependencies);
  if (!('session' in authorization)) {
    return authorization;
  }
  const parsed = calendarIdSchema.safeParse(calendarId);
  if (!parsed.success) {
    return { outcome: 'invalid_input' };
  }
  const reactions = await dependencies.reactions.listForSender(authorization.session, parsed.data);
  return reactions === null ? { outcome: 'unavailable' } : { outcome: 'listed', reactions };
}
