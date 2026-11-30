/**
 * Rapport de contraste WCAG 2.x entre deux couleurs.
 *
 * Rôle : vérifier en test que chaque couple texte / fond des jetons atteint
 * le niveau AA (4,5:1 pour le texte courant). Calcul de la luminance relative
 * défini par le W3C :
 * https://www.w3.org/TR/WCAG22/#dfn-relative-luminance
 */

/**
 * Luminance relative d'une couleur `#RRGGBB`.
 *
 * @param hex - Couleur au format `#RRGGBB`.
 * @returns La luminance relative, de 0 (noir) à 1 (blanc).
 * @throws {Error} si la couleur n'a pas le format `#RRGGBB`.
 * @example
 * ```ts
 * relativeLuminance('#FFFFFF'); // 1
 * ```
 */
export function relativeLuminance(hex: string): number {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (match === null) {
    throw new Error('Couleur attendue au format #RRGGBB.');
  }
  // Chaque canal sRGB est linéarisé avant la pondération (formule du W3C).
  const [red, green, blue] = match.slice(1).map((channel) => {
    const value = Number.parseInt(channel, 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

/**
 * Rapport de contraste entre deux couleurs, dans un ordre quelconque.
 *
 * @param foreground - Couleur du texte, `#RRGGBB`.
 * @param background - Couleur du fond, `#RRGGBB`.
 * @returns Le rapport, de 1 à 21.
 * @throws {Error} si une couleur n'a pas le format `#RRGGBB`.
 * @example
 * ```ts
 * contrastRatio('#000000', '#FFFFFF'); // 21
 * ```
 */
export function contrastRatio(foreground: string, background: string): number {
  const a = relativeLuminance(foreground);
  const b = relativeLuminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}
