/**
 * Configuration Vitest de l'app web (tests unitaires).
 *
 * Pourquoi limiter aux fichiers `src/**\/*.test.ts` : les tests end-to-end du
 * dossier `e2e/` sont exécutés par Playwright, pas par Vitest.
 *
 * Pourquoi l'alias de `server-only` : voir vitest.server-only-stub.ts.
 */
import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // `server-only` n'a de sens que dans le bundle serveur de Next.js : en
    // test unitaire, on le remplace par un module vide.
    alias: {
      'server-only': fileURLToPath(new URL('./vitest.server-only-stub.ts', import.meta.url)),
    },
  },
  test: {
    include: ['src/**/*.test.ts'],
  },
});
