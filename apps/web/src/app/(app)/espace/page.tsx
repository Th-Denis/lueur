/**
 * Page « Mon espace » : point d'arrivée après la connexion, et onglet
 * « Réglages » de la navigation (ADR 0028, D1).
 *
 * Les rubriques (reçus, calendriers, contacts) sont dans la barre de
 * navigation ; cette page regroupe le compte : notifications, sécurité,
 * appareils connectés, puis la déconnexion. Elle reste à « /espace » parce
 * que c'est l'arrivée de tous les parcours d'authentification.
 *
 * Depuis l'étape 3c-1 (ADR 0011), l'espace exige un jeu de clés publié ET un
 * appareil vérifié : sinon, renvoi vers « /bienvenue/cles ». Pourquoi : sans
 * appareil vérifié, la RLS ne donne accès à aucune donnée sensible, et les
 * futures photos ne pourraient pas être déchiffrées. La déconnexion propose
 * d'effacer les clés de ce navigateur (« appareil partagé »).
 *
 * ADR 0027 : un bandeau rappelle de noter la phrase de récupération tant que
 * le coffre de ce navigateur en garde une « à noter plus tard » ; il mène à
 * « /espace/phrase ». Même bandeau sur les calendriers, les reçus et les
 * contacts.
 *
 * ADR 0032 : une carte suggère d'ajouter une passkey tant que le compte n'en
 * a aucune. La liste est lue côté serveur par `PasskeySuggestionLoader`, dans
 * un `<Suspense>` : la page ne l'attend pas et n'appelle aucune action
 * serveur au chargement. La carte est écartable sur cet appareil.
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { Suspense, type ReactNode } from 'react';

import { signOutAction } from '../../../features/auth/interface/actions';
import { requireSignedInPage } from '../../../features/auth/interface/page-guards';
import { SignOutForm } from '../../../features/keys/interface/components/sign-out-form';
import { PasskeySuggestionLoader } from '../../../features/keys/interface/components/passkey-suggestion-loader';
import { RecoveryPhraseReminder } from '../../../features/keys/interface/components/recovery-phrase-reminder';
import { CopiedSessionCheck } from '../../../features/keys/interface/components/copied-session-check';
import { requireVerifiedDevicePage } from '../../../features/keys/interface/page-guards';
import { BellIcon, ChevronRightIcon, DeviceIcon, KeyIcon } from '../../../ui/icons';
import { InstallAppRow } from '../../../ui/install/install-app-row';
import { PageHeader } from '../../../ui/page-header';

/** Titre de l'onglet. */
export const metadata: Metadata = { title: 'Réglages · Lueur' };

/**
 * Page serveur de l'espace personnel.
 *
 * @returns La page de l'espace personnel.
 * @throws {MfaStateUnavailableError} si l'état de la MFA ne peut pas être lu.
 * @throws {KeyStatusUnavailableError} si l'état des clés ne peut pas être lu
 *   (refus fermé).
 */
export default async function SpacePage(): Promise<ReactNode> {
  const { session, pseudo } = await requireSignedInPage();
  if (pseudo === null) {
    redirect('/bienvenue');
  }
  // Étape 3c-1 : clés publiées et appareil vérifié, sinon mise en place.
  await requireVerifiedDevicePage(session);
  return (
    <main className="auth-page">
      <PageHeader title={`Bonjour ${pseudo}`} />
      <RecoveryPhraseReminder userId={session.userId} />
      {/* App installée sur iPhone sans les clés de Safari (ADR 0031). */}
      <CopiedSessionCheck userId={session.userId} />
      {/* Proposition d'ajouter une passkey (ADR 0032, D4), en flux. */}
      <Suspense fallback={null}>
        <PasskeySuggestionLoader />
      </Suspense>
      <h2 className="sr-only">Réglages</h2>
      <ul className="row-list">
        <li>
          <Link href="/reglages/notifications" className="row-link">
            <BellIcon />
            <span>Notifications</span>
            <ChevronRightIcon />
          </Link>
        </li>
        <li>
          <Link href="/reglages/securite" className="row-link">
            <KeyIcon />
            <span>Sécurité du compte</span>
            <ChevronRightIcon />
          </Link>
        </li>
        <li>
          <Link href="/reglages/appareils" className="row-link">
            <DeviceIcon />
            <span>Appareils connectés</span>
            <ChevronRightIcon />
          </Link>
        </li>
        <InstallAppRow />
      </ul>
      <SignOutForm userId={session.userId} signOut={signOutAction} />
    </main>
  );
}
