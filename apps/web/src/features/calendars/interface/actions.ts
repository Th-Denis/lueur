'use server';

/**
 * Actions serveur des calendriers (étape 5c-1, ADR 0016) : créer, renommer,
 * supprimer un calendrier, ajouter et retirer un destinataire.
 *
 * Appelées par les composants client de « /calendriers ». Protection CSRF
 * native des actions serveur (Origin comparé à Host) ; entrées revalidées par
 * Zod dans les cas d'usage (règle 13).
 *
 * Pourquoi `input: unknown` : une action serveur est un point d'entrée HTTP
 * public, appelable avec n'importe quel corps ; seule la validation Zod
 * compte.
 *
 * Le titre n'arrive jamais ici en clair : seulement ses copies scellées et
 * signées dans le navigateur (règle 1). Rien n'est journalisé ; les réponses
 * sont des codes fermés, sans détail de la base (règle 5).
 */
import { readRequestContext } from '../../auth/interface/composition';
import {
  addCalendarRecipient,
  createCalendar,
  deleteCalendar,
  removeCalendarRecipient,
  renameCalendar,
  type CalendarChangeOutcome,
} from '../application/calendar-management';
import { createCalendarDependencies } from './composition';

/** Réponse d'une action, sans donnée sensible (codes fermés). */
export type CalendarActionResult =
  | { readonly status: 'ok' }
  | {
      readonly status: 'error';
      /** Motif, dans une liste fermée, traduit en message par le client. */
      readonly reason: Exclude<CalendarChangeOutcome['outcome'], 'done'>;
    };

/**
 * Traduit l'issue d'un cas d'usage en réponse d'action.
 *
 * @param result - Issue du cas d'usage.
 * @returns La réponse.
 */
function toActionResult(result: CalendarChangeOutcome): CalendarActionResult {
  return result.outcome === 'done' ? { status: 'ok' } : { status: 'error', reason: result.outcome };
}

/**
 * Crée un calendrier.
 *
 * @param input - `{ calendarId, sealedTitle, titleSignature }` (base64url).
 * @returns `ok`, ou un motif de la liste fermée.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @example
 * ```ts
 * await createCalendarAction({ calendarId, sealedTitle, titleSignature });
 * ```
 */
export async function createCalendarAction(input: unknown): Promise<CalendarActionResult> {
  return toActionResult(
    await createCalendar(await createCalendarDependencies(), await readRequestContext(), input),
  );
}

/**
 * Renomme un calendrier (copies du propriétaire et de chaque destinataire).
 *
 * @param input - `{ calendarId, titleRevision, sealedTitle, titleSignature,
 *   recipients }`.
 * @returns `ok`, ou un motif de la liste fermée (`stale` : recharger).
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @example
 * ```ts
 * await renameCalendarAction(renameInput);
 * ```
 */
export async function renameCalendarAction(input: unknown): Promise<CalendarActionResult> {
  return toActionResult(
    await renameCalendar(await createCalendarDependencies(), await readRequestContext(), input),
  );
}

/**
 * Supprime un calendrier (définitif).
 *
 * @param input - `{ calendarId }`.
 * @returns `ok`, ou un motif de la liste fermée.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @example
 * ```ts
 * await deleteCalendarAction({ calendarId });
 * ```
 */
export async function deleteCalendarAction(input: unknown): Promise<CalendarActionResult> {
  return toActionResult(
    await deleteCalendar(await createCalendarDependencies(), await readRequestContext(), input),
  );
}

/**
 * Ajoute un contact aux destinataires d'un calendrier.
 *
 * @param input - `{ calendarId, recipientId, titleRevision, sealedTitle,
 *   titleSignature }`.
 * @returns `ok`, ou un motif de la liste fermée.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @example
 * ```ts
 * await addCalendarRecipientAction(additionInput);
 * ```
 */
export async function addCalendarRecipientAction(input: unknown): Promise<CalendarActionResult> {
  return toActionResult(
    await addCalendarRecipient(
      await createCalendarDependencies(),
      await readRequestContext(),
      input,
    ),
  );
}

/**
 * Retire un destinataire d'un calendrier.
 *
 * @param input - `{ calendarId, recipientId }`.
 * @returns `ok`, ou un motif de la liste fermée.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @example
 * ```ts
 * await removeCalendarRecipientAction({ calendarId, recipientId });
 * ```
 */
export async function removeCalendarRecipientAction(input: unknown): Promise<CalendarActionResult> {
  return toActionResult(
    await removeCalendarRecipient(
      await createCalendarDependencies(),
      await readRequestContext(),
      input,
    ),
  );
}
