/**
 * Compteur par IP des téléchargements de fichiers chiffrés (étape 6,
 * ADR 0018, D6 ; règle 13 « téléchargements »).
 *
 * Le compteur par compte est tenu en base par
 * `public.authorize_item_delivery` ; celui-ci borne, en plus, une même
 * adresse (3 000 par 24 h), avant tout appel à l'Edge Function.
 *
 * Pourquoi deux compteurs : l'Edge Function, appelée par le serveur web, ne
 * voit pas l'IP de l'utilisateur ; seul le serveur web peut compter par IP.
 * Celui par compte, en base, vaut aussi pour le mobile qui appellera l'Edge
 * Function directement. Les refus sont comptés comme les livraisons : c'est
 * ce qui borne l'énumération des items.
 */
import { reportTechnicalEvent } from '../../../server/observability/technical-events';
import { AttemptLimiterError } from '../../../server/security/attempt-limiter';
import type { RequestContext } from '../../auth/application/ports';
import type { ItemDependencies } from './item-ports';

/**
 * Compte une tentative par IP, de façon atomique.
 *
 * @param dependencies - Ports d'infrastructure (compteurs).
 * @param context - IP de la requête.
 * @param action - Opération limitée.
 * @returns `allowed`, `throttled`, ou `unavailable` si le compteur ne répond
 *   pas (refus fermé, signalé sans détail).
 * @throws {Error} toute erreur autre qu'`AttemptLimiterError` (bug, et non
 *   panne du compteur), propagée telle quelle pour ne pas être masquée.
 * @example
 * ```ts
 * if ((await consumeIpAttempt(dependencies, context, 'item_download')) !== 'allowed') return;
 * ```
 */
export async function consumeIpAttempt(
  dependencies: Pick<ItemDependencies, 'auth'>,
  context: RequestContext,
  action: 'item_download',
): Promise<'allowed' | 'throttled' | 'unavailable'> {
  try {
    const consumption = await dependencies.auth.limiter.consume(
      action,
      'ip',
      dependencies.auth.hasher.hashAttemptSubject('ip', context.clientIp),
    );
    return consumption.allowed ? 'allowed' : 'throttled';
  } catch (error) {
    if (error instanceof AttemptLimiterError) {
      reportTechnicalEvent('error', 'attempt_limiter_unavailable');
      return 'unavailable';
    }
    throw error;
  }
}
