/**
 * Page « Sécurité du compte » (réglages, étape 3b-2) : mot de passe,
 * validation en deux étapes, déconnexion de tous les appareils, et lien vers
 * « /reglages/appareils » pour déconnecter un seul appareil (étape 3d, ADR
 * 0012), et suppression du compte (ADR 0049).
 *
 * Toutes les décisions sont prises par les actions serveur (fraîcheur de
 * l'authentification, `aal2`, limites) ; la page n'affiche que l'état.
 * `?secours=utilise` : arrivée après l'usage d'un code de secours (message
 * fixe, aucune valeur de l'URL n'est affichée).
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';

import { AccountDeletionForm } from '../../../../features/account/interface/components/account-deletion-form';
import { ActionButton } from '../../../../features/auth/interface/components/action-button';
import { AuthForm } from '../../../../features/auth/interface/components/auth-form';
import { MfaEnrollment } from '../../../../features/auth/interface/components/mfa-enrollment';
import { createAuthDependencies } from '../../../../features/auth/interface/composition';
import { requireSignedInPage } from '../../../../features/auth/interface/page-guards';
import {
  changePasswordAction,
  confirmMfaEnrollmentAction,
  disableMfaAction,
  signOutEverywhereAction,
  startMfaEnrollmentAction,
} from '../../../../features/auth/interface/security-actions';
import { PageHeader } from '../../../../ui/page-header';
import { PasskeyManager } from '../../../../features/keys/interface/components/passkey-manager';

/** Titre de l'onglet. */
export const metadata: Metadata = { title: 'Sécurité du compte · Lueur' };

/** Propriétés de la page. */
interface SecurityPageProps {
  /** Paramètres de l'URL. */
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/**
 * Page serveur des réglages de sécurité.
 *
 * @param props - Voir `SecurityPageProps`.
 * @returns La page des réglages de sécurité.
 * @throws {MfaStateUnavailableError} si l'état de la MFA ne peut pas être lu.
 */
export default async function SecuritySettingsPage({
  searchParams,
}: SecurityPageProps): Promise<ReactNode> {
  const { session, mfa, pseudo } = await requireSignedInPage();
  const { secours } = await searchParams;
  const remainingCodes =
    mfa.knownFactorId === null
      ? null
      : await (await createAuthDependencies()).mfa.remainingRecoveryCodes(session.userId);
  return (
    <main className="auth-page">
      <PageHeader
        title="Sécurité du compte"
        back={{ href: '/espace', label: 'Retour aux réglages' }}
      />
      {secours === 'utilise' ? (
        <p className="auth-form__message" role="status">
          Vous vous êtes connecté avec un code de secours : la validation en deux étapes a été
          retirée. Réactivez-la ci-dessous.
        </p>
      ) : null}

      <h2>Mot de passe</h2>
      <AuthForm
        action={changePasswordAction}
        schema="passwordChange"
        submitLabel="Changer le mot de passe"
        fields={[
          {
            name: 'currentPassword',
            label: 'Mot de passe actuel',
            type: 'password',
            autoComplete: 'current-password',
          },
          {
            name: 'password',
            label: 'Nouveau mot de passe',
            type: 'password',
            autoComplete: 'new-password',
            hint: 'Au moins 12 caractères. Vos autres appareils seront déconnectés.',
          },
          {
            name: 'confirmation',
            label: 'Confirmer le nouveau mot de passe',
            type: 'password',
            autoComplete: 'new-password',
          },
        ]}
      />

      <h2>Validation en deux étapes</h2>
      {mfa.knownFactorId === null ? (
        <p>
          Inactive. Une fois activée, un code de votre application d’authentification vous sera
          demandé à chaque connexion. Il faut vous être connecté il y a moins de 10 minutes.
        </p>
      ) : null}
      <MfaEnrollment
        enabled={mfa.knownFactorId !== null}
        start={startMfaEnrollmentAction}
        confirm={confirmMfaEnrollmentAction}
      >
        <p>
          Active.{' '}
          {remainingCodes === null
            ? null
            : `Codes de secours restants : ${String(remainingCodes)} sur 10.`}
        </p>
        <p>Pour la retirer, il faut vous être connecté il y a moins de 10 minutes.</p>
        <ActionButton
          action={disableMfaAction}
          label="Retirer la validation en deux étapes"
          variant="danger"
        />
      </MfaEnrollment>

      {/* Sauvegarde des clés par passkey (ADR 0032). */}
      <PasskeyManager userId={session.userId} pseudo={pseudo ?? 'Lueur'} />

      <h2>Appareils</h2>
      <p>
        <Link href="/reglages/appareils">Voir et gérer mes appareils connectés</Link>
      </p>
      <p>
        Déconnecte tous les appareils connectés à votre compte, y compris celui-ci. Un email vous le
        confirmera.
      </p>
      <ActionButton
        action={signOutEverywhereAction}
        label="Déconnecter tous mes appareils"
        variant="danger"
      />

      <h2>Supprimer mon compte</h2>
      <p>
        Efface définitivement votre compte, vos calendriers, vos photos et vos contacts. Un email
        vous confirmera la suppression.
      </p>
      <AccountDeletionForm userId={session.userId} mfaEnabled={mfa.knownFactorId !== null} />
    </main>
  );
}
