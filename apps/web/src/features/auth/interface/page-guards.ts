/**
 * Garde des pages réservées aux personnes connectées (composants serveur).
 *
 * Pourquoi dans chaque page et non dans le proxy : la décision d'accès doit
 * être prise au plus près des données ; le proxy ne fait que renouveler la
 * session. La session est VÉRIFIÉE (signature et expiration du JWT), jamais
 * simplement lue dans le cookie.
 *
 * Étape MFA (3b-2) : une session `aal1` d'un compte qui a un facteur TOTP
 * enrôlé par notre parcours est renvoyée vers l'étape MFA. Les facteurs
 * inconnus du registre (enrôlés hors parcours) ne sont pas exigés : ils sont
 * retirés à la connexion suivante. Si l'état de la MFA ne peut pas être lu,
 * la page échoue (refus fermé) plutôt que de s'afficher sans second facteur.
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import { redirect } from 'next/navigation';

import { createUserSupabaseClient } from '../../../server/supabase/clients';
import { readMfaState, type MfaState } from '../application/mfa';
import type { VerifiedSession } from '../application/ports';
import { DEFAULT_NEXT_PAGE, MFA_PAGE, resolveNextPage } from '../application/session';
import { createSupabaseAccountRepository } from '../infrastructure/supabase-accounts';
import { createSupabaseAuthProvider } from '../infrastructure/supabase-auth-provider';
import { createAuthDependencies } from './composition';

/** Session et pseudo d'une page réservée. */
export interface SignedInPageContext {
  /** Session vérifiée. */
  readonly session: VerifiedSession;
  /** Pseudo du compte, ou `null` s'il n'est pas encore choisi. */
  readonly pseudo: string | null;
  /** État de la MFA du compte. */
  readonly mfa: MfaState;
}

/** Erreur levée quand l'état de la MFA ne peut pas être lu (refus fermé). */
export class MfaStateUnavailableError extends Error {
  public constructor() {
    super('État de la validation en deux étapes indisponible.');
    this.name = 'MfaStateUnavailableError';
  }
}

/**
 * Lit l'état de la MFA de la session, ou lève une erreur (refus fermé).
 *
 * @param session - Session vérifiée.
 * @returns L'état de la MFA.
 * @throws {MfaStateUnavailableError} si Supabase Auth ou le registre ne répond pas.
 */
async function loadMfaState(session: VerifiedSession): Promise<MfaState> {
  const state = await readMfaState(await createAuthDependencies(), session);
  if (state === null) {
    throw new MfaStateUnavailableError();
  }
  return state;
}

/**
 * Exige une session vérifiée, et l'étape MFA si le compte l'a activée ;
 * redirige vers la connexion ou vers l'étape MFA sinon.
 *
 * @returns La session, le pseudo et l'état de la MFA du compte.
 * @throws {MfaStateUnavailableError} si l'état de la MFA ne peut pas être lu.
 */
export async function requireSignedInPage(): Promise<SignedInPageContext> {
  const userClient = await createUserSupabaseClient();
  const session = await createSupabaseAuthProvider(userClient).getVerifiedSession();
  if (session === null) {
    redirect('/connexion');
  }
  const mfa = await loadMfaState(session);
  if (mfa.knownFactorId !== null && session.assuranceLevel !== 'aal2') {
    redirect(MFA_PAGE);
  }
  const pseudo = await createSupabaseAccountRepository(userClient).getPseudo(session.userId);
  return { session, pseudo, mfa };
}

/**
 * Exige une session qui doit encore passer l'étape MFA ; redirige vers la
 * connexion (sans session) ou vers la page demandée (étape inutile).
 *
 * @param next - Page demandée après l'étape MFA (liste fermée).
 * @returns La session.
 * @throws {MfaStateUnavailableError} si l'état de la MFA ne peut pas être lu.
 */
export async function requireMfaPendingPage(next: string | null): Promise<VerifiedSession> {
  const userClient = await createUserSupabaseClient();
  const session = await createSupabaseAuthProvider(userClient).getVerifiedSession();
  if (session === null) {
    redirect('/connexion');
  }
  const mfa = await loadMfaState(session);
  if (mfa.knownFactorId === null || session.assuranceLevel === 'aal2') {
    redirect(next === null ? DEFAULT_NEXT_PAGE : resolveNextPage(next));
  }
  return session;
}
