/**
 * Mise en page des pages connectées (ADR 0028, D1) : reçus, calendriers,
 * contacts, compte et réglages.
 *
 * Le groupe de routes `(app)` ne change aucune adresse ; il sert à poser la
 * navigation principale autour de ces pages. Chaque page garde ses propres
 * gardes complètes (session, MFA, clés, appareil vérifié).
 *
 * Pourquoi cette mise en page exige AUSSI une session (ADR 0034, D4) : les
 * squelettes de chargement (`loading.tsx`) font partir la page en 200 avant
 * sa garde ; sans session, la redirection vers la connexion deviendrait une
 * redirection dans le flux au lieu d'un vrai 307. Vérifiée ici, au-dessus
 * des squelettes, elle reste un 307 pour tout visiteur sans session. La
 * lecture est partagée avec la garde de la page (`memoizeDuringRender`) :
 * aucun aller-retour de plus.
 */
import type { ReactNode } from 'react';

import { requirePageSession } from '../../features/auth/interface/page-guards';
import { AppNav } from '../../ui/app-nav';

/**
 * Coquille commune : la navigation, puis le contenu de la page.
 *
 * @param props - Page affichée.
 * @returns La page entourée de la navigation ; redirige vers la connexion
 *   sans session vérifiée.
 */
export default async function SignedInLayout({
  children,
}: Readonly<{ children: ReactNode }>): Promise<ReactNode> {
  await requirePageSession();
  return (
    <div className="app-shell">
      <AppNav />
      <div className="app-shell__content">{children}</div>
    </div>
  );
}
