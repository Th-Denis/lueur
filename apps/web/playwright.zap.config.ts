/**
 * Configuration Playwright du scan OWASP ZAP (étape 8d-1, ADR 0043).
 *
 * Rôle : démarrer exactement la même application que les tests e2e (build de
 * production, bouchons HIBP et Web Push, variables de la pile Supabase locale)
 * puis exécuter le seul « test » `e2e/zap/zap-scan.zap.ts`, qui prépare un
 * compte de test et lance ZAP contre cette copie.
 *
 * Pourquoi une configuration à part plutôt qu'un projet de la configuration
 * e2e : le scan dure une vingtaine de minutes et ne doit tourner que dans son
 * propre job de CI (`pnpm --filter @lueur/web test:zap`), jamais avec la suite
 * e2e ordinaire. Le suffixe `.zap.ts` le tient hors du motif `*.spec.ts` de
 * cette dernière.
 */
import { defineConfig } from '@playwright/test';

import e2eConfig from './playwright.config';

export default defineConfig({
  ...e2eConfig,
  testDir: './e2e/zap',
  testMatch: '*.zap.ts',
  // Un seul test, long : pas de parallélisme ni de nouvel essai (un second
  // essai relancerait tout le scan).
  fullyParallel: false,
  workers: 1,
  retries: 0,
  // Démarrage de ZAP, exploration, scan passif puis actif (12 min au plus) et
  // rapport : 30 minutes laissent de la marge sans laisser un scan bloqué
  // occuper la CI indéfiniment.
  timeout: 30 * 60_000,
  reporter: 'list',
});
