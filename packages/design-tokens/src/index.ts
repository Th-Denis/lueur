/**
 * Point d'entrée de `@lueur/design-tokens` (ADR 0014).
 *
 * Rôle : exposer les jetons (`palette`, `colors`, `fonts`, `baseFontSize`,
 * `radii`) au code TypeScript, notamment au mobile (NativeWind, étape 10), et
 * le calcul de contraste WCAG utilisé par les tests.
 *
 * Le web importe aussi `@lueur/design-tokens/theme.css` (thème Tailwind 4),
 * qui reprend exactement ces valeurs. Détail : README.md du paquet.
 */
export { baseFontSize, colors, fonts, palette, radii, type ColorRole } from './tokens';
export { contrastRatio, relativeLuminance } from './contrast';
