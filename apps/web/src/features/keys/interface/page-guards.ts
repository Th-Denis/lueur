/**
 * Garde des pages selon l'état des clés (étape 3c-1, composants serveur).
 *
 * Un compte sans jeu de clés publié, ou une session dont l'appareil n'est pas
 * vérifié, est renvoyé vers « /bienvenue/cles » : sans clés ni appareil
 * vérifié, aucune donnée sensible n'est accessible (RLS, ADR 0008), et l'app
 * n'aurait rien à afficher.
 *
 * Refus fermé : si l'état des clés ne peut pas être lu, la page échoue.
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import { redirect } from 'next/navigation';

import type { VerifiedSession } from '../../auth/application/ports';
import { createUserSupabaseClient } from '../../../server/supabase/clients';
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
  const status = await createSupabaseKeyRepository(await createUserSupabaseClient()).getStatus(
    session,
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
  const status = await loadKeyStatus(session);
  if (status.activeSigningPublicKey === null || !status.deviceVerified) {
    redirect(KEY_SETUP_PAGE);
  }
  return status;
}
