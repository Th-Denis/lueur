/**
 * Mise en page des pages connectées (ADR 0028, D1) : reçus, calendriers,
 * contacts, compte et réglages.
 *
 * Le groupe de routes `(app)` ne change aucune adresse ; il ne sert qu'à
 * poser la navigation principale autour de ces pages. Chaque page garde ses
 * propres gardes (session, clés, appareil vérifié) : cette mise en page ne
 * lit aucune donnée et ne protège rien elle-même.
 */
import type { ReactNode } from 'react';

import { AppNav } from '../../ui/app-nav';

/**
 * Coquille commune : la navigation, puis le contenu de la page.
 *
 * @param props - Page affichée.
 * @returns La page entourée de la navigation.
 */
export default function SignedInLayout({ children }: Readonly<{ children: ReactNode }>): ReactNode {
  return (
    <div className="app-shell">
      <AppNav />
      <div className="app-shell__content">{children}</div>
    </div>
  );
}
