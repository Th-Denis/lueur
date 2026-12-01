/**
 * Page d'accueil publique : le logo, une phrase, et les deux entrées (se
 * connecter, créer un compte), comme l'écran d'ouverture d'une application
 * (ADR 0028, D6).
 */
import Link from 'next/link';
import type { ReactNode } from 'react';

import { LogoMark } from '../ui/logo';

/** @returns La page d'accueil. */
export default function HomePage(): ReactNode {
  return (
    <main className="home">
      <LogoMark size={96} />
      <h1>Lueur</h1>
      <p>Des photos à ouvrir chaque jour, chiffrées de bout en bout.</p>
      <ul className="home__actions auth-page__links">
        <li>
          <Link href="/connexion" className="home__primary">
            Se connecter
          </Link>
        </li>
        <li>
          <Link href="/inscription">Créer un compte</Link>
        </li>
      </ul>
    </main>
  );
}
