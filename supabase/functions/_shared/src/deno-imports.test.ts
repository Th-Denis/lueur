/**
 * Dépendances de l'Edge Function (étape 6, ADR 0018, D5 ; relecture de
 * sécurité B1 ; règle 9).
 *
 * Pourquoi : edge-runtime résout les spécificateurs distants (`npm:`, `jsr:`,
 * `https:`) au démarrage, hors du lockfile pnpm, et ignore `deno.lock`. La
 * fonction n'importe donc aucun paquet distant : `zod` est servi depuis
 * `vendor/zod.js`, construit à partir de la copie installée par pnpm
 * (empreinte du lockfile). Ces tests imposent :
 * - que `deno.json` ne déclare que cette copie locale ;
 * - qu'aucun fichier de la fonction n'importe autre chose qu'un chemin
 *   relatif ou `zod` ;
 * - que `vendor/zod.js` soit EXACTEMENT ce que produit la construction à
 *   partir de la version installée (une mise à jour de zod sans régénération
 *   échoue ici), qu'il soit autonome et en ASCII seulement.
 *
 * Pourquoi des imports `?raw` et JSON plutôt que `node:fs` : le paquet n'a
 * pas les types de Node, volontairement (le code tourne sous Deno).
 */
import { describe, expect, it } from 'vitest';

import zodManifest from '../node_modules/zod/package.json' with { type: 'json' };
import denoJson from '../../reveal-item/deno.json' with { type: 'json' };
import committedBundle from '../vendor/zod.js?raw';
import revealEntry from '../../reveal-item/index.ts?raw';
import mainSource from './main.ts?raw';
import handlerSource from './reveal-item.ts?raw';
import { buildZodBundle } from './vendor-bundle.ts';

/** Spécificateurs importés par un fichier source (`import … from '…'`). */
function importedSpecifiers(source: string): string[] {
  return Array.from(source.matchAll(/\bfrom\s+'([^']+)'/g), (match) => match[1] ?? '');
}

describe('deno.json de reveal-item', () => {
  it('ne déclare que la copie locale de zod, aucun paquet distant ni lockfile ignoré', () => {
    expect(denoJson).toEqual({ imports: { zod: '../_shared/vendor/zod.js' } });
  });
});

describe('imports du code servi par Deno', () => {
  it.each([
    ['reveal-item/index.ts', revealEntry],
    ['_shared/src/main.ts', mainSource],
    ['_shared/src/reveal-item.ts', handlerSource],
  ])('%s n’importe que des chemins relatifs ou zod', (_name, source) => {
    for (const specifier of importedSpecifiers(source)) {
      expect(specifier === 'zod' || specifier.startsWith('./') || specifier.startsWith('../')).toBe(
        true,
      );
    }
  });
});

describe('vendor/zod.js', () => {
  it('est autonome : aucun import ni require', () => {
    expect(committedBundle).not.toMatch(/^\s*import\s/m);
    expect(committedBundle).not.toMatch(/\brequire\(/);
  });

  it('ne contient que de l’ASCII imprimable (Trojan Source)', () => {
    expect(/^[\t\n\x20-\x7E]*$/.test(committedBundle)).toBe(true);
  });

  it(`est la construction exacte de zod ${zodManifest.version} installé par pnpm`, async () => {
    expect(await buildZodBundle(zodManifest.version)).toBe(committedBundle);
  }, 60_000);
});
