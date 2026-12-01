/**
 * Page « Se connecter » (email et mot de passe).
 *
 * Le paramètre `?erreur=` affiche le motif d'échec d'un lien reçu par email
 * (lien expiré, plafond d'appareils, service indisponible), choisi dans une
 * liste fermée : aucune valeur de l'URL n'est affichée telle quelle. De même,
 * `?deconnexion=tous` confirme la déconnexion de tous les appareils.
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';

import { signInAction } from '../../features/auth/interface/actions';
import { COPIED_SESSION_NOTICE } from '../../features/auth/interface/copied-session';
import { AuthForm } from '../../features/auth/interface/components/auth-form';
import { AUTH_MESSAGES } from '../../features/auth/interface/form-state';

/** Titre de l'onglet. */
export const metadata: Metadata = { title: 'Se connecter · Lueur' };

/** Messages des échecs de lien, par code (liste fermée). */
const LINK_ERRORS = new Map<string, string>([
  [
    'lien',
    'Ce lien n’est plus valable. Il expire après 10 minutes et ne s’ouvre que dans le navigateur qui l’a demandé.',
  ],
  ['appareils', AUTH_MESSAGES.deviceLimit],
  ['service', AUTH_MESSAGES.unavailable],
]);

/** Propriétés de la page. */
interface SignInPageProps {
  /** Paramètres de l'URL. */
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/**
 * @param props - Voir `SignInPageProps`.
 * @returns La page de connexion.
 */
export default async function SignInPage({ searchParams }: SignInPageProps): Promise<ReactNode> {
  const { erreur, deconnexion, app } = await searchParams;
  const linkError = typeof erreur === 'string' ? LINK_ERRORS.get(erreur) : undefined;
  return (
    <main className="auth-page">
      <h1>Se connecter</h1>
      {/* Application installée sur iPhone, séparée de Safari (ADR 0031). */}
      {app === COPIED_SESSION_NOTICE ? (
        <div className="recovery-reminder" role="status">
          <p className="recovery-reminder__title">Connectez-vous une première fois dans l’app.</p>
          <p>
            Sur iPhone, l’app de l’écran d’accueil a son propre espace, séparé de Safari : elle
            devient un nouvel appareil et retrouvera vos clés avec votre phrase de récupération.
            Safari reste en principe connecté ; sinon, reconnectez-vous-y aussi.
          </p>
          <p>
            Phrase pas encore notée ? Notez-la d’abord dans Safari, depuis le bandeau de rappel.
          </p>
        </div>
      ) : null}
      {deconnexion === 'tous' ? (
        <p className="auth-form__message" role="status">
          Tous vos appareils ont été déconnectés.
        </p>
      ) : null}
      {linkError === undefined ? null : (
        <p className="auth-form__message auth-form__message--error" role="alert">
          {linkError}
        </p>
      )}
      <AuthForm
        action={signInAction}
        schema="signIn"
        includeTimezone
        submitLabel="Se connecter"
        fields={[
          { name: 'email', label: 'Adresse email', type: 'email', autoComplete: 'username' },
          {
            name: 'password',
            label: 'Mot de passe',
            type: 'password',
            autoComplete: 'current-password',
          },
        ]}
      />
      <ul className="auth-page__links">
        <li>
          <Link href="/connexion/lien">Recevoir un lien de connexion par email</Link>
        </li>
        <li>
          <Link href="/mot-de-passe/oubli">Mot de passe oublié</Link>
        </li>
        <li>
          <Link href="/inscription">Créer un compte</Link>
        </li>
      </ul>
    </main>
  );
}
