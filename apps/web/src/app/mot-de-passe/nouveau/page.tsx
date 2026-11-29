/**
 * Page « Nouveau mot de passe », atteinte par le lien de réinitialisation.
 *
 * L'action serveur refuse le changement si la session n'a pas été ouverte par
 * un lien de réinitialisation il y a moins de 10 minutes.
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';

import { passwordResetAction } from '../../../features/auth/interface/actions';
import { AuthForm } from '../../../features/auth/interface/components/auth-form';

/** Titre de l'onglet. */
export const metadata: Metadata = { title: 'Nouveau mot de passe · Lueur' };

/** @returns La page de choix du nouveau mot de passe. */
export default function NewPasswordPage(): ReactNode {
  return (
    <main className="auth-page">
      <h1>Choisir un nouveau mot de passe</h1>
      <AuthForm
        action={passwordResetAction}
        schema="passwordReset"
        submitLabel="Enregistrer"
        fields={[
          {
            name: 'password',
            label: 'Nouveau mot de passe',
            type: 'password',
            autoComplete: 'new-password',
            hint: 'Au moins 12 caractères.',
          },
          {
            name: 'confirmation',
            label: 'Confirmer le mot de passe',
            type: 'password',
            autoComplete: 'new-password',
          },
        ]}
      />
      <p>
        <Link href="/espace">Aller à mon espace</Link>
      </p>
    </main>
  );
}
