/**
 * Page « Mot de passe oublié » : demande d'un lien de réinitialisation.
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';

import { passwordResetRequestAction } from '../../../features/auth/interface/actions';
import { AuthForm } from '../../../features/auth/interface/components/auth-form';

/** Titre de l'onglet. */
export const metadata: Metadata = { title: 'Mot de passe oublié · Lueur' };

/** @returns La page de demande de réinitialisation. */
export default function PasswordForgottenPage(): ReactNode {
  return (
    <main className="auth-page">
      <h1>Mot de passe oublié</h1>
      <p>
        Vous recevrez un lien pour choisir un nouveau mot de passe. Vos photos restent protégées par
        vos clés : le mot de passe ne sert qu’à vous connecter.
      </p>
      <AuthForm
        action={passwordResetRequestAction}
        schema="emailOnly"
        submitLabel="Envoyer le lien"
        fields={[{ name: 'email', label: 'Adresse email', type: 'email', autoComplete: 'email' }]}
      />
      <p>
        <Link href="/connexion">Retour à la connexion</Link>
      </p>
    </main>
  );
}
