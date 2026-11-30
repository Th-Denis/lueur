/**
 * Construction de la copie de `zod` servie à l'Edge Function (étape 6,
 * relecture de sécurité B1 ; règle 9).
 *
 * Pourquoi : edge-runtime (Supabase) résout les spécificateurs `npm:` de
 * `deno.json` au démarrage, hors du lockfile pnpm, et ignore `deno.lock`
 * (vérifié : une empreinte fausse, puis un fichier illisible, n'empêchent pas
 * la fonction de démarrer). Une dépendance résolue ainsi échapperait aux
 * protections du monorepo (empreintes, `minimumReleaseAge`), dans une
 * fonction qui détient la clé service_role.
 *
 * La fonction n'importe donc AUCUN paquet distant : `deno.json` fait pointer
 * `zod` vers `../_shared/vendor/zod.js`, un seul fichier produit ici par
 * Rolldown à partir de `zod` tel qu'installé par pnpm (empreinte vérifiée
 * contre `pnpm-lock.yaml`). Le test `deno-imports.test.ts` reconstruit ce
 * fichier et exige qu'il soit identique à celui versionné : une mise à jour
 * de `zod` dans le catalogue sans régénération fait échouer `pnpm test`.
 */
import { rolldown } from 'rolldown';

/** Chemin du fichier produit, relatif au paquet `_shared`. */
export const ZOD_BUNDLE_PATH = 'vendor/zod.js';

/** Module d'entrée : réexporte exactement ce que le code de la fonction importe. */
const ENTRY_ID = '\0lueur-zod-entry';

/** Barre oblique inverse suivie de `u` (écrite en deux morceaux, par lisibilité). */
const UNICODE_ESCAPE = '\\' + 'u';

/**
 * Remplace tout caractère non ASCII par ses séquences d'échappement UTF-16.
 *
 * Pourquoi : les traductions de zod contiennent des caractères invisibles
 * (antiliaison U+200C des locales persane et autres) qu'un fichier versionné
 * ne doit pas porter en clair (attaque Trojan Source, contrôle des
 * caractères invisibles). L'échappement `\uXXXX` est valide partout où un tel
 * caractère peut apparaître dans ce code (chaînes, gabarits, expressions
 * régulières, identifiants, commentaires) ; c'est ce que fait esbuild par
 * défaut (`charset: 'ascii'`).
 *
 * @param code - Code produit.
 * @returns Le même code, en ASCII seulement.
 */
function toAscii(code: string): string {
  return code.replace(/[^\p{ASCII}]/gu, (character) =>
    Array.from(
      { length: character.length },
      (_, index) => UNICODE_ESCAPE + character.charCodeAt(index).toString(16).padStart(4, '0'),
    ).join(''),
  );
}

/**
 * Produit le contenu de `vendor/zod.js`.
 *
 * @param zodVersion - Version installée (inscrite dans l'en-tête du fichier).
 * @returns Le code ESM, autonome (aucun import), à fins de ligne LF.
 * @throws {Error} si Rolldown produit plus d'un fichier (changement de zod à
 *   examiner avant toute régénération), ou si la construction échoue.
 * @example
 * ```ts
 * const code = await buildZodBundle('4.6.7');
 * ```
 */
export async function buildZodBundle(zodVersion: string): Promise<string> {
  const bundle = await rolldown({
    input: ENTRY_ID,
    // Résolution depuis le paquet `_shared` (son node_modules pnpm). Le
    // remplacement retire la barre oblique initiale des chemins Windows
    // (`/C:/…` devient `C:/…`), que `URL.pathname` ajoute.
    cwd: new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'),
    plugins: [
      {
        name: 'lueur-zod-entry',
        resolveId(id) {
          return id === ENTRY_ID ? ENTRY_ID : null;
        },
        load(id) {
          return id === ENTRY_ID ? "export { z } from 'zod';\n" : null;
        },
      },
    ],
    // Aucune dépendance laissée externe : le fichier doit être autonome.
    external: [],
  });
  try {
    const { output } = await bundle.generate({ format: 'esm', minify: false });
    // Un seul fichier attendu : tout autre résultat (découpage, ressource)
    // trahirait un changement de zod à examiner.
    if (output.length !== 1) {
      throw new Error('Construction de zod inattendue.');
    }
    const [chunk] = output;
    const header =
      `// Fichier PRODUIT par \`pnpm --filter @lueur/edge-functions vendor:zod\` : ne pas modifier.\n` +
      `// zod ${zodVersion} (licence MIT, https://github.com/colinhacks/zod), tel qu'installé par\n` +
      `// pnpm (empreinte de pnpm-lock.yaml), en un seul fichier pour l'Edge Function\n` +
      `// reveal-item (relecture de sécurité de l'étape 6, B1 ; voir src/vendor-bundle.ts).\n`;
    return toAscii(header + chunk.code).replace(/\r\n/g, '\n');
  } finally {
    await bundle.close();
  }
}
