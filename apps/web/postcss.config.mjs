/**
 * Configuration PostCSS de l'app web : uniquement Tailwind 4 (ADR 0014).
 *
 * Pourquoi PostCSS : c'est par lui que Next.js passe pour compiler Tailwind
 * en une feuille de style statique, servie par le site (la CSP interdit les
 * styles en ligne en production).
 */
const config = {
  plugins: {
    '@tailwindcss/postcss': {},
  },
};

export default config;
