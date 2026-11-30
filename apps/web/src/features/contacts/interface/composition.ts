/**
 * Assemblage des dépendances des contacts (étape 4b) : clients Supabase et
 * dépendances d'authentification.
 *
 * Depuis l'étape 8b-1 (ADR 0023, D2), l'email de synthèse des invitations
 * n'est plus envoyé après la réponse (`after()`) : il est différé et regroupé
 * par le planificateur des notifications.
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import {
  createServiceSupabaseClient,
  createUserSupabaseClient,
} from '../../../server/supabase/clients';
import { createAuthDependencies } from '../../auth/interface/composition';
import type { ContactDependencies } from '../application/ports';
import {
  createSupabaseContactDirectory,
  createSupabaseContactWriter,
} from '../infrastructure/supabase-contacts';

/**
 * Crée les dépendances des cas d'usage des contacts pour la requête courante.
 *
 * @returns Les dépendances.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @example
 * ```ts
 * const result = await listContacts(await createContactDependencies());
 * ```
 */
export async function createContactDependencies(): Promise<ContactDependencies> {
  return {
    auth: await createAuthDependencies(),
    directory: createSupabaseContactDirectory(await createUserSupabaseClient()),
    writer: createSupabaseContactWriter(createServiceSupabaseClient()),
  };
}
