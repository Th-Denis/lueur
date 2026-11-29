/**
 * Page « Bienvenue » : choix du pseudo, juste après la première connexion.
 *
 * Réservée à une session vérifiée ; sinon, retour à la connexion.
 */
import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import type { ReactNode } from 'react';

import { choosePseudoAction } from '../../features/auth/interface/actions';
import { AuthForm } from '../../features/auth/interface/components/auth-form';
import { requireSignedInPage } from '../../features/auth/interface/page-guards';

/** Titre de l'onglet. */
export const metadata: Metadata = { title: 'Bienvenue · Lueur' };

/** @returns La page de choix du pseudo. */
export default async function WelcomePage(): Promise<ReactNode> {
  const { pseudo } = await requireSignedInPage();
  if (pseudo !== null) {
    redirect('/espace');
  }
  return (
    <main className="auth-page">
      <h1>Bienvenue</h1>
      <p>Choisissez votre pseudo : c’est le nom que verront vos proches.</p>
      <AuthForm
        action={choosePseudoAction}
        schema="pseudo"
        submitLabel="Valider"
        fields={[
          {
            name: 'pseudo',
            label: 'Pseudo',
            type: 'text',
            autoComplete: 'nickname',
            hint: '3 à 30 caractères : lettres minuscules sans accent, chiffres, « - » ou « _ ».',
          },
        ]}
      />
    </main>
  );
}
