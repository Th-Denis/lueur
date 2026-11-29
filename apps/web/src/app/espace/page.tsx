/**
 * Page « Mon espace » (provisoire) : point d'arrivée après la connexion.
 *
 * Le calendrier arrivera à l'étape 5 ; pour l'instant, la page confirme la
 * connexion et permet de se déconnecter.
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import type { ReactNode } from 'react';

import { signOutAction } from '../../features/auth/interface/actions';
import { requireSignedInPage } from '../../features/auth/interface/page-guards';

/** Titre de l'onglet. */
export const metadata: Metadata = { title: 'Mon espace · Lueur' };

/** @returns La page de l'espace personnel. */
export default async function SpacePage(): Promise<ReactNode> {
  const { pseudo } = await requireSignedInPage();
  if (pseudo === null) {
    redirect('/bienvenue');
  }
  return (
    <main className="auth-page">
      <h1>Bonjour {pseudo}</h1>
      <p>Vous êtes connecté. Vos calendriers arriveront bientôt ici.</p>
      <p>
        <Link href="/reglages/securite">Sécurité du compte</Link>
      </p>
      <form action={signOutAction}>
        <button type="submit">Se déconnecter</button>
      </form>
    </main>
  );
}
