/**
 * Assemblage des dépendances des contacts (étape 4b) : clients Supabase,
 * dépendances d'authentification et tâches après la réponse.
 *
 * Pourquoi `after()` de Next.js pour les tâches : l'email de synthèse doit
 * partir APRÈS la réponse à l'invitant, pour que la durée de cette réponse ne
 * dépende pas de l'existence du compte visé (relecture de sécurité 4a, N1).
 * Contrairement au lien magique (ADR 0009), aucun cookie n'est posé par cet
 * envoi : `after()` convient donc ici.
 *
 * Documentation : https://nextjs.org/docs/app/api-reference/functions/after
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import { after } from 'next/server';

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
    background: {
      schedule: (task) => {
        after(task);
      },
    },
  };
}
