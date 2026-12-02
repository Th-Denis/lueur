/**
 * Cache des images sources des vignettes « Avant l'envoi » (ADR 0033, suivi
 * N5), sans DOM : fonctions pures autour d'un chargeur injecté, testées à
 * part.
 *
 * Le problème réglé : chaque vignette décodait le fichier ENTIER (jusqu'à
 * 25 Mio de photo), à chaque changement de retouches, et jusqu'à 5 vignettes
 * le faisaient en même temps. Sur un téléphone modeste, cela coûtait des
 * centaines de Mo de mémoire.
 *
 * Deux garanties :
 *
 * 1. **Un chargement par fichier.** Le résultat (ou l'échec) est gardé par
 *    fichier, dans une `WeakMap` : changer les retouches redessine la
 *    vignette depuis l'image réduite, sans redécoder. Pourquoi une
 *    `WeakMap` : quand le fichier quitte la sélection, plus rien ne le
 *    référence et son image réduite part avec lui, sans liste à vider.
 * 2. **Un chargement à la fois.** Les chargements passent en file : un seul
 *    décodage complet occupe la mémoire à un instant donné, quel que soit le
 *    nombre de photos choisies.
 */

/** Cache d'images sources, une par fichier. */
export interface ThumbSourceCache<T> {
  /**
   * Image source d'un fichier : chargée au premier appel (après les
   * chargements déjà en file), puis la même promesse à chaque appel suivant.
   *
   * @param file - Fichier choisi.
   * @returns La promesse de l'image (rejetée si le fichier est illisible).
   */
  readonly get: (file: Blob) => Promise<T>;
}

/**
 * Crée un cache d'images sources.
 *
 * @param load - Chargement d'un fichier (décodage puis réduction) ; jamais
 *   appelé deux fois pour le même fichier, ni deux fois en même temps.
 * @returns Le cache.
 * @example
 * ```ts
 * const cache = createThumbSourceCache((file) => decodeReducedPhoto(file, 768));
 * const source = await cache.get(file);
 * ```
 */
export function createThumbSourceCache<T>(load: (file: Blob) => Promise<T>): ThumbSourceCache<T> {
  const results = new WeakMap<Blob, Promise<T>>();
  // Fin du dernier chargement en file : le suivant attend qu'il soit réglé,
  // réussi ou non (un fichier illisible ne bloque pas les autres).
  let tail: Promise<unknown> = Promise.resolve();
  return {
    get: (file) => {
      const known = results.get(file);
      if (known !== undefined) {
        return known;
      }
      const result = tail.then(() => load(file));
      // Échec gardé lui aussi : un fichier illisible n'est pas redécodé à
      // chaque retouche.
      tail = result.catch(() => undefined);
      results.set(file, result);
      return result;
    },
  };
}
