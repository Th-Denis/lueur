/**
 * Déclaration de types de scripts/local-supabase-config.mjs (script Node en
 * JavaScript, importé par la configuration Playwright en TypeScript).
 */

/** Options de la configuration locale. */
export interface LocalSupabaseEnvironmentOptions {
  /** Adresse du site testé ou servi en local. */
  readonly siteUrl: string;
  /** API Have I Been Pwned (bouchon en e2e). */
  readonly hibpApiUrl?: string;
  /** Faire confiance à `X-Forwarded-For` (e2e seulement). */
  readonly trustProxy?: boolean;
}

/**
 * Variables d'environnement du serveur web pour la pile Supabase locale.
 *
 * @param options - Voir `LocalSupabaseEnvironmentOptions`.
 * @returns Les variables à ajouter à l'environnement.
 * @throws {Error} si la pile locale n'est pas démarrée.
 */
export function localSupabaseEnvironment(
  options: LocalSupabaseEnvironmentOptions,
): Record<string, string>;

/**
 * Secret d'appel de l'Edge Function de révélation pour la pile LOCALE
 * (ADR 0052) : même valeur que `edge_runtime.secrets` de supabase/config.jsonc.
 * Valeur de développement publique, jamais utilisée hors local.
 */
export const LOCAL_REVEAL_CALLER_SECRET: string;
