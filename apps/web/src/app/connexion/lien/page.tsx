/**
 * Page « Recevoir un lien de connexion » (lien magique).
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';

import { magicLinkAction } from '../../../features/auth/interface/actions';
import { AuthForm } from '../../../features/auth/interface/components/auth-form';

/** Titre de l'onglet. */
export const metadata: Metadata = { title: 'Lien de connexion · Lueur' };

/** @returns La page de demande d'un lien magique. */
export default function MagicLinkPage(): ReactNode {
  return (
    <main className="auth-page">
      <h1>Recevoir un lien de connexion</h1>
      <p>Le lien est valable 10 minutes, dans ce navigateur uniquement.</p>
      <AuthForm
        action={magicLinkAction}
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
