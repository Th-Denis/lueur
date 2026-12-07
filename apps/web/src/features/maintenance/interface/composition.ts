/**
 * Assemblage des dépendances de la maintenance planifiée (étape 8a,
 * ADR 0022).
 *
 * Depuis l'étape 8c (ADR 0040) : signaux de sécurité et alertes à l'adresse
 * d'exploitation.
 *
 * Aucune session : la route interne n'est appelée que par le planificateur.
 * Base et stockage passent par le même client `service_role`, jamais exposé
 * au navigateur (règle 4).
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import { getServerEnvironment } from '../../../server/config/environment';
import { createOpsAlertMailer } from '../../../server/notifications/ops-alert-mailer';
import { createServiceSupabaseClient } from '../../../server/supabase/clients';
import type { MaintenanceDependencies } from '../application/maintenance';
import type { SecurityAlertDependencies } from '../application/security-alerts';
import {
  createSupabaseMaintenanceStore,
  createSupabaseOrphanMediaRemover,
} from '../infrastructure/supabase-maintenance';
import { createSupabaseSecuritySignalStore } from '../infrastructure/supabase-security-signals';

/**
 * Crée les dépendances d'un passage de maintenance.
 *
 * @returns Les dépendances.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @example
 * ```ts
 * const result = await runMaintenance(createMaintenanceDependencies());
 * ```
 */
export function createMaintenanceDependencies(): MaintenanceDependencies {
  const serviceClient = createServiceSupabaseClient();
  return {
    store: createSupabaseMaintenanceStore(serviceClient),
    remover: createSupabaseOrphanMediaRemover(serviceClient),
  };
}

/**
 * Crée les dépendances du contrôle des alertes (ADR 0040).
 *
 * Sans `LUEUR_OPS_ALERT_EMAIL`, aucun envoi : seul le journal technique
 * signale les catégories déclenchées (D4).
 *
 * @returns Les dépendances.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @example
 * ```ts
 * const outcome = await runSecurityAlerts(createSecurityAlertDependencies());
 * ```
 */
export function createSecurityAlertDependencies(): SecurityAlertDependencies {
  const environment = getServerEnvironment();
  const address = environment.LUEUR_OPS_ALERT_EMAIL;
  return {
    signals: createSupabaseSecuritySignalStore(createServiceSupabaseClient()),
    mailer:
      address === undefined
        ? null
        : createOpsAlertMailer({ ...environment, LUEUR_OPS_ALERT_EMAIL: address }),
  };
}
