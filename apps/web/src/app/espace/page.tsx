/**
 * Page « Mon espace » (provisoire) : point d'arrivée après la connexion.
 *
 * Le calendrier arrivera à l'étape 5 ; pour l'instant, la page confirme la
 * connexion, mène aux contacts (« /contacts », étape 4b) et à la sécurité du
 * compte, et permet de se déconnecter.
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
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import type { ReactNode } from 'react';

import { signOutAction } from '../../features/auth/interface/actions';
import { requireSignedInPage } from '../../features/auth/interface/page-guards';
import { SignOutForm } from '../../features/keys/interface/components/sign-out-form';
import { RecoveryPhraseReminder } from '../../features/keys/interface/components/recovery-phrase-reminder';
import { requireVerifiedDevicePage } from '../../features/keys/interface/page-guards';

/** Titre de l'onglet. */
export const metadata: Metadata = { title: 'Mon espace · Lueur' };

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
      <h1>Bonjour {pseudo}</h1>
      <p>Vous êtes connecté.</p>
      <RecoveryPhraseReminder userId={session.userId} />
      <p>
        <Link href="/recus">Calendriers reçus</Link>
      </p>
      <p>
        <Link href="/calendriers">Mes calendriers</Link>
      </p>
      <p>
        <Link href="/contacts">Mes contacts</Link>
      </p>
      <p>
        <Link href="/reglages/notifications">Notifications</Link>
      </p>
      <p>
        <Link href="/reglages/securite">Sécurité du compte</Link>
      </p>
      <SignOutForm userId={session.userId} signOut={signOutAction} />
    </main>
  );
}
