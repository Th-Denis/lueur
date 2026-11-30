/**
 * Abonnement web push de cet appareil (étape 7b-2, ADR 0021, D3 et D4).
 *
 * Appelés par des actions serveur, donc appelables par POST sans afficher la
 * page : session et étape MFA, validation Zod de l'entrée (règle 13), liste
 * fermée des services de push (SSRF, `isAllowedPushEndpoint`), compteur par
 * IP `notification_settings` AVANT l'écriture. La base exige en plus une
 * session liée à un appareil vérifié et revalide la forme de l'adresse.
 *
 * L'adresse d'abonnement n'est jamais renvoyée ni journalisée (règle 5).
 */
import { isAllowedPushEndpoint, pushEndpointInputSchema } from '@lueur/core';

import type { AuthDependencies, RequestContext } from '../../auth/application/ports';
import {
  requireCalendarSession,
  type CalendarRefusal,
} from '../../calendars/application/calendar-management';
import type { PushSubscriptionStore } from './ports';
import { consumeSettingsAttempt } from './settings';

/** Dépendances des abonnements push. */
export interface PushSettingsDependencies {
  /** Session, étape MFA, compteurs et empreinte de l'IP. */
  readonly auth: AuthDependencies;
  /** Abonnements en base (fonctions `service_role`). */
  readonly push: PushSubscriptionStore;
  /** Origine du faux service des tests e2e, ou `undefined` (production). */
  readonly testOrigin: string | undefined;
  /** `false` si le push n'est pas configuré (VAPID absent ou invalide). */
  readonly enabled: boolean;
}

/**
 * Issue d'un changement d'abonnement, en liste fermée : `invalid_input`
 * couvre aussi bien une entrée mal formée qu'un service de push inconnu,
 * sans dire lequel.
 */
export type PushSettingsOutcome =
  | { readonly outcome: 'done' }
  | { readonly outcome: 'invalid_input' | 'throttled' | 'forbidden' }
  | CalendarRefusal;

/** Opération sur l'abonnement. */
type PushOperation = 'register' | 'remove';

/**
 * Valide puis enregistre ou supprime l'abonnement de cet appareil.
 *
 * Ordre des contrôles : session et MFA, Zod, liste fermée, compteur, puis
 * écriture. Les deux opérations suivent exactement le même chemin, pour
 * qu'aucune ne soit plus permissive que l'autre.
 *
 * @param operation - Enregistrement ou suppression.
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête.
 * @param input - Entrée de l'action (`{ endpoint }`).
 * @returns L'issue, sans détail.
 * @throws {Error} toute erreur inattendue du compteur, propagée.
 */
async function changePushSubscription(
  operation: PushOperation,
  dependencies: PushSettingsDependencies,
  context: RequestContext,
  input: unknown,
): Promise<PushSettingsOutcome> {
  const authorization = await requireCalendarSession(dependencies);
  if (!('session' in authorization)) {
    return authorization;
  }
  // Push non configuré : rien à enregistrer ni à supprimer (N8).
  if (!dependencies.enabled) {
    return { outcome: 'unavailable' };
  }
  const parsed = pushEndpointInputSchema.safeParse(input);
  // Liste fermée AVANT tout compteur et tout appel : une adresse hors liste
  // n'atteint jamais la base ni, plus tard, une requête du serveur.
  if (!parsed.success || !isAllowedPushEndpoint(parsed.data.endpoint, dependencies.testOrigin)) {
    return { outcome: 'invalid_input' };
  }
  const attempt = await consumeSettingsAttempt(dependencies, context);
  if (attempt !== 'allowed') {
    return { outcome: attempt };
  }
  const result =
    operation === 'register'
      ? await dependencies.push.register(authorization.session, parsed.data.endpoint)
      : await dependencies.push.remove(authorization.session, parsed.data.endpoint);
  switch (result) {
    case 'done':
      return { outcome: 'done' };
    case 'invalid':
      return { outcome: 'invalid_input' };
    case 'forbidden':
      return { outcome: 'forbidden' };
    case 'failed':
      return { outcome: 'unavailable' };
  }
}

/**
 * Enregistre l'abonnement push de cet appareil.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête.
 * @param input - `{ endpoint }`, revalidé ici.
 * @returns L'issue.
 * @throws {Error} toute erreur inattendue du compteur, propagée
 *   (`consumeSettingsAttempt`).
 * @example
 * ```ts
 * await registerPushSubscription(dependencies, context, { endpoint });
 * ```
 */
export function registerPushSubscription(
  dependencies: PushSettingsDependencies,
  context: RequestContext,
  input: unknown,
): Promise<PushSettingsOutcome> {
  return changePushSubscription('register', dependencies, context, input);
}

/**
 * Supprime l'abonnement push de cet appareil.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête.
 * @param input - `{ endpoint }`, revalidé ici.
 * @returns L'issue.
 * @throws {Error} toute erreur inattendue du compteur, propagée
 *   (`consumeSettingsAttempt`).
 * @example
 * ```ts
 * await removePushSubscription(dependencies, context, { endpoint });
 * ```
 */
export function removePushSubscription(
  dependencies: PushSettingsDependencies,
  context: RequestContext,
  input: unknown,
): Promise<PushSettingsOutcome> {
  return changePushSubscription('remove', dependencies, context, input);
}
