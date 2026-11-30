/**
 * Préférences de notification d'un compte (étape 7b-1, ADR 0020, D4).
 *
 * - `readNotificationSettings` : pour la page « Réglages > Notifications » ;
 * - `updateNotificationSettings` : appelé par une action serveur, donc
 *   appelable par POST sans afficher la page. D'où, ici : session et étape
 *   MFA, validation Zod de l'entrée (règle 13), compteur par IP
 *   `notification_settings` AVANT l'écriture. La base exige en plus une
 *   session liée à un appareil vérifié.
 */
import { notificationSettingsSchema } from '@lueur/core';

import { reportTechnicalEvent } from '../../../server/observability/technical-events';
import { AttemptLimiterError } from '../../../server/security/attempt-limiter';
import type { AuthDependencies, RequestContext } from '../../auth/application/ports';
import {
  requireCalendarSession,
  type CalendarRefusal,
} from '../../calendars/application/calendar-management';
import type { NotificationSettings, NotificationSettingsStore } from './ports';

export { notificationSettingsSchema } from '@lueur/core';

/** Dépendances des préférences. */
export interface SettingsDependencies {
  readonly auth: AuthDependencies;
  readonly settings: NotificationSettingsStore;
}

/** Résultat de la lecture. */
export type SettingsReadOutcome =
  { readonly outcome: 'found'; readonly settings: NotificationSettings } | CalendarRefusal;

/**
 * Lit les préférences du compte.
 *
 * @param dependencies - Ports d'infrastructure.
 * @returns Les préférences, ou un refus.
 * @example
 * ```ts
 * const result = await readNotificationSettings(await createSettingsDependencies());
 * ```
 */
export async function readNotificationSettings(
  dependencies: SettingsDependencies,
): Promise<SettingsReadOutcome> {
  const authorization = await requireCalendarSession(dependencies);
  if (!('session' in authorization)) {
    return authorization;
  }
  const settings = await dependencies.settings.read(authorization.session);
  return settings === null ? { outcome: 'unavailable' } : { outcome: 'found', settings };
}

/** Résultat d'un changement. */
export type SettingsUpdateOutcome =
  | { readonly outcome: 'done' }
  | { readonly outcome: 'invalid_input' | 'throttled' | 'forbidden' }
  | CalendarRefusal;

/**
 * Compte une tentative de changement des réglages de notification par IP
 * (`notification_settings`), de façon atomique, AVANT toute écriture.
 * Partagé avec les abonnements push (étape 7b-2).
 *
 * @param dependencies - Compteurs.
 * @param context - IP de la requête.
 * @returns `allowed`, `throttled`, ou `unavailable` si le compteur ne répond
 *   pas (refus fermé, signalé sans détail).
 * @throws {Error} toute erreur inattendue du compteur, propagée.
 */
export async function consumeSettingsAttempt(
  dependencies: Pick<SettingsDependencies, 'auth'>,
  context: RequestContext,
): Promise<'allowed' | 'throttled' | 'unavailable'> {
  try {
    const consumption = await dependencies.auth.limiter.consume(
      'notification_settings',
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

/**
 * Enregistre les préférences du compte.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête (compteur).
 * @param input - Entrée de l'action (revalidée par Zod).
 * @returns L'issue, sans détail.
 * @example
 * ```ts
 * await updateNotificationSettings(dependencies, context, { notifyByEmail: false });
 * ```
 */
export async function updateNotificationSettings(
  dependencies: SettingsDependencies,
  context: RequestContext,
  input: unknown,
): Promise<SettingsUpdateOutcome> {
  const authorization = await requireCalendarSession(dependencies);
  if (!('session' in authorization)) {
    return authorization;
  }
  const parsed = notificationSettingsSchema.safeParse(input);
  if (!parsed.success) {
    return { outcome: 'invalid_input' };
  }
  const attempt = await consumeSettingsAttempt(dependencies, context);
  if (attempt !== 'allowed') {
    return { outcome: attempt };
  }
  const result = await dependencies.settings.write(authorization.session, parsed.data);
  switch (result) {
    case 'done':
      return { outcome: 'done' };
    case 'forbidden':
      return { outcome: 'forbidden' };
    case 'failed':
      return { outcome: 'unavailable' };
  }
}
