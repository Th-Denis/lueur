/**
 * Mémoire des photos et vidéos déjà déchiffrées d'une visionneuse ouverte
 * (ADR 0042, option B).
 *
 * Pourquoi : sans elle, revenir sur la photo précédente la retéléchargeait et
 * la redéchiffrait, et l'enchaînement « photo → porte → photo » cassait toute
 * transition. Avec elle, une photo déjà affichée pendant cette ouverture de la
 * visionneuse revient aussitôt, déjà décodée.
 *
 * Garde-fous (relecture de sécurité, à conserver) :
 * - la mémoire ne vit que le temps de la visionneuse : `clear` révoque TOUTES
 *   les URL `blob:` à la fermeture (démontage) ;
 * - elle est bornée (`MAX_CACHED_MEDIA`) : au-delà, la plus anciennement
 *   affichée est révoquée, jamais celle que l'on vient d'ajouter ;
 * - elle ne reçoit que des médias déjà révélés, déchiffrés et vérifiés par
 *   `SlotDoor` : aucun préchargement, aucune photo non révélée (règle 3) ;
 * - elle ne contient que des URL `blob:` locales, jamais d'URL signée
 *   (règle 11), et ne journalise rien.
 *
 * Module sans React : testé seul (media-cache.test.ts).
 */
import type { MediaType } from '@lueur/core';

/**
 * Nombre maximal de médias gardés en mémoire par une visionneuse ouverte.
 *
 * Pourquoi 8 : un jour compte rarement plus de quelques photos (jusqu'à 5 par
 * calendrier, ADR 0026), et chaque image déchiffrée occupe plusieurs
 * mégaoctets ; au-delà, revenir très loin en arrière retélécharge, ce qui
 * reste correct.
 */
export const MAX_CACHED_MEDIA = 8;

/** Dimensions intrinsèques d'une image décodée, en pixels. */
export interface MediaSize {
  /** Largeur naturelle. */
  readonly width: number;
  /** Hauteur naturelle. */
  readonly height: number;
}

/** Média déchiffré, prêt à être affiché. */
export interface CachedMedia {
  /** Item du média : il n'est montré que sur l'étape de sa case. */
  readonly itemId: string;
  /** URL `blob:` du média déchiffré, révoquée par la mémoire. */
  readonly url: string;
  /** Type signé de l'item déchiffré : image ou lecteur vidéo (ADR 0037). */
  readonly mediaType: MediaType;
  /**
   * Dimensions de l'image décodée, ou `null` (vidéo, ou décodage impossible) :
   * posées sur l'`<img>`, elles réservent sa place avant l'affichage.
   */
  readonly size: MediaSize | null;
}

/** Mémoire bornée des médias d'une visionneuse. */
export interface MediaCache {
  /**
   * Média d'un item, s'il est en mémoire ; le marque comme le plus récent.
   *
   * @param itemId - Item cherché.
   * @returns Le média, ou `undefined`.
   */
  readonly get: (itemId: string) => CachedMedia | undefined;
  /**
   * Ajoute (ou remplace) le média d'un item. L'URL remplacée et celles qui
   * dépassent le plafond sont révoquées.
   *
   * @param media - Média déchiffré.
   */
  readonly put: (media: CachedMedia) => void;
  /** Révoque toutes les URL et vide la mémoire (fermeture). */
  readonly clear: () => void;
  /** Nombre de médias en mémoire (tests et contrôle). */
  readonly size: () => number;
}

/**
 * Crée une mémoire bornée, dans l'ordre du dernier affichage (LRU).
 *
 * Pourquoi une `Map` : elle garde l'ordre d'insertion ; retirer puis remettre
 * une entrée la place en dernier, et la première est la plus ancienne.
 *
 * @param revoke - Révocation d'une URL (par défaut `URL.revokeObjectURL`),
 *   remplaçable dans les tests.
 * @param max - Plafond (par défaut `MAX_CACHED_MEDIA`, au moins 1).
 * @returns La mémoire.
 * @example
 * ```ts
 * const cache = createMediaCache();
 * cache.put({ itemId, url, mediaType: 'photo', size: { width, height } });
 * cache.get(itemId); // le média, déjà décodé
 * cache.clear(); // fermeture : tout est révoqué
 * ```
 */
export function createMediaCache(
  revoke: (url: string) => void = (url) => {
    URL.revokeObjectURL(url);
  },
  max: number = MAX_CACHED_MEDIA,
): MediaCache {
  const limit = Math.max(1, Math.floor(max));
  const entries = new Map<string, CachedMedia>();
  return {
    get(itemId) {
      const media = entries.get(itemId);
      if (media !== undefined) {
        // Remis en dernier : c'est désormais le plus récemment affiché.
        entries.delete(itemId);
        entries.set(itemId, media);
      }
      return media;
    },
    put(media) {
      const previous = entries.get(media.itemId);
      entries.delete(media.itemId);
      // Une même URL remise ne doit pas être révoquée sous les yeux de l'appelant.
      if (previous !== undefined && previous.url !== media.url) {
        revoke(previous.url);
      }
      entries.set(media.itemId, media);
      // Au-delà du plafond, la plus ancienne part ; jamais celle qu'on ajoute
      // (elle est en dernier, et le plafond vaut au moins 1).
      while (entries.size > limit) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) {
          break;
        }
        const evicted = entries.get(oldest);
        entries.delete(oldest);
        if (evicted !== undefined) {
          revoke(evicted.url);
        }
      }
    },
    clear() {
      for (const media of entries.values()) {
        revoke(media.url);
      }
      entries.clear();
    },
    size() {
      return entries.size;
    },
  };
}
