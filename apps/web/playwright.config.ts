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
 * Web push (étape 7b-2) : le service de push du navigateur est remplacé par
 * un faux service local (e2e/support/push-stub.mjs), et le serveur testé
 * reçoit des clés VAPID tirées à l'exécution (e2e/support/push-service.ts),
 * sans aucun fichier de secrets.
 *
 * Pourquoi 127.0.0.1 et non localhost : l'URL de retour des liens reçus par
 * email doit correspondre exactement à celle autorisée dans
 * supabase/config.jsonc, et les cookies sont propres à un nom d'hôte.
 */
import { defineConfig, devices } from '@playwright/test';

import { NOTIFICATION_DISPATCH_SECRET, OPS_ALERT_EMAIL } from './e2e/support/local-stack';
import {
  E2E_VAPID_SUBJECT,
  e2eVapidKeys,
  PUSH_STUB_ORIGIN,
  PUSH_STUB_PORT,
} from './e2e/support/push-service';
import { localSupabaseEnvironment } from './scripts/local-supabase-config.mjs';

const PORT = 3100;
const HIBP_STUB_PORT = 3199;
const BASE_URL = `http://127.0.0.1:${String(PORT)}`;
const isCi = process.env['CI'] === 'true';
/** Clés VAPID de ce lancement (tirées une fois, partagées avec les tests). */
const VAPID_KEYS = e2eVapidKeys();

/**
 * Variables du serveur testé, dont le secret d'appel de l'Edge Function de
 * révélation (`LUEUR_REVEAL_CALLER_SECRET`, ADR 0052), fourni par
 * `localSupabaseEnvironment`. Sans pile Supabase locale, seuls les tests qui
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
    // Le site enregistre /sw.js sur toutes les pages (ADR 0029) ; ses
    // navigations passeraient par lui, hors de portée de `page.route`. Les
    // tests du service worker (push, hors ligne) l'autorisent explicitement.
    serviceWorkers: 'block',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    {
      command: `node e2e/support/hibp-stub.mjs ${String(HIBP_STUB_PORT)}`,
      port: HIBP_STUB_PORT,
      reuseExistingServer: !isCi,
    },
    {
      command: `node e2e/support/push-stub.mjs ${String(PUSH_STUB_PORT)}`,
      port: PUSH_STUB_PORT,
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
        // Active le web push (7b-2) avec des clés de test tirées à
        // l'exécution, et le faux service de push local.
        LUEUR_VAPID_PUBLIC_KEY: VAPID_KEYS.publicKey,
        LUEUR_VAPID_PRIVATE_KEY: VAPID_KEYS.privateKey,
        LUEUR_VAPID_SUBJECT: E2E_VAPID_SUBJECT,
        LUEUR_PUSH_TEST_ORIGIN: PUSH_STUB_ORIGIN,
        // Alertes sur comportements anormaux (8c, ADR 0040) : adresse
        // d'exploitation factice, lue dans Mailpit par maintenance.spec.ts.
        LUEUR_OPS_ALERT_EMAIL: OPS_ALERT_EMAIL,
      },
    },
  ],
});
