/**
 * Garde des pages réservées aux personnes connectées (composants serveur).
 *
 * Pourquoi dans chaque page et non dans le proxy : la décision d'accès doit
 * être prise au plus près des données ; le proxy ne fait que renouveler la
 * session. La session est VÉRIFIÉE (signature et expiration du JWT), jamais
 * simplement lue dans le cookie.
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import { redirect } from 'next/navigation';

import { createUserSupabaseClient } from '../../../server/supabase/clients';
import type { VerifiedSession } from '../application/ports';
import { createSupabaseAccountRepository } from '../infrastructure/supabase-accounts';
import { createSupabaseAuthProvider } from '../infrastructure/supabase-auth-provider';

/** Session et pseudo d'une page réservée. */
export interface SignedInPageContext {
  /** Session vérifiée. */
  readonly session: VerifiedSession;
  /** Pseudo du compte, ou `null` s'il n'est pas encore choisi. */
  readonly pseudo: string | null;
}

/**
 * Exige une session vérifiée ; redirige vers la connexion sinon.
 *
 * @returns La session et le pseudo du compte.
 */
export async function requireSignedInPage(): Promise<SignedInPageContext> {
  const userClient = await createUserSupabaseClient();
  const session = await createSupabaseAuthProvider(userClient).getVerifiedSession();
  if (session === null) {
    redirect('/connexion');
  }
  const pseudo = await createSupabaseAccountRepository(userClient).getPseudo(session.userId);
  return { session, pseudo };
}
