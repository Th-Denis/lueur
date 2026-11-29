/**
 * Clients Supabase du serveur web.
 *
 * Deux clients, deux niveaux de droits :
 * - `createUserSupabaseClient` : agit AU NOM de l'utilisateur, avec son jeton
 *   (lu dans les cookies httpOnly), sous RLS. C'est le client par défaut.
 * - `createServiceSupabaseClient` : rôle service_role, réservé aux enveloppes
 *   RPC qui l'exigent (compteurs de tentatives, journal, set_pseudo). Il ne
 *   porte aucune session et n'est jamais exposé au navigateur (règle 4).
 *
 * Pourquoi des cookies httpOnly (décision de Thibaut, étape 3) : le jeton
 * d'accès et le refresh token ne sont jamais lisibles par le JavaScript de la
 * page ; un script injecté (XSS) ne peut pas les exfiltrer. Toute
 * l'authentification passe donc par le serveur (actions serveur, routes),
 * jamais par un client Supabase dans le navigateur.
 *
 * Documentation : https://supabase.com/docs/guides/auth/server-side/creating-a-client
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import { createServerClient, type CookieOptionsWithName } from '@supabase/ssr';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { cookies } from 'next/headers';

import { getServerEnvironment } from '../config/environment';
import type { Database } from './database.types';

/** Client Supabase typé par le schéma public de la base. */
export type LueurSupabaseClient = SupabaseClient<Database>;

/**
 * Nom des cookies de session (et préfixe de leurs morceaux « .0 », « .1 »…
 * et du vérificateur PKCE).
 * Pourquoi le préfixe `__Host-` (relecture 3b, N6) : le navigateur n'accepte
 * ces cookies que `Secure`, sans attribut `Domain` et avec `Path=/` ; un
 * sous-domaine voisin ne peut donc pas en déposer (« cookie tossing ») pour
 * forcer une connexion sur le compte d'un attaquant.
 */
export const SESSION_COOKIE_NAME = '__Host-lueur-session';

/**
 * Options des cookies de session Supabase.
 *
 * - `httpOnly` : illisibles par le JavaScript de la page ;
 * - `secure` : jamais envoyés en clair (les navigateurs acceptent aussi
 *   `Secure` sur http://localhost, ce qui garde le développement possible) ;
 * - `sameSite: 'lax'` : envoyés lors d'une navigation de premier niveau, ce
 *   qu'exige l'ouverture d'un lien reçu par email (le vérificateur PKCE est
 *   dans un cookie). Les actions serveur restent protégées du CSRF par le
 *   contrôle d'origine de Next.js (en-tête Origin comparé à Host) ;
 * - `path: '/'` : valables pour tout le site.
 */
export const SESSION_COOKIE_OPTIONS: CookieOptionsWithName = {
  name: SESSION_COOKIE_NAME,
  httpOnly: true,
  secure: true,
  sameSite: 'lax',
  path: '/',
};

/** Accès minimal aux cookies, commun aux actions, aux routes et au proxy. */
export interface CookieAccess {
  /** Tous les cookies de la requête. */
  getAll(): { name: string; value: string }[];
  /** Pose des cookies sur la réponse (peut échouer dans un composant serveur). */
  setAll(cookiesToSet: { name: string; value: string; options: CookieOptionsWithName }[]): void;
}

/**
 * Crée un client Supabase agissant au nom de l'utilisateur, à partir d'un
 * accès aux cookies fourni par l'appelant (utile au proxy, qui manipule la
 * requête et la réponse directement).
 *
 * @param cookieAccess - Lecture et écriture des cookies.
 * @returns Le client utilisateur (clé anon + jeton de la session).
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 */
export function createUserSupabaseClientWithCookies(
  cookieAccess: CookieAccess,
): LueurSupabaseClient {
  const environment = getServerEnvironment();
  return createServerClient<Database>(environment.SUPABASE_URL, environment.SUPABASE_ANON_KEY, {
    cookieOptions: SESSION_COOKIE_OPTIONS,
    cookies: {
      getAll: () => cookieAccess.getAll(),
      setAll: (cookiesToSet) => {
        cookieAccess.setAll(cookiesToSet);
      },
    },
  });
}

/**
 * Crée un client Supabase agissant au nom de l'utilisateur de la requête en
 * cours (actions serveur, routes, composants serveur).
 *
 * @returns Le client utilisateur.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @example
 * ```ts
 * const supabase = await createUserSupabaseClient();
 * const { data } = await supabase.auth.getClaims();
 * ```
 */
export async function createUserSupabaseClient(): Promise<LueurSupabaseClient> {
  const cookieStore = await cookies();
  return createUserSupabaseClientWithCookies({
    getAll: () => cookieStore.getAll(),
    setAll: (cookiesToSet) => {
      try {
        for (const { name, value, options } of cookiesToSet) {
          cookieStore.set(name, value, options);
        }
      } catch {
        // Un composant serveur ne peut pas poser de cookie : le proxy
        // (src/proxy.ts) renouvelle la session à chaque requête, on peut
        // donc ignorer cet échec sans risque.
      }
    },
  });
}

/**
 * Crée un client Supabase service_role, sans session.
 *
 * À n'utiliser que pour les enveloppes RPC réservées à service_role ; jamais
 * pour lire ou écrire des données d'utilisateur à sa place (la RLS ne
 * s'appliquerait pas).
 *
 * Pourquoi aucune persistance ni renouvellement de session : ce client ne doit
 * jamais porter la session d'un utilisateur, ni rien écrire dans les cookies.
 *
 * @returns Le client service_role.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 */
export function createServiceSupabaseClient(): LueurSupabaseClient {
  const environment = getServerEnvironment();
  return createClient<Database>(environment.SUPABASE_URL, environment.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}
