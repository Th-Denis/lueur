/**
 * Assemblage des dépendances des notifications (étape 7b-1, ADR 0020).
 *
 * - `createDispatchDependencies` : route interne du planificateur. Aucune
 *   session : la réservation passe par le client `service_role`, l'envoi par
 *   le même transport SMTP que les emails de sécurité.
 * - `createSettingsDependencies` : préférences, sous la session de
 *   l'utilisateur (lecture RLS) et une fonction `service_role` (écriture).
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import { getServerEnvironment } from '../../../server/config/environment';
import {
  createSecurityMailer,
  type SecurityMailer,
} from '../../../server/notifications/security-mailer';
import {
  createServiceSupabaseClient,
  createUserSupabaseClient,
} from '../../../server/supabase/clients';
import { createAuthDependencies } from '../../auth/interface/composition';
import type { DispatchDependencies } from '../application/dispatch';
import type { SettingsDependencies } from '../application/settings';
import {
  createSupabaseNotificationClaimer,
  createSupabaseNotificationSettingsStore,
} from '../infrastructure/supabase-notifications';

/**
 * Transport SMTP partagé par les passages du planificateur. Pourquoi : la
 * configuration est figée au démarrage (`getServerEnvironment` la met en
 * cache) ; recréer le transport à chaque passage n'apporterait rien.
 */
let sharedMailer: SecurityMailer | undefined;

/**
 * Crée les dépendances d'un passage du planificateur.
 *
 * @returns Les dépendances.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @example
 * ```ts
 * const result = await dispatchEmailNotifications(await createDispatchDependencies());
 * ```
 */
export function createDispatchDependencies(): Promise<DispatchDependencies> {
  const environment = getServerEnvironment();
  return Promise.resolve({
    claimer: createSupabaseNotificationClaimer(createServiceSupabaseClient()),
    mailer: (sharedMailer ??= createSecurityMailer(environment)),
  });
}

/**
 * Crée les dépendances des préférences pour la requête courante.
 *
 * @returns Les dépendances.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @example
 * ```ts
 * const result = await readNotificationSettings(await createSettingsDependencies());
 * ```
 */
export async function createSettingsDependencies(): Promise<SettingsDependencies> {
  return {
    auth: await createAuthDependencies(),
    settings: createSupabaseNotificationSettingsStore(
      await createUserSupabaseClient(),
      createServiceSupabaseClient(),
    ),
  };
}
