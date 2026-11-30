/**
 * Assemblage des dépendances de la maintenance planifiée (étape 8a,
 * ADR 0022).
 *
 * Aucune session : la route interne n'est appelée que par le planificateur.
 * Base et stockage passent par le même client `service_role`, jamais exposé
 * au navigateur (règle 4).
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import { createServiceSupabaseClient } from '../../../server/supabase/clients';
import type { MaintenanceDependencies } from '../application/maintenance';
import {
  createSupabaseMaintenanceStore,
  createSupabaseOrphanMediaRemover,
} from '../infrastructure/supabase-maintenance';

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
