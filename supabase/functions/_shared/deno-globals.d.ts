/**
 * Déclarations minimales des globales de Deno utilisées par les Edge Functions
 * (étape 6, ADR 0018, D5).
 *
 * Pourquoi : Deno n'est pas installé dans la CI ; le code est vérifié par le
 * TypeScript du monorepo. Seules les deux API réellement appelées sont
 * déclarées, avec leur signature réelle (https://docs.deno.com/api/deno/) :
 * toute autre API de Deno ferait échouer le typecheck, ce qui est voulu.
 */
declare namespace Deno {
  /** Variables d'environnement du processus. */
  interface Env {
    /**
     * @param key - Nom de la variable.
     * @returns Sa valeur, ou `undefined` si elle est absente.
     */
    get(key: string): string | undefined;
  }

  /** Variables d'environnement fournies par Supabase (URL, clés). */
  const env: Env;

  /**
   * Sert les requêtes HTTP avec le gestionnaire donné.
   *
   * @param handler - Traitement d'une requête.
   */
  function serve(handler: (request: Request) => Response | Promise<Response>): unknown;
}
