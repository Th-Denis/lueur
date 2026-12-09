/**
 * Configuration Playwright des tests de charge (étape 8d-2, ADR 0044).
 *
 * Rôle : reprend la configuration e2e (build de production, pile Supabase
 * locale, IP simulées par X-Forwarded-For) et ne lance que le harnais
 * `e2e/load/*.load.ts`, hors de la suite e2e ordinaire.
 */
import { defineConfig } from '@playwright/test';

import e2eConfig from './playwright.config';

export default defineConfig({
  ...e2eConfig,
  testDir: './e2e/load',
  testMatch: '*.load.ts',
  // Un seul test, long : un second essai referait toute la préparation et
  // fausserait la comparaison entre passes.
  fullyParallel: false,
  workers: 1,
  retries: 0,
  // Préparation (deux comptes réels, dix envois, 99 copies) puis k6 : une
  // vingtaine de minutes sur la CI, sous le délai du job (40 min).
  timeout: 25 * 60_000,
  reporter: 'list',
});
