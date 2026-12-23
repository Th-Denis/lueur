/**
 * Configuration Next.js de l'app web.
 *
 * Rôle : en-têtes de sécurité statiques, suppression des en-têtes qui
 * trahissent la technologie utilisée, et compilation des paquets internes du
 * monorepo (publiés en TypeScript source).
 *
 * Image de production (alpha, `apps/web/Dockerfile`) : avec
 * `LUEUR_STANDALONE_BUILD=1`, Next.js produit un serveur autonome
 * (`output: 'standalone'`) qui ne contient que les fichiers réellement
 * utilisés. Pourquoi conditionnel : `next start`, utilisé par les e2e, ne
 * fonctionne pas avec ce mode. La racine du traçage est celle du monorepo,
 * pour embarquer les paquets internes.
 */
import { fileURLToPath } from 'node:url';

import type { NextConfig } from 'next';

import {
  NO_STORE_HEADER,
  PRIVATE_PAGES_SOURCE,
  SECURITY_HEADERS,
} from './src/security/security-headers';

/** Construction de l'image de production (voir l'en-tête). */
const standalone = process.env['LUEUR_STANDALONE_BUILD'] === '1';

const nextConfig: NextConfig = {
  ...(standalone
    ? {
        output: 'standalone' as const,
        outputFileTracingRoot: fileURLToPath(new URL('../../', import.meta.url)),
      }
    : {}),
  // N'annonce pas « X-Powered-By: Next.js » : inutile de renseigner un attaquant.
  poweredByHeader: false,
  reactStrictMode: true,
  // Les paquets internes sont livrés en TypeScript : Next.js les compile.
  transpilePackages: ['@lueur/core', '@lueur/crypto', '@lueur/design-tokens'],
  // Aucune source map exposée en production : elles révèlent le code source.
  productionBrowserSourceMaps: false,
  headers: () =>
    Promise.resolve([
      {
        source: '/:path*',
        headers: [...SECURITY_HEADERS],
      },
      { source: PRIVATE_PAGES_SOURCE, headers: [NO_STORE_HEADER] },
      // Service worker (ADR 0029) : toujours revalidé, pour qu'une correction
      // de /sw.js atteigne vite chaque appareil.
      {
        source: '/sw.js',
        headers: [{ key: 'Cache-Control', value: 'no-cache' }],
      },
    ]),
};

export default nextConfig;
