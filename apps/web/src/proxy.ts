/**
 * Proxy Next.js (anciennement « middleware ») : exécuté avant chaque requête.
 *
 * Rôle : générer un nonce neuf pour chaque requête et poser la Content
 * Security Policy correspondante.
 * - Le nonce est transmis à Next.js via l'en-tête de requête
 *   `Content-Security-Policy` : Next.js le lit et l'ajoute automatiquement à
 *   ses propres balises <script>.
 * - La même politique est renvoyée au navigateur dans la réponse.
 *
 * Pourquoi un nonce par requête plutôt qu'une liste de hachages : c'est la
 * méthode documentée par Next.js pour une CSP stricte avec l'App Router.
 * Contrepartie assumée : les pages sont rendues dynamiquement (pas de cache
 * statique), ce qui convient à une application dont tout le contenu est privé.
 *
 * Second rôle (étape 3b) : renouveler la session Supabase. Le jeton d'accès
 * vit 15 minutes ; un composant serveur ne peut pas poser de cookie, c'est
 * donc ici, avant chaque page, que le refresh token est échangé si besoin et
 * que les nouveaux cookies (httpOnly) sont posés sur la réponse. Le proxy ne
 * prend aucune décision d'accès : chaque page et chaque action vérifie
 * elle-même la session.
 */
import { generateCspNonce } from '@lueur/crypto/csp-nonce';
import { NextResponse, type NextRequest } from 'next/server';

import { buildContentSecurityPolicy } from './security/content-security-policy';
import {
  createUserSupabaseClientWithCookies,
  SESSION_COOKIE_NAME,
} from './server/supabase/clients';

const CSP_HEADER = 'Content-Security-Policy';

/** Cookie à poser sur la réponse, tel que fourni par @supabase/ssr. */
type CookieToSet = Parameters<
  Parameters<typeof createUserSupabaseClientWithCookies>[0]['setAll']
>[0][number];

/**
 * Renouvelle la session Supabase si la requête en porte une.
 *
 * Les cookies renouvelés sont aussi écrits dans la requête (`request.cookies`),
 * pour que la page rendue juste après voie la nouvelle session.
 *
 * Pourquoi tester d'abord la présence d'un cookie `__Host-lueur-session…`
 * (session, ses morceaux ou le vérificateur PKCE) : sans session, inutile de
 * contacter Supabase, et les pages publiques restent servies même si Supabase
 * est injoignable.
 *
 * @param request - Requête entrante (cookies lus et mis à jour).
 * @returns Les cookies à poser sur la réponse.
 */
async function refreshSupabaseSession(request: NextRequest): Promise<CookieToSet[]> {
  const cookiesToSet: CookieToSet[] = [];
  if (!request.cookies.getAll().some(({ name }) => name.startsWith(SESSION_COOKIE_NAME))) {
    return cookiesToSet;
  }
  const supabase = createUserSupabaseClientWithCookies({
    getAll: () => request.cookies.getAll(),
    setAll: (renewed) => {
      for (const cookie of renewed) {
        request.cookies.set(cookie.name, cookie.value);
        cookiesToSet.push(cookie);
      }
    },
  });
  // getClaims() vérifie le jeton et, s'il a expiré, utilise le refresh token.
  await supabase.auth.getClaims();
  return cookiesToSet;
}

/**
 * Pose la CSP de la requête et renouvelle la session Supabase.
 *
 * @param request - Requête entrante.
 * @returns La réponse, enrichie de l'en-tête CSP (et des cookies de session renouvelés).
 */
export async function proxy(request: NextRequest): Promise<NextResponse> {
  // D'abord la session : la requête transmise à la page doit porter les
  // cookies renouvelés.
  const renewedCookies = await refreshSupabaseSession(request);

  const policy = buildContentSecurityPolicy({
    nonce: generateCspNonce(),
    isDevelopment: process.env.NODE_ENV === 'development',
  });

  // Next.js lit le nonce dans l'en-tête CSP de la requête pour l'appliquer à
  // ses scripts.
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set(CSP_HEADER, policy);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set(CSP_HEADER, policy);
  for (const { name, value, options } of renewedCookies) {
    response.cookies.set(name, value, options);
  }
  return response;
}

/**
 * Requêtes concernées : toutes les pages, sauf les fichiers statiques de
 * Next.js (déjà servis tels quels), les préchargements de liens et la route
 * d'envoi des fichiers chiffrés (`/api/item-media/`, étape 5c-2).
 *
 * Pourquoi exclure la route d'envoi : le proxy met en mémoire le corps de la
 * requête, mais seulement ses 10 premiers Mo (`proxyClientMaxBodySize`) ; une
 * photo chiffrée (jusqu'à 25 Mio) ou une vidéo chiffrée (jusqu'à 50 Mio,
 * ADR 0037) serait tronquée sans erreur. Relever cette
 * limite pour tout le site exposerait chaque page à des corps démesurés. La
 * route lit elle-même la session (cookies), refuse une origine étrangère et
 * ne renvoie aucun contenu à protéger par la CSP.
 */
export const config = {
  matcher: [
    {
      source: '/((?!_next/static|_next/image|favicon.ico|api/item-media/).*)',
      missing: [
        { type: 'header', key: 'next-router-prefetch' },
        { type: 'header', key: 'purpose', value: 'prefetch' },
      ],
    },
  ],
};
