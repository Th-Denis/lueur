'use server';

/**
 * Action serveur « état des calendriers reçus » (ADR 0038, D3).
 *
 * Appelée par la pastille de l'onglet « Reçus » toutes les 60 secondes tant
 * que l'app est visible, au retour dans l'app et juste après la prochaine
 * ouverture connue. Aucune entrée : le compte vient du JWT. Protection CSRF
 * native des actions serveur.
 *
 * La réponse est fermée : l'instantané, ou `error` sans détail (sans session,
 * étape MFA manquante ou base indisponible se confondent : le navigateur se
 * contente de garder l'état qu'il avait). Rien n'est journalisé (règle 5).
 */
import { readReceivedStatus } from '../application/received-status';
import { createReceivedDependencies } from './composition';
import { toReceivedStatusSnapshot, type ReceivedStatusSnapshot } from './received-status-snapshot';

/** Réponse de l'action. */
export type ReceivedStatusActionResult =
  | { readonly status: 'ok'; readonly snapshot: ReceivedStatusSnapshot }
  | { readonly status: 'error' };

/**
 * Lit l'état des calendriers reçus du compte de la session.
 *
 * @returns L'instantané, ou `error` sans détail.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @example
 * ```ts
 * const result = await readReceivedStatusAction();
 * ```
 */
export async function readReceivedStatusAction(): Promise<ReceivedStatusActionResult> {
  const result = await readReceivedStatus(await createReceivedDependencies());
  return result.outcome === 'done'
    ? { status: 'ok', snapshot: toReceivedStatusSnapshot(result.status) }
    : { status: 'error' };
}
