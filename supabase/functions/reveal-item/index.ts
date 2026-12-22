/**
 * Edge Function `reveal-item` : seul guichet des fichiers chiffrés (étape 6,
 * ADR 0018, règle 3). Point d'entrée Deno, volontairement réduit à un appel :
 * le code testé vit dans `../_shared/src` (paquet `@lueur/edge-functions`).
 *
 * Aucun paquet distant (ADR 0018, D5) : `deno.json`, à côté, fait pointer
 * `zod` et `@lueur/crypto/shared-secret` vers leurs copies locales de
 * `../_shared/vendor/` ; le test
 * `_shared/src/deno-imports.test.ts` interdit tout autre import.
 */
import { serveRevealItem } from '../_shared/src/main.ts';

serveRevealItem();
