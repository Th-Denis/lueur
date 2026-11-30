/**
 * Configuration Playwright (tests end-to-end de l'app web).
 *
 * Pourquoi tester un build de production (`next build && next start`) et non
 * le serveur de développement : la CSP de production est plus stricte, c'est
 * elle que les utilisateurs reçoivent et qu'il faut vérifier.
 *
 * Authentification (étape 3b) : les tests parlent à la pile Supabase LOCALE
 * (GoTrue, PostgREST, Mailpit pour lire les emails), qui doit être démarrée
 * (`pnpm db:start`). Ses URL et clés de développement sont lues par
 * `supabase status`, sans aucun fichier de secrets. Have I Been Pwned est
 * remplacé par un bouchon local (e2e/support/hibp-stub.mjs).
 *
 * Pourquoi 127.0.0.1 et non localhost : l'URL de retour des liens reçus par
 * email doit correspondre exactement à celle autorisée dans
 * supabase/config.jsonc, et les cookies sont propres à un nom d'hôte.
 */
import { defineConfig, devices } from '@playwright/test';

import { NOTIFICATION_DISPATCH_SECRET } from './e2e/support/local-stack';
import { localSupabaseEnvironment } from './scripts/local-supabase-config.mjs';

const PORT = 3100;
const HIBP_STUB_PORT = 3199;
const BASE_URL = `http://127.0.0.1:${String(PORT)}`;
const isCi = process.env['CI'] === 'true';

/**
 * Variables du serveur testé. Sans pile Supabase locale, seuls les tests qui
 * n'en ont pas besoin (en-têtes de sécurité) peuvent passer : les tests
 * d'authentification échoueront alors explicitement.
 */
function serverEnvironment(): Record<string, string> {
  try {
    return localSupabaseEnvironment({
      siteUrl: BASE_URL,
      hibpApiUrl: `http://127.0.0.1:${String(HIBP_STUB_PORT)}`,
      // Permet aux tests de simuler des IP distinctes (X-Forwarded-For).
      trustProxy: true,
    });
  } catch {
    return {};
  }
}

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: isCi,
  retries: isCi ? 1 : 0,
  reporter: isCi ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: BASE_URL,
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    {
      command: `node e2e/support/hibp-stub.mjs ${String(HIBP_STUB_PORT)}`,
      port: HIBP_STUB_PORT,
      reuseExistingServer: !isCi,
    },
    {
      command: `pnpm build && pnpm start --hostname 127.0.0.1 --port ${String(PORT)}`,
      url: BASE_URL,
      reuseExistingServer: !isCi,
      timeout: 180_000,
      env: {
        ...serverEnvironment(),
        // Active la route interne du planificateur des notifications (7b-1)
        // avec un secret de test assemblé à l'exécution (aucun fichier de
        // configuration secrète).
        LUEUR_NOTIFICATION_DISPATCH_SECRET: NOTIFICATION_DISPATCH_SECRET,
      },
    },
  ],
});
