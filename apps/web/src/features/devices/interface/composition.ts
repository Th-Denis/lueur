/**
 * Racine de composition de la gestion des appareils (étape 3d) : assemble les
 * ports pour la requête en cours.
 *
 * Pourquoi par requête : le registre des appareils porte le JWT de
 * l'utilisateur (RLS) ; l'ouvreur de sessions de preuve crée un client isolé
 * NEUF à chaque ouverture, pour qu'aucune session de preuve ne partage son
 * état avec une autre requête.
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import { getServerEnvironment } from '../../../server/config/environment';
import {
  createEphemeralSupabaseClient,
  createServiceSupabaseClient,
  createUserSupabaseClient,
} from '../../../server/supabase/clients';
import { sessionTokenIssuer } from '../../../server/supabase/session-token';
import { createAuthDependencies } from '../../auth/interface/composition';
import type { DeviceDependencies } from '../application/ports';
import {
  createSupabaseDeviceRegistry,
  createSupabaseProofSessionOpener,
  createSupabaseReauthenticationRecorder,
} from '../infrastructure/supabase-devices';

/**
 * Assemble les dépendances des cas d'usage des appareils.
 *
 * @returns Les ports d'infrastructure.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 */
export async function createDeviceDependencies(): Promise<DeviceDependencies> {
  return {
    auth: await createAuthDependencies(),
    devices: createSupabaseDeviceRegistry(await createUserSupabaseClient()),
    proofSessions: createSupabaseProofSessionOpener(
      createEphemeralSupabaseClient,
      sessionTokenIssuer(getServerEnvironment().SUPABASE_URL),
    ),
    reauthentications: createSupabaseReauthenticationRecorder(createServiceSupabaseClient()),
  };
}
