/**
 * Page « Créer un compte ».
 *
 * Le formulaire appelle l'action serveur `signUpAction` ; la réponse est la
 * même que l'adresse ait déjà un compte ou non (règle 12).
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';

import { signUpAction } from '../../features/auth/interface/actions';
import { AuthForm } from '../../features/auth/interface/components/auth-form';

/** Titre de l'onglet. */
export const metadata: Metadata = { title: 'Créer un compte · Lueur' };

/** @returns La page d'inscription. */
export default function SignUpPage(): ReactNode {
  return (
    <main className="auth-page">
      <h1>Créer un compte</h1>
      <AuthForm
        action={signUpAction}
        schema="signUp"
        includeTimezone
        submitLabel="Créer mon compte"
        fields={[
          { name: 'email', label: 'Adresse email', type: 'email', autoComplete: 'email' },
          {
            name: 'password',
            label: 'Mot de passe',
            type: 'password',
            autoComplete: 'new-password',
            hint: 'Au moins 12 caractères. Une phrase de plusieurs mots est idéale.',
          },
        ]}
      />
      <p>
        Déjà inscrit ? <Link href="/connexion">Se connecter</Link>
      </p>
    </main>
  );
}
