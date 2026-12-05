/**
 * Cas d'usage « case vue » du destinataire (ADR 0038, D1).
 *
 * `markItemsSeen` est appelé par une action serveur, donc appelable par POST
 * sans afficher la page : session et étape MFA d'abord, puis validation Zod
 * (règle 13), puis compteur. La base décide du reste
 * (`public.mark_items_seen`) : appareil vérifié, case ouverte pour ce compte
 * (`can_access_item`), compte différent de l'expéditeur ; tout autre
 * identifiant est ignoré en silence.
 *
 * Compteur dédié `item_view`, PAR COMPTE (relecture de sécurité ADR 0038,
 * N1 ; ASVS V11.1.4) : 600 appels par heure (seuils tenus par la base),
 * consommé après la session et avant l'écriture. Pourquoi pas
 * `calendar_change` (par IP) : un marquage a lieu à chaque ouverture d'une
 * photo, il ne doit pas épuiser le compteur des autres écritures d'un foyer
 * derrière la même IP. Le sujet est l'empreinte à clé du compte, jamais
 * l'identifiant en clair.
 *
 * Ce que le serveur apprend : qu'un destinataire a affiché un item qu'il
 * venait de télécharger. Ni l'expéditeur ni un autre destinataire ne peuvent
 * le lire (RLS : ses seules lignes) : aucun accusé de lecture.
 */
import { seenItemIdsSchema } from '@lueur/core';

import { reportTechnicalEvent } from '../../../server/observability/technical-events';
import { AttemptLimiterError } from '../../../server/security/attempt-limiter';
import type { AuthDependencies, VerifiedSession } from '../../auth/application/ports';
import { requireCalendarSession, type CalendarRefusal } from './calendar-management';
import type { ItemViewWriter } from './received-ports';

/** Dépendances du marquage « vu ». */
export interface ItemViewDependencies {
  /** Session, MFA, compteur de tentatives et empreintes à clé. */
  readonly auth: AuthDependencies;
  /** Écriture par `public.mark_items_seen` (client `service_role`). */
  readonly views: ItemViewWriter;
}

/** Issue d'un marquage, telle que le client la voit (codes fermés). */
export type MarkSeenOutcome =
  | { readonly outcome: 'done' }
  | { readonly outcome: 'invalid_input' | 'forbidden' | 'throttled' }
  | CalendarRefusal;

/**
 * Compte un marquage pour le compte (`item_view`).
 *
 * @param dependencies - Ports d'infrastructure.
 * @param session - Session vérifiée (le compte vient du JWT).
 * @returns `allowed`, `throttled`, ou `unavailable` si le compteur ne répond
 *   pas (refus fermé, signalé sans détail).
 * @throws {Error} toute erreur autre qu'`AttemptLimiterError`, propagée.
 */
async function consumeItemViewAttempt(
  dependencies: ItemViewDependencies,
  session: VerifiedSession,
): Promise<'allowed' | 'throttled' | 'unavailable'> {
  try {
    const consumption = await dependencies.auth.limiter.consume(
      'item_view',
      'identifier',
      dependencies.auth.hasher.hashAttemptSubject('account', session.userId),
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

/**
 * Marque des cases comme vues par le compte de la session.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param itemIds - Entrée de l'action (revalidée par Zod : 1 à 250
 *   identifiants d'item, sans doublon).
 * @returns L'issue, sans détail : `done` (même si la base a ignoré des
 *   identifiants), `invalid_input`, `forbidden` (appareil non vérifié),
 *   `throttled`, `unavailable` (compteur ou base en panne), ou un refus de
 *   session (`CalendarRefusal`).
 * @throws {Error} toute erreur du compteur autre qu'`AttemptLimiterError`
 *   (bug, et non panne du compteur), propagée telle quelle pour ne pas être
 *   masquée.
 * @example
 * ```ts
 * await markItemsSeen(await createItemViewDependencies(), [itemId]);
 * ```
 */
export async function markItemsSeen(
  dependencies: ItemViewDependencies,
  itemIds: unknown,
): Promise<MarkSeenOutcome> {
  const authorization = await requireCalendarSession(dependencies);
  if (!('session' in authorization)) {
    return authorization;
  }
  const parsed = seenItemIdsSchema.safeParse(itemIds);
  if (!parsed.success) {
    return { outcome: 'invalid_input' };
  }
  const attempt = await consumeItemViewAttempt(dependencies, authorization.session);
  if (attempt !== 'allowed') {
    return { outcome: attempt };
  }
  const result = await dependencies.views.markSeen(authorization.session, parsed.data);
  // `failed` devient `unavailable` : refus fermé, sans détail.
  return result === 'failed' ? { outcome: 'unavailable' } : { outcome: result };
}
