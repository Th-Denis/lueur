/**
 * Page « Validation en deux étapes » : étape MFA de la connexion (étape 3b-2).
 *
 * Atteinte après un premier facteur (mot de passe ou lien email) quand le
 * compte a activé la MFA. Deux formulaires : le code à 6 chiffres de
 * l'application d'authentification, ou un code de secours (qui retire la MFA
 * du compte et prévient le titulaire par email).
 *
 * `?next=` : page à ouvrir ensuite, relue dans la liste fermée des pages
 * autorisées (aucune redirection ouverte).
 */
import type { Metadata } from 'next';
import type { ReactNode } from 'react';

import { resolveNextPage } from '../../../features/auth/application/session';
import { signOutAction } from '../../../features/auth/interface/actions';
import { AuthForm } from '../../../features/auth/interface/components/auth-form';
import { requireMfaPendingPage } from '../../../features/auth/interface/page-guards';
import {
  recoveryCodeAction,
  verifyTotpAction,
} from '../../../features/auth/interface/security-actions';

/** Titre de l'onglet. */
export const metadata: Metadata = { title: 'Validation en deux étapes · Lueur' };

/** Propriétés de la page. */
interface MfaPageProps {
  /** Paramètres de l'URL. */
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/**
 * @param props - Voir `MfaPageProps`.
 * @returns La page de l'étape MFA.
 */
export default async function MfaVerificationPage({
  searchParams,
}: MfaPageProps): Promise<ReactNode> {
  const { next: rawNext } = await searchParams;
  const next = resolveNextPage(typeof rawNext === 'string' ? rawNext : null);
  await requireMfaPendingPage(next);
  return (
    <main className="auth-page">
      <h1>Validation en deux étapes</h1>
      <p>Saisissez le code à 6 chiffres affiché par votre application d’authentification.</p>
      <AuthForm
        action={verifyTotpAction}
        schema="totp"
        submitLabel="Valider"
        hiddenFields={{ next }}
        fields={[
          {
            name: 'code',
            label: 'Code à 6 chiffres',
            type: 'text',
            autoComplete: 'one-time-code',
            inputMode: 'numeric',
          },
        ]}
      />
      <h2>Vous n’avez plus votre application ?</h2>
      <p>
        Saisissez l’un de vos codes de secours. La validation en deux étapes sera alors retirée de
        votre compte, et vous recevrez un email : pensez à la réactiver.
      </p>
      <AuthForm
        action={recoveryCodeAction}
        schema="recoveryCode"
        submitLabel="Utiliser ce code de secours"
        hiddenFields={{ next }}
        fields={[
          {
            name: 'code',
            label: 'Code de secours',
            type: 'text',
            autoComplete: 'off',
            hint: 'Par exemple 7K3M-QX9D-T2HB.',
          },
        ]}
      />
      <form action={signOutAction}>
        <button type="submit" className="button-ghost">
          Annuler et se déconnecter
        </button>
      </form>
    </main>
  );
}
