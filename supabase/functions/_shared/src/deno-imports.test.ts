/**
 * Dépendances de l'Edge Function (étape 6, ADR 0018, D5 ; relecture de
 * sécurité B1 ; règle 9).
 *
 * Pourquoi : edge-runtime résout les spécificateurs distants (`npm:`, `jsr:`,
 * `https:`) au démarrage, hors du lockfile pnpm, et ignore `deno.lock`. La
 * fonction n'importe donc aucun paquet distant : `zod` est servi depuis
 * `vendor/zod.js`, construit à partir de la copie installée par pnpm
 * (empreinte du lockfile), et la comparaison du secret de l'appelant depuis
 * `vendor/shared-secret.js`, construit à partir de
 * `packages/crypto/src/shared-secret.ts` (ADR 0052). Ces tests imposent :
 * - que `deno.json` ne déclare que ces copies locales ;
 * - qu'aucun fichier de la fonction n'importe autre chose qu'un chemin
 *   relatif, `zod` ou `@lueur/crypto/shared-secret` ;
 * - que chaque fichier vendorisé soit EXACTEMENT ce que produit sa
 *   construction (une mise à jour de zod, ou une modification du module de
 *   `packages/crypto`, sans régénération échoue ici), qu'il soit autonome et
 *   en ASCII seulement.
 *
 * Pourquoi des imports `?raw` et JSON plutôt que `node:fs` : le paquet n'a
 * pas les types de Node, volontairement (le code tourne sous Deno).
 */
import { describe, expect, it } from 'vitest';

import zodManifest from '../node_modules/zod/package.json' with { type: 'json' };
import denoJson from '../../reveal-item/deno.json' with { type: 'json' };
import committedSharedSecretBundle from '../vendor/shared-secret.js?raw';
import committedBundle from '../vendor/zod.js?raw';
import revealEntry from '../../reveal-item/index.ts?raw';
import mainSource from './main.ts?raw';
import handlerSource from './reveal-item.ts?raw';
import { buildSharedSecretBundle, buildZodBundle } from './vendor-bundle.ts';

/** Spécificateurs nus permis : uniquement les copies locales de `deno.json`. */
const ALLOWED_BARE_SPECIFIERS = new Set(['zod', '@lueur/crypto/shared-secret']);

/** Spécificateurs importés par un fichier source (`import … from '…'`). */
function importedSpecifiers(source: string): string[] {
  return Array.from(source.matchAll(/\bfrom\s+'([^']+)'/g), (match) => match[1] ?? '');
}

describe('deno.json de reveal-item', () => {
  it('ne déclare que les copies locales, aucun paquet distant ni lockfile ignoré', () => {
    expect(denoJson).toEqual({
      imports: {
        zod: '../_shared/vendor/zod.js',
        '@lueur/crypto/shared-secret': '../_shared/vendor/shared-secret.js',
      },
    });
  });
});

describe('imports du code servi par Deno', () => {
  it.each([
    ['reveal-item/index.ts', revealEntry],
    ['_shared/src/main.ts', mainSource],
    ['_shared/src/reveal-item.ts', handlerSource],
  ])('%s n’importe que des chemins relatifs ou les copies locales', (_name, source) => {
    for (const specifier of importedSpecifiers(source)) {
      expect(
        ALLOWED_BARE_SPECIFIERS.has(specifier) ||
          specifier.startsWith('./') ||
          specifier.startsWith('../'),
      ).toBe(true);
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

describe('vendor/shared-secret.js (ADR 0052)', () => {
  it('est autonome : aucun import ni require', () => {
    expect(committedSharedSecretBundle).not.toMatch(/^\s*import\s/m);
    expect(committedSharedSecretBundle).not.toMatch(/\brequire\(/);
  });

  it('ne contient que de l’ASCII imprimable (Trojan Source)', () => {
    expect(/^[\t\n\x20-\x7E]*$/.test(committedSharedSecretBundle)).toBe(true);
  });

  it('n’exporte que matchesSharedSecret', () => {
    expect(committedSharedSecretBundle).toMatch(/^export \{ matchesSharedSecret \};$/m);
  });

  it('est la construction exacte de packages/crypto/src/shared-secret.ts', async () => {
    expect(await buildSharedSecretBundle()).toBe(committedSharedSecretBundle);
  }, 60_000);
});
