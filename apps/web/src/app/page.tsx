/**
 * Page d'accueil provisoire.
 *
 * Rôle : présenter le service et mener à l'inscription ou à la connexion.
 * Le vrai contenu (présentation, design) viendra après le choix du design.
 */
import Link from 'next/link';
import type { ReactNode } from 'react';

/** @returns La page d'accueil provisoire. */
export default function HomePage(): ReactNode {
  return (
    <main className="auth-page">
      <h1>Lueur</h1>
      <p>Des photos à ouvrir chaque jour, chiffrées de bout en bout. En construction.</p>
      <ul className="auth-page__links">
        <li>
          <Link href="/inscription">Créer un compte</Link>
        </li>
        <li>
          <Link href="/connexion">Se connecter</Link>
        </li>
      </ul>
    </main>
  );
}
