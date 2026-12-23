/**
 * Point d'accroche de Next.js : signale les exceptions imprévues du serveur
 * (ASVS 16.3.4).
 *
 * Next.js appelle `onRequestError` pour toute erreur non interceptée d'une
 * page, d'une action, d'une route ou du proxy (pas pour `redirect` ni
 * `notFound`). On n'émet qu'un code fixe : l'erreur, l'adresse et les
 * en-têtes reçus ici peuvent contenir des données (règle 5).
 */
import { reportTechnicalEvent } from './server/observability/technical-events';

/**
 * Signale une exception imprévue. Volontairement sans paramètre : rien de
 * l'erreur ni de la requête ne peut être journalisé par mégarde.
 */
export function onRequestError(): void {
  reportTechnicalEvent('error', 'unexpected_server_error');
}
