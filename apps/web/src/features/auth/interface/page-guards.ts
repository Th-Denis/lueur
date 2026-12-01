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
 *
 * Session supprimée à distance (3d) : le JWT reste valide localement jusqu'à
 * son expiration, mais GoTrue ne connaît plus la session, et la lecture de
 * la MFA échoue. Dans ce cas seulement (vérifié auprès de GoTrue), la page
 * renvoie vers la connexion au lieu d'échouer ; toute autre panne reste un
 * refus fermé. L'accès aux données, lui, est déjà coupé par la RLS.
 *
 * Allers-retours (ADR 0034) : la session vérifiée et les facteurs MFA sont
 * lus une fois par rendu (`createAuthDependencies`, lectures partagées avec
 * les cas d'usage de la page), et l'état de la MFA et le pseudo sont lus EN
 * MÊME TEMPS. Les décisions restent prises dans le même ordre : session,
 * puis étape MFA, puis pseudo.
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import { redirect } from 'next/navigation';

import { createUserSupabaseClient } from '../../../server/supabase/clients';
import { readMfaState, type MfaState } from '../application/mfa';
import type { VerifiedSession } from '../application/ports';
import { DEFAULT_NEXT_PAGE, MFA_PAGE, resolveNextPage } from '../application/session';
import { createSupabaseAccountRepository } from '../infrastructure/supabase-accounts';
import { sessionWasRevoked } from '../infrastructure/supabase-auth-provider';
import { memoizeDuringRender } from '../../../server/supabase/render-memo';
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
 * @param userClient - Client de la requête, pour vérifier si la session a
 *   été supprimée quand la lecture échoue.
 * @returns L'état de la MFA ; redirige vers la connexion si la session a été
 *   supprimée à distance.
 * @throws {MfaStateUnavailableError} si Supabase Auth ou le registre ne répond pas.
 */
async function loadMfaState(
  session: VerifiedSession,
  userClient: Awaited<ReturnType<typeof createUserSupabaseClient>>,
): Promise<MfaState> {
  const state = await readMfaState(await createAuthDependencies(), session);
  if (state === null) {
    if (await sessionWasRevoked(userClient)) {
      redirect('/connexion');
    }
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
  const session = await requirePageSession();
  const userClient = await createUserSupabaseClient();
  // Lectures indépendantes, lancées ensemble ; `Promise.all` suit aussi le
  // rejet de la seconde si la première redirige (aucun rejet orphelin).
  const [mfa, pseudo] = await Promise.all([
    loadMfaState(session, userClient),
    memoizeDuringRender(`account:pseudo:${session.userId}`, () =>
      createSupabaseAccountRepository(userClient).getPseudo(session.userId),
    ),
  ]);
  if (mfa.knownFactorId !== null && session.assuranceLevel !== 'aal2') {
    redirect(MFA_PAGE);
  }
  return { session, pseudo, mfa };
}

/**
 * Exige une session vérifiée (signature et expiration du JWT), sans rien
 * d'autre ; redirige vers la connexion sinon. Lue une fois par rendu.
 *
 * Sert aux gardes qui lancent d'autres lectures dès que la session est
 * connue (`requireReadyPage` des clés), avant de passer par
 * `requireSignedInPage`, qui reste OBLIGATOIRE ensuite.
 *
 * @returns La session vérifiée.
 */
export async function requirePageSession(): Promise<VerifiedSession> {
  const session = await (await createAuthDependencies()).authProvider.getVerifiedSession();
  if (session === null) {
    redirect('/connexion');
  }
  return session;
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
  const session = await requirePageSession();
  const userClient = await createUserSupabaseClient();
  const mfa = await loadMfaState(session, userClient);
  if (mfa.knownFactorId === null || session.assuranceLevel === 'aal2') {
    redirect(next === null ? DEFAULT_NEXT_PAGE : resolveNextPage(next));
  }
  return session;
}
