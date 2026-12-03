/**
 * Assemblage des dépendances des réactions (ADR 0036), côté serveur
 * seulement.
 *
 * Lectures sous le JWT de l'utilisateur (RLS) ; écritures par le client
 * `service_role`, qui n'appelle que les deux fonctions de la base dédiées.
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import {
  createServiceSupabaseClient,
  createUserSupabaseClient,
} from '../../../server/supabase/clients';
import { createAuthDependencies } from '../../auth/interface/composition';
import type { ReactionDependencies } from '../application/ports';
import { createSupabaseReactionStore } from '../infrastructure/supabase-reactions';

/**
 * Crée les dépendances des cas d'usage des réactions.
 *
 * @returns Les dépendances, prêtes pour une requête.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @example
 * ```ts
 * const result = await readMyReaction(await createReactionDependencies(), itemId);
 * ```
 */
export async function createReactionDependencies(): Promise<ReactionDependencies> {
  return {
    auth: await createAuthDependencies(),
    reactions: createSupabaseReactionStore(
      await createUserSupabaseClient(),
      createServiceSupabaseClient(),
    ),
  };
}
