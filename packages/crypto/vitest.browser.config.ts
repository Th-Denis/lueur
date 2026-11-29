/**
 * Configuration Vitest de packages/crypto en mode navigateur (Chromium).
 *
 * Rôle (plan de développement, étape 2) : exécuter, dans un vrai navigateur,
 * la suite de conformité et les vecteurs officiels, pour prouver que
 * libsodium compilé en WebAssembly s'y comporte exactement comme dans Node
 * et sur mobile.
 *
 * Seuls les fichiers sans API propre à Node (Buffer, fs) sont inclus, plus
 * les tests propres au navigateur (`*.browser-test.ts` : IndexedDB).
 * Lancement : `pnpm --filter @lueur/crypto test:browser` (Chromium installé
 * par `playwright install chromium`).
 */
import { playwright } from '@vitest/browser-playwright';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: [
      'src/conformance/conformance-suite.test.ts',
      'src/vectors.test.ts',
      'src/constants.test.ts',
      // Coffre local des clés (IndexedDB, WebCrypto) : navigateur uniquement.
      'src/web/*.browser-test.ts',
    ],
    testTimeout: 60_000,
    browser: {
      enabled: true,
      headless: true,
      provider: playwright(),
      instances: [{ browser: 'chromium' }],
    },
  },
});
