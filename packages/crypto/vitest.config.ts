/**
 * Configuration Vitest de packages/crypto.
 *
 * Pourquoi des seuils de couverture à 100 % : la spec (section 8) exige une
 * couverture « proche de 100 % » pour la crypto. On part de 100 % et on
 * n'abaissera un seuil que de façon justifiée et documentée.
 *
 * Exclusions de couverture, chacune justifiée :
 * - `backend.native.ts` : ne s'exécute que sous React Native ; il est vérifié
 *   par la suite de conformité lancée dans l'app mobile (flow Maestro) ;
 * - `test-support.ts` : outils de test, jamais livrés ;
 * - `web/indexeddb-storage.ts` : ne s'exécute que dans un navigateur
 *   (IndexedDB) ; il est vérifié par la suite en mode navigateur
 *   (vitest.browser.config.ts, `*.browser-test.ts`, lancée en CI) ;
 * - `interop-vectors.ts`, `interop-inputs.ts` : données, sans logique.
 */
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    // Argon2id à 64 Mio est volontairement lent : marge pour les machines de CI.
    testTimeout: 30_000,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: [
        'src/**/*.test.ts',
        'src/sodium/backend.native.ts',
        'src/test-support.ts',
        'src/web/indexeddb-storage.ts',
        'src/**/*.browser-test.ts',
        'src/conformance/interop-vectors.ts',
        'src/conformance/interop-inputs.ts',
      ],
      thresholds: { lines: 100, functions: 100, branches: 100, statements: 100 },
    },
  },
});
