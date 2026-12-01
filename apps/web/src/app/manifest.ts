/**
 * Manifeste d'application web (ADR 0028, D6), servi par Next.js à
 * `/manifest.webmanifest` : il permet d'installer Lueur sur l'écran
 * d'accueil d'un téléphone et de l'ouvrir sans la barre du navigateur.
 *
 * Aucun service worker n'est ajouté pour l'installation : pas de cache hors
 * ligne de pages ni de données déchiffrées. La CSP autorise déjà
 * `manifest-src 'self'`.
 */
import type { MetadataRoute } from 'next';

/**
 * Décrit l'application installable : nom, page d'ouverture, couleurs de la
 * palette et icônes (logo « porte entrouverte »).
 *
 * @returns Le manifeste, sérialisé en JSON par Next.js.
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'Lueur',
    short_name: 'Lueur',
    description: 'Des photos à ouvrir chaque jour, chiffrées de bout en bout.',
    lang: 'fr',
    // L'application installée s'ouvre sur les calendriers reçus : le geste le
    // plus fréquent. Les pages protégées redirigent vers la connexion au besoin.
    start_url: '/recus',
    scope: '/',
    display: 'standalone',
    background_color: '#F6EFE3',
    theme_color: '#F6EFE3',
    icons: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      {
        src: '/icons/icon-maskable-512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
      },
    ],
  };
}
