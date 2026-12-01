/**
 * Garde des pages selon l'état des clés (étape 3c-1, composants serveur).
 *
 * Un compte sans jeu de clés publié, ou une session dont l'appareil n'est pas
 * vérifié, est renvoyé vers « /bienvenue/cles » : sans clés ni appareil
 * vérifié, aucune donnée sensible n'est accessible (RLS, ADR 0008), et l'app
 * n'aurait rien à afficher.
 *
 * Refus fermé : si l'état des clés ne peut pas être lu, la page échoue.
 *
 * Allers-retours (ADR 0034) : l'état des clés est lu une fois par rendu, et
 * `requireReadyPage` le lance dès que la session est vérifiée, EN MÊME TEMPS
 * que l'état de la MFA et le pseudo. Les décisions gardent leur ordre :
 * connexion, étape MFA, pseudo, puis clés et appareil.
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import { redirect } from 'next/navigation';

import type { VerifiedSession } from '../../auth/application/ports';
import {
  requirePageSession,
  requireSignedInPage,
  type SignedInPageContext,
} from '../../auth/interface/page-guards';
import { createUserSupabaseClient } from '../../../server/supabase/clients';
import { memoizeDuringRender } from '../../../server/supabase/render-memo';
import type { KeyStatus } from '../application/ports';
import { createSupabaseKeyRepository } from '../infrastructure/supabase-keys';

/** Page de mise en place des clés. */
export const KEY_SETUP_PAGE = '/bienvenue/cles';

/** Erreur levée quand l'état des clés ne peut pas être lu (refus fermé). */
export class KeyStatusUnavailableError extends Error {
  public constructor() {
    super('État des clés indisponible.');
    this.name = 'KeyStatusUnavailableError';
  }
}

/**
 * Lit l'état des clés de la session.
 *
 * @param session - Session vérifiée.
 * @returns L'état des clés.
 * @throws {KeyStatusUnavailableError} si la base ne répond pas.
 */
export async function loadKeyStatus(session: VerifiedSession): Promise<KeyStatus> {
  const status = await memoizeDuringRender(
    `keys:status:${session.userId}:${session.sessionId}`,
    async () => createSupabaseKeyRepository(await createUserSupabaseClient()).getStatus(session),
  );
  if (status === null) {
    throw new KeyStatusUnavailableError();
  }
  return status;
}

/**
 * Exige un jeu de clés publié et un appareil vérifié ; redirige vers la mise
 * en place des clés sinon.
 *
 * @param session - Session vérifiée (déjà passée par `requireSignedInPage`).
 * @returns L'état des clés.
 * @throws {KeyStatusUnavailableError} si la base ne répond pas.
 */
export async function requireVerifiedDevicePage(session: VerifiedSession): Promise<KeyStatus> {
  return requireReadyDevice(await loadKeyStatus(session));
}

/**
 * Règle commune aux deux gardes : jeu de clés publié et appareil vérifié,
 * sinon mise en place des clés (relecture 0034, N3 : une seule règle).
 *
 * @param status - État des clés lu.
 * @returns Le même état, s'il est prêt.
 */
function requireReadyDevice(status: KeyStatus): KeyStatus {
  if (status.activeSigningPublicKey === null || !status.deviceVerified) {
    redirect(KEY_SETUP_PAGE);
  }
  return status;
}

/** Contexte d'une page prête : session, MFA, pseudo et état des clés. */
export interface ReadyPageContext extends SignedInPageContext {
  /** État des clés (jeu publié, appareil vérifié). */
  readonly keyStatus: KeyStatus;
}

/** Options de `requireReadyPage`. */
export interface ReadyPageOptions {
  /**
   * Exiger un pseudo choisi (sinon : « /bienvenue »). Vrai par défaut ; les
   * réglages des appareils s'en passent.
   */
  readonly requirePseudo?: boolean;
}

/**
 * Garde complète d'une page de l'app : session vérifiée, étape MFA, pseudo,
 * jeu de clés publié et appareil vérifié ; redirige vers l'étape manquante.
 *
 * Équivaut à `requireSignedInPage` puis `requireVerifiedDevicePage`, mais
 * lance l'état des clés dès que la session est vérifiée, en même temps que
 * la MFA et le pseudo : un seul aller-retour au lieu de trois (ADR 0034).
 * L'ordre des décisions ne change pas.
 *
 * @param options - Voir `ReadyPageOptions`.
 * @returns Le contexte de la page.
 * @throws {MfaStateUnavailableError} si l'état de la MFA ne peut pas être lu.
 * @throws {KeyStatusUnavailableError} si l'état des clés ne peut pas être lu.
 */
export async function requireReadyPage(): Promise<ReadyPageContext & { readonly pseudo: string }>;
export async function requireReadyPage(options: ReadyPageOptions): Promise<ReadyPageContext>;
export async function requireReadyPage(options: ReadyPageOptions = {}): Promise<ReadyPageContext> {
  const session = await requirePageSession();
  // Lancé tout de suite ; un rejet est suivi ici pour ne jamais rester
  // orphelin si la garde redirige avant de l'attendre (l'erreur, elle, est
  // relevée plus bas par `await`).
  const pendingStatus = loadKeyStatus(session);
  pendingStatus.catch(() => undefined);
  const context = await requireSignedInPage();
  if ((options.requirePseudo ?? true) && context.pseudo === null) {
    redirect('/bienvenue');
  }
  const keyStatus = requireReadyDevice(await pendingStatus);
  return { ...context, keyStatus };
}
