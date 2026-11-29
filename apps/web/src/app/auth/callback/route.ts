/**
 * Route GET /auth/callback : retour d'un lien reçu par email (confirmation
 * d'inscription, lien magique, réinitialisation du mot de passe).
 *
 * Rôle : échanger le code PKCE contre une session (cookies httpOnly), créer le
 * profil et l'appareil de la session, puis rediriger vers une page de la liste
 * fermée (aucune redirection ouverte).
 *
 * Pourquoi une route et non une page : l'échange pose des cookies, ce qu'un
 * composant serveur ne peut pas faire.
 */
import { redirect } from 'next/navigation';
import type { NextRequest } from 'next/server';

import { completeEmailCallback } from '../../../features/auth/application/session';
import {
  createAuthDependencies,
  readDeviceName,
  readRequestContext,
} from '../../../features/auth/interface/composition';

/** Motif d'échec affiché par la page de connexion (`?erreur=…`). */
const FAILURE_REASON = {
  invalid_link: 'lien',
  device_limit_reached: 'appareils',
  unavailable: 'service',
} as const;

/**
 * Traite le retour du lien.
 *
 * @param request - Requête entrante (`code` et `next` dans l'URL).
 * @returns Jamais : redirige toujours.
 */
export async function GET(request: NextRequest): Promise<never> {
  const { searchParams } = request.nextUrl;
  const result = await completeEmailCallback(
    await createAuthDependencies(),
    await readRequestContext(),
    {
      code: searchParams.get('code'),
      next: searchParams.get('next'),
      deviceName: await readDeviceName(),
    },
  );
  if (result.outcome === 'signed_in') {
    redirect(result.redirectTo);
  }
  redirect(`/connexion?erreur=${FAILURE_REASON[result.outcome]}`);
}
