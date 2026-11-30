/**
 * Régénère `vendor/zod.js` (copie de zod servie à l'Edge Function, voir
 * `src/vendor-bundle.ts`). À lancer après toute mise à jour de `zod` dans le
 * catalogue pnpm : `pnpm --filter @lueur/edge-functions vendor:zod`.
 *
 * Pourquoi lire la version dans `node_modules/zod/package.json` : c'est la
 * copie réellement installée par pnpm (empreinte du lockfile) qui est
 * construite ; l'en-tête du fichier produit doit nommer cette version-là, et
 * le test `src/deno-imports.test.ts` la relit de la même façon.
 *
 * Exécuté directement par Node (types retirés à la volée), sans étape de
 * build : le script n'a pas d'autre dépendance que Rolldown.
 */
import { mkdir, writeFile } from 'node:fs/promises';

import zodManifest from '../node_modules/zod/package.json' with { type: 'json' };
import { buildZodBundle, ZOD_BUNDLE_PATH } from '../src/vendor-bundle.ts';

const target = new URL(`../${ZOD_BUNDLE_PATH}`, import.meta.url);
await mkdir(new URL('.', target), { recursive: true });
await writeFile(target, await buildZodBundle(zodManifest.version), 'utf8');
