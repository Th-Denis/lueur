/**
 * Mémoïsation le temps d'UN rendu de page serveur (optimisation des
 * allers-retours, ADR 0034).
 *
 * Problème : une page enchaîne sa garde (`requireSignedInPage`, puis
 * `requireVerifiedDevicePage`) et un ou plusieurs cas d'usage, qui
 * revérifient chacun la session, relisent les facteurs MFA, le pseudo ou
 * l'état des clés. Avec la base à Stockholm et le serveur à Paris, chaque
 * relecture coûte un aller-retour de 50 à 80 ms.
 *
 * Solution : ces lectures passent par `memoizeDuringRender`, qui partage la
 * MÊME promesse entre tous les appelants d'un même rendu.
 *
 * Pourquoi c'est sûr :
 * - la portée est celle de `cache()` de React côté serveur, c'est-à-dire la
 *   requête de rendu en cours (Flight). Hors d'un rendu (action serveur,
 *   route API, proxy), `cache()` ne mémorise RIEN : chaque appel recalcule
 *   (vérifié dans le code de React : `getCacheForType` crée une table neuve
 *   quand aucune requête n'est active). Une action qui change la session
 *   (connexion, étape MFA, déconnexion) relit donc toujours l'état réel ;
 * - un rendu ne peut pas modifier la session (un composant serveur ne pose
 *   pas de cookie) : la valeur lue au début du rendu reste la bonne jusqu'à
 *   la fin ;
 * - la clé inclut ce qui distingue la lecture (compte, session) : deux
 *   lectures différentes ne se confondent jamais.
 *
 * Une lecture en échec (promesse rejetée ou `null`) est aussi partagée : le
 * rendu échoue ou refuse une seule fois, de façon cohérente (refus fermé).
 */
import 'server-only';

import { cache } from 'react';

/**
 * Table des lectures du rendu en cours. Hors rendu, `cache()` rappelle la
 * fonction à chaque fois : une table neuve, donc aucune mémoïsation.
 */
const renderStore = cache((): Map<string, Promise<unknown>> => new Map());

/**
 * Exécute une lecture une seule fois par rendu de page serveur.
 *
 * @param key - Clé de la lecture : nature, compte, session (jamais de
 *   donnée sensible, elle ne sort pas de la mémoire du serveur).
 * @param read - Lecture à faire si elle n'a pas encore été lancée.
 * @returns La promesse partagée de la lecture.
 * @example
 * ```ts
 * const session = await memoizeDuringRender('auth:claims', () => readClaims());
 * ```
 */
export function memoizeDuringRender<T>(key: string, read: () => Promise<T>): Promise<T> {
  const store = renderStore();
  const existing = store.get(key);
  if (existing !== undefined) {
    return existing as Promise<T>;
  }
  const pending = read();
  store.set(key, pending);
  return pending;
}
