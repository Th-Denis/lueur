/**
 * Régénère `vendor/shared-secret.js` (copie de `@lueur/crypto/shared-secret`
 * servie à l'Edge Function, voir `src/vendor-bundle.ts` ; ADR 0052, D2). À
 * lancer après toute modification de `packages/crypto/src/shared-secret.ts` :
 * `pnpm --filter @lueur/edge-functions vendor:shared-secret`.
 *
 * Le test `src/deno-imports.test.ts` reconstruit ce fichier et exige qu'il
 * soit identique à celui versionné : un oubli de régénération fait échouer
 * `pnpm test`.
 *
 * Exécuté directement par Node (types retirés à la volée), sans étape de
 * build : le script n'a pas d'autre dépendance que Rolldown.
 */
import { mkdir, writeFile } from 'node:fs/promises';

import { buildSharedSecretBundle, SHARED_SECRET_BUNDLE_PATH } from '../src/vendor-bundle.ts';

const target = new URL(`../${SHARED_SECRET_BUNDLE_PATH}`, import.meta.url);
await mkdir(new URL('.', target), { recursive: true });
await writeFile(target, await buildSharedSecretBundle(), 'utf8');
