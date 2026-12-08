/**
 * Décodage d'une image déchiffrée AVANT son animation (ADR 0042).
 *
 * Pourquoi : une `<img>` qui reçoit une URL `blob:` se décode pendant
 * l'animation qui l'affiche ; la première image tombe dans un cadre vide, puis
 * la hauteur saute quand l'image arrive. `HTMLImageElement.decode()` attend que
 * l'image soit prête à peindre : l'animation part ensuite sans à-coup, et les
 * dimensions lues ici réservent sa place (`width` et `height` de l'`<img>`).
 *
 * Sécurité : ne touche qu'une URL `blob:` locale, déjà déchiffrée et vérifiée
 * par `loadMedia` ; aucun appel réseau, rien n'est journalisé.
 */
import type { MediaSize } from './received-month/media-cache';

/** Image minimale utilisée pour décoder (remplaçable dans les tests). */
export interface DecodableImage {
  /** Source à décoder. */
  src: string;
  /** Décodage : résolu quand l'image peut être peinte. */
  decode: () => Promise<void>;
  /** Largeur naturelle, connue après le décodage. */
  readonly naturalWidth: number;
  /** Hauteur naturelle, connue après le décodage. */
  readonly naturalHeight: number;
}

/**
 * Décode une image et lit ses dimensions.
 *
 * Un échec (format illisible par le navigateur, image corrompue) n'est pas une
 * erreur ici : l'image est affichée comme avant, sans dimensions réservées,
 * et le navigateur montre ce qu'il peut.
 *
 * @param url - URL `blob:` de l'image déchiffrée.
 * @param createImage - Fabrique de l'image (par défaut `new Image()`).
 * @returns Les dimensions naturelles, ou `null` si le décodage échoue ou si
 *   elles sont nulles.
 * @example
 * ```ts
 * const size = await decodeImage(result.url); // { width: 1200, height: 1600 }
 * ```
 */
export async function decodeImage(
  url: string,
  createImage: () => DecodableImage = () => new Image(),
): Promise<MediaSize | null> {
  const image = createImage();
  image.src = url;
  try {
    await image.decode();
  } catch {
    // Source retirée : l'image de travail ne retient plus l'URL déchiffrée.
    image.src = '';
    return null;
  }
  const { naturalWidth: width, naturalHeight: height } = image;
  // L'image de travail ne sert qu'à décoder et mesurer : elle lâche l'URL,
  // que seule la vue (puis sa mémoire) garde et révoque (relecture, N5).
  image.src = '';
  return width > 0 && height > 0 ? { width, height } : null;
}
