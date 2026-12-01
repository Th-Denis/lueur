/**
 * Mise en page racine de l'app web.
 *
 * Rôle : structure HTML commune à toutes les pages (langue, métadonnées,
 * polices et feuille de style de la piste A).
 *
 * Pourquoi `connection()` : la CSP utilise un nonce différent à chaque requête.
 * Next.js ne peut l'insérer que dans une page rendue à la demande ; cet appel
 * désactive donc le rendu statique pour toute l'application.
 */
import type { Metadata, Viewport } from 'next';
import { connection } from 'next/server';
import type { ReactNode } from 'react';

// Polices de la piste A (ADR 0014), servies par le site lui-même : les
// fichiers sont copiés dans le build par Next.js (aucune requête vers Google
// Fonts, CSP `font-src 'self'` inchangée).
import '@fontsource-variable/fraunces';
import '@fontsource-variable/nunito';
import './globals.css';

import { AppStartup } from '../ui/install/app-startup';

/** Métadonnées communes à toutes les pages (titre par défaut, indexation). */
export const metadata: Metadata = {
  title: 'Lueur',
  description: 'Des photos à ouvrir chaque jour, chiffrées de bout en bout.',
  // Bêta privée : aucune indexation par les moteurs de recherche.
  robots: { index: false, follow: false },
  // Application installée sur iOS (ADR 0028, D6) : plein écran, barre d'état
  // sur le fond crème. Les icônes viennent de app/icon.svg et app/apple-icon.png.
  appleWebApp: { capable: true, title: 'Lueur', statusBarStyle: 'default' },
};

/**
 * Fenêtre d'affichage : `viewport-fit=cover` pour que la barre d'onglets du
 * bas tienne compte de l'encoche (`env(safe-area-inset-bottom)`), couleur de
 * thème assortie au fond crème.
 */
export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  themeColor: '#F6EFE3',
};

/**
 * Mise en page racine : `<html lang="fr">` et le corps de la page, stylé par
 * `globals.css` (fond, police de texte, couleurs des jetons).
 *
 * @param props.children - Contenu de la page affichée.
 * @returns La structure HTML de la page.
 */
export default async function RootLayout({
  children,
}: Readonly<{ children: ReactNode }>): Promise<ReactNode> {
  await connection();

  return (
    <html lang="fr">
      <body>
        {/* Service worker (page hors ligne) et capture de l'installation, ADR 0029. */}
        <AppStartup />
        {children}
      </body>
    </html>
  );
}
