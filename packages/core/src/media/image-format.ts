/**
 * Reconnaissance du format réel d'une image et calcul des dimensions cibles
 * (étape 5c-2, ADR 0017 ; specs, section 5 « Formats de médias »).
 *
 * Pourquoi la signature binaire et pas l'extension ni le type annoncé : le nom
 * et le type MIME d'un fichier sont choisis par l'expéditeur ; seuls ses
 * premiers octets disent ce qu'il est (specs : « Le type réel du fichier est
 * vérifié (signature binaire), pas seulement son extension »).
 *
 * Fonctions pures, sans API de plateforme : le web les utilise aujourd'hui, le
 * mobile les réutilisera (le décodage et le redimensionnement, eux, sont
 * propres à chaque plateforme).
 */

/** Formats acceptés en V1 (specs). */
export type ImageFormat = 'jpeg' | 'png' | 'heic';

/** Nombre d'octets à lire au début du fichier pour reconnaître son format. */
export const IMAGE_SIGNATURE_BYTES = 64;

/** Signature PNG (RFC 2083) : 89 50 4E 47 0D 0A 1A 0A. */
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

/**
 * Marques HEIF d'une image HEIC (ISO/IEC 23008-12) : `heic`, `heix`, `heim`,
 * `heis` (HEVC), `hevc`, `hevx` (séquences), `mif1` et `msf1` (marques
 * génériques HEIF, utilisées aussi par certains appareils pour du HEIC).
 * Le décodage dira ensuite si l'image est réellement lisible.
 */
const HEIF_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'msf1']);

/**
 * Marques principales AVIF (`avif` image, `avis` séquence) : un AVIF annonce
 * aussi `mif1` parmi ses marques compatibles, mais ce n'est pas un format
 * accepté en V1 (specs : JPEG, PNG, HEIC).
 */
const AVIF_BRANDS = new Set(['avif', 'avis']);

/**
 * Lit 4 octets ASCII.
 *
 * @param bytes - Octets.
 * @param offset - Position.
 * @returns Le texte, ou `''` si les octets manquent.
 */
function ascii4(bytes: Uint8Array, offset: number): string {
  if (bytes.length < offset + 4) {
    return '';
  }
  return String.fromCharCode(
    bytes[offset] ?? 0,
    bytes[offset + 1] ?? 0,
    bytes[offset + 2] ?? 0,
    bytes[offset + 3] ?? 0,
  );
}

/**
 * Reconnaît le format d'une image à ses premiers octets.
 *
 * @param bytes - Début du fichier (`IMAGE_SIGNATURE_BYTES` suffisent).
 * @returns `jpeg`, `png`, `heic`, ou `null` pour tout autre contenu.
 * @example
 * ```ts
 * detectImageFormat(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])); // 'jpeg'
 * ```
 */
export function detectImageFormat(bytes: Uint8Array): ImageFormat | null {
  // JPEG : FF D8 FF (début d'image puis premier marqueur).
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'jpeg';
  }
  if (
    bytes.length >= PNG_SIGNATURE.length &&
    PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)
  ) {
    return 'png';
  }
  // HEIF : boîte `ftyp` en position 4 (taille de la boîte sur les 4 premiers
  // octets), marque principale en position 8, version en 12, puis marques
  // compatibles (4 octets chacune) jusqu'à la fin de la boîte.
  if (ascii4(bytes, 4) === 'ftyp') {
    const majorBrand = ascii4(bytes, 8);
    // AVIF testé AVANT les marques compatibles : sinon son `mif1` le ferait
    // passer pour du HEIC.
    if (AVIF_BRANDS.has(majorBrand)) {
      return null;
    }
    if (HEIF_BRANDS.has(majorBrand)) {
      return 'heic';
    }
    const boxSize =
      (bytes[0] ?? 0) * 0x1000000 +
      (bytes[1] ?? 0) * 0x10000 +
      (bytes[2] ?? 0) * 0x100 +
      (bytes[3] ?? 0);
    // Borne de lecture : la fin annoncée de la boîte, jamais au-delà des octets
    // reçus (une taille falsifiée ne fait pas lire hors du tampon).
    const end = Math.min(boxSize, bytes.length);
    for (let offset = 16; offset + 4 <= end; offset += 4) {
      if (HEIF_BRANDS.has(ascii4(bytes, offset))) {
        return 'heic';
      }
    }
  }
  return null;
}

/** Dimensions d'une image, en pixels. */
export interface ImageSize {
  /** Largeur, en pixels (entier positif). */
  readonly width: number;
  /** Hauteur, en pixels (entier positif). */
  readonly height: number;
}

/**
 * Dimensions pour faire tenir une image dans un carré de `maxSide` pixels,
 * proportions gardées, sans jamais agrandir.
 *
 * @param size - Dimensions d'origine (entiers positifs).
 * @param maxSide - Plus grand côté autorisé (2 048 pour la photo, specs).
 * @returns Les dimensions cibles, au moins 1 × 1.
 * @throws {RangeError} si une dimension n'est pas un entier positif.
 * @example
 * ```ts
 * fitWithin({ width: 4000, height: 3000 }, 2048); // { width: 2048, height: 1536 }
 * ```
 */
export function fitWithin(size: ImageSize, maxSide: number): ImageSize {
  for (const value of [size.width, size.height, maxSide]) {
    if (!Number.isInteger(value) || value < 1) {
      throw new RangeError('Dimension invalide.');
    }
  }
  const scale = Math.min(1, maxSide / Math.max(size.width, size.height));
  return {
    width: Math.max(1, Math.round(size.width * scale)),
    height: Math.max(1, Math.round(size.height * scale)),
  };
}
