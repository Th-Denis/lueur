/**
 * Configuration du serveur web pour la pile Supabase LOCALE, sans aucun
 * fichier de secrets.
 *
 * Rôle : lire `supabase status -o json` (URL et clés de développement de la
 * pile locale, identiques sur tous les postes) et produire les variables
 * d'environnement attendues par `src/server/config/environment.ts`, plus un
 * secret de serveur de DÉVELOPPEMENT, fixe et public (comme les clés de la
 * pile locale), qui ne doit jamais servir ailleurs qu'en local.
 *
 * Utilisé par :
 * - `pnpm dev` (script `dev` de apps/web, lancé par `pnpm dev` à la racine
 *   après `pnpm db:start`) : ce fichier, lancé comme programme, démarre
 *   `next dev` sur http://127.0.0.1:3000 avec ces variables ;
 * - la configuration Playwright (fonction `localSupabaseEnvironment`).
 *
 * Pourquoi pas de fichier de configuration local : les règles du projet
 * interdisent d'écrire ou de lire un fichier de secrets ; la pile locale
 * fournit déjà ses clés par la CLI.
 *
 * Ne JAMAIS utiliser en production : la production reçoit ses variables de
 * l'hébergeur.
 */
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * Secret de serveur de développement : 32 octets ASCII
 * « lueur-local-dev-secret-not-prod! », encodés en base64 à l'exécution (une
 * chaîne lisible, pas une valeur aléatoire).
 * Pourquoi un secret fixe et public : il ne protège que des données de test
 * locales, comme les clés de la pile Supabase locale ; il évite de générer de
 * l'aléa hors de packages/crypto (règle 2). La production reçoit le sien de
 * l'hébergeur.
 */
const LOCAL_DEVELOPMENT_SERVER_SECRET = Buffer.from('lueur-local-dev-secret-not-prod!').toString(
  'base64',
);

/**
 * Secret d'appel de l'Edge Function de révélation (ADR 0052) pour la pile
 * LOCALE : même valeur que `edge_runtime.secrets.LUEUR_REVEAL_CALLER_SECRET`
 * de supabase/config.jsonc, lu par la fonction locale. Fixe et public, comme
 * les clés de la pile locale : il ne protège que des données de test. La
 * production reçoit le sien, tiré au hasard, de l'hébergeur
 * (infra/alpha/deploy.sh) et de `supabase secrets set`.
 */
export const LOCAL_REVEAL_CALLER_SECRET = 'lueur-local-dev-reveal-caller-not-a-secret';

/** Port SMTP de Mailpit, exposé par `local_smtp.smtp_port` de supabase/config.jsonc. */
const LOCAL_MAILPIT_SMTP_PORT = 54325;

/**
 * Lit l'état de la pile Supabase locale.
 *
 * @returns Les champs utiles de `supabase status -o json`.
 * @throws {Error} si la pile locale n'est pas démarrée.
 */
function readSupabaseStatus() {
  const output = execFileSync('pnpm', ['exec', 'supabase', 'status', '-o', 'json'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    shell: process.platform === 'win32',
  });
  // La CLI peut écrire des avertissements avant le JSON : on part de la 1re accolade.
  return JSON.parse(output.slice(output.indexOf('{')));
}

/**
 * Variables d'environnement du serveur web pour la pile locale.
 *
 * @param {{ siteUrl: string, hibpApiUrl?: string, trustProxy?: boolean }} options
 *   Adresse du site, API Have I Been Pwned (bouchon en e2e), confiance dans
 *   `X-Forwarded-For` (e2e : permet de simuler des IP distinctes).
 * @returns {Record<string, string>} Les variables à ajouter à l'environnement.
 */
export function localSupabaseEnvironment({ siteUrl, hibpApiUrl, trustProxy = false }) {
  const status = readSupabaseStatus();
  return {
    SUPABASE_URL: status.API_URL,
    SUPABASE_ANON_KEY: status.ANON_KEY,
    SUPABASE_SERVICE_ROLE_KEY: status.SERVICE_ROLE_KEY,
    LUEUR_SERVER_SECRET: LOCAL_DEVELOPMENT_SERVER_SECRET,
    LUEUR_SITE_URL: siteUrl,
    LUEUR_TRUST_PROXY: trustProxy ? 'true' : 'false',
    ...(hibpApiUrl === undefined ? {} : { LUEUR_HIBP_API_URL: hibpApiUrl }),
    // Mailpit de la pile locale (port SMTP exposé par supabase/config.jsonc,
    // `local_smtp.smtp_port`) : en clair, sur l'adresse de bouclage seulement.
    LUEUR_SMTP_HOST: '127.0.0.1',
    LUEUR_SMTP_PORT: String(LOCAL_MAILPIT_SMTP_PORT),
    LUEUR_SMTP_TLS: 'none',
    LUEUR_MAIL_FROM: 'securite@lueur.localhost',
    // Secret présenté à l'Edge Function de révélation locale (ADR 0052).
    LUEUR_REVEAL_CALLER_SECRET: LOCAL_REVEAL_CALLER_SECRET,
  };
}

// Lancé comme programme : `next dev` avec la configuration locale.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const environment = localSupabaseEnvironment({ siteUrl: 'http://127.0.0.1:3000' });
  const child = spawn(
    'pnpm',
    ['exec', 'next', 'dev', '--hostname', '127.0.0.1', '--port', '3000'],
    {
      stdio: 'inherit',
      shell: process.platform === 'win32',
      env: { ...process.env, ...environment },
    },
  );
  child.on('exit', (code) => {
    process.exitCode = code ?? 1;
  });
}
