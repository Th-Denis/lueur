/**
 * Cas d'usage « état léger des calendriers reçus » (ADR 0038, D3).
 *
 * Lu par la mise en page des pages connectées (pastille de l'onglet « Reçus »
 * au premier affichage) puis toutes les 60 secondes par le navigateur, tant
 * que l'app est visible, au travers d'une action serveur. Une seule lecture
 * sous RLS (`public.received_status()`), après la session et l'étape MFA.
 *
 * Pourquoi aucun compteur de tentatives : c'est une lecture sous le JWT de
 * l'utilisateur, comme l'affichage d'une page ; elle ne coûte qu'une requête
 * agrégée et n'écrit rien. La fréquence est bornée côté client (une par
 * minute, plus le retour dans l'app et la prochaine ouverture connue).
 */
import { requireCalendarSession, type CalendarRefusal } from './calendar-management';
import type { ReceivedDependencies } from './received-calendars';
import type { ReceivedStatus } from './received-ports';

/** Issue de la lecture (codes fermés). */
export type ReceivedStatusOutcome =
  { readonly outcome: 'done'; readonly status: ReceivedStatus } | CalendarRefusal;

/**
 * Lit l'état léger des calendriers reçus du compte de la session.
 *
 * @param dependencies - Session et lecture des calendriers reçus.
 * @returns L'état, ou un refus fermé (`not_signed_in`, `mfa_required`,
 *   `unavailable`, y compris quand la base ne répond pas).
 * @throws {Error} si une dépendance lève une erreur inattendue.
 * @example
 * ```ts
 * const result = await readReceivedStatus(await createReceivedDependencies());
 * ```
 */
export async function readReceivedStatus(
  dependencies: Pick<ReceivedDependencies, 'auth' | 'received'>,
): Promise<ReceivedStatusOutcome> {
  const authorization = await requireCalendarSession(dependencies);
  if (!('session' in authorization)) {
    return authorization;
  }
  const status = await dependencies.received.readStatus(authorization.session);
  return status === null ? { outcome: 'unavailable' } : { outcome: 'done', status };
}
