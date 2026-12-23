/**
 * Contexte attendu d'un jeton de session (ASVS 9.2.2 et 9.2.3).
 *
 * `getClaims()` vérifie la signature et l'expiration, mais ni l'émetteur, ni
 * l'audience, ni le rôle. Si une clé de signature était un jour partagée
 * (projet cloné, migration), un jeton émis pour un autre contexte passerait.
 */

/** Audience et rôle des jetons d'un utilisateur connecté. */
const AUTHENTICATED = 'authenticated';

/**
 * Émetteur des jetons de notre projet Supabase.
 *
 * @param supabaseUrl - Adresse de l'API Supabase (`SUPABASE_URL`).
 * @returns La valeur attendue du claim `iss`.
 * @example
 * ```ts
 * sessionTokenIssuer('https://projet.supabase.co'); // 'https://projet.supabase.co/auth/v1'
 * ```
 */
export function sessionTokenIssuer(supabaseUrl: string): string {
  return `${supabaseUrl.replace(/\/+$/, '')}/auth/v1`;
}

/**
 * Dit si des claims DÉJÀ vérifiés (signature, expiration) sont ceux d'un
 * utilisateur connecté à notre projet.
 *
 * @param claims - Claims du jeton.
 * @param issuer - Émetteur attendu (`sessionTokenIssuer`).
 * @returns `false` si `iss`, `aud` ou `role` diffère ou manque.
 * @example
 * ```ts
 * if (!isExpectedSessionToken(data.claims, issuer)) return null;
 * ```
 */
export function isExpectedSessionToken(claims: object, issuer: string): boolean {
  const { iss, aud, role } = claims as { iss?: unknown; aud?: unknown; role?: unknown };
  return iss === issuer && aud === AUTHENTICATED && role === AUTHENTICATED;
}
