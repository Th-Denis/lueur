/**
 * Composition de la suppression du compte (ADR 0049) : assemble les
 * adaptateurs Supabase pour le cas d'usage, côté serveur seulement.
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import { createUserSupabaseClient } from '../../../server/supabase/clients';
import { createDeviceDependencies } from '../../devices/interface/composition';
import type { AccountDeletionDependencies } from '../application/ports';
import { createSupabaseAccountRemover } from '../infrastructure/supabase-accounts';

/**
 * Crée les dépendances du cas d'usage de suppression du compte.
 *
 * Pourquoi le client « utilisateur » pour la suppression : voir
 * `supabase-accounts.ts` (la base décide à partir du JWT).
 *
 * @returns Les dépendances, liées aux cookies de la requête en cours.
 * @example
 * ```ts
 * const result = await deleteOwnAccount(await createAccountDeletionDependencies(), context, input);
 * ```
 */
export async function createAccountDeletionDependencies(): Promise<AccountDeletionDependencies> {
  return {
    devices: await createDeviceDependencies(),
    accounts: createSupabaseAccountRemover(await createUserSupabaseClient()),
  };
}
