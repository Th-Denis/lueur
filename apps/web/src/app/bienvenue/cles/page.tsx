/**
 * Page « Vos clés » (étape 3c-1) : création des clés, phrase de récupération
 * et vérification de cet appareil, juste après le choix du pseudo.
 *
 * Toute la cryptographie se fait dans le navigateur (composant client et Web
 * Worker) ; la page serveur ne transmet que l'identifiant du compte et l'état
 * des clés.
 *
 * Gardes, dans l'ordre : session (et étape MFA) exigée, pseudo choisi (sinon
 * « /bienvenue »), puis renvoi vers « /espace » si les clés sont publiées et
 * l'appareil déjà vérifié. Si l'état des clés ne peut pas être lu, la page
 * échoue (refus fermé, `KeyStatusUnavailableError`). Décisions : ADR 0011 ;
 * passkey proposée par défaut : ADR 0045 (le pseudo sert de nom de passkey).
 */
import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import type { ReactNode } from 'react';

import { requireSignedInPage } from '../../../features/auth/interface/page-guards';
import { KeySetup } from '../../../features/keys/interface/components/key-setup';
import { loadKeyStatus } from '../../../features/keys/interface/page-guards';

/** Titre de l'onglet. */
export const metadata: Metadata = { title: 'Vos clés · Lueur' };

/**
 * Page serveur de mise en place des clés.
 *
 * @returns La page de mise en place des clés.
 * @throws {KeyStatusUnavailableError} si l'état des clés ne peut pas être lu.
 */
export default async function KeySetupPage(): Promise<ReactNode> {
  const { session, pseudo } = await requireSignedInPage();
  if (pseudo === null) {
    redirect('/bienvenue');
  }
  const status = await loadKeyStatus(session);
  if (status.activeSigningPublicKey !== null && status.deviceVerified) {
    redirect('/espace');
  }
  return (
    <main className="auth-page">
      <h1>Vos clés</h1>
      <KeySetup
        userId={session.userId}
        serverHasKeys={status.activeSigningPublicKey !== null}
        pseudo={pseudo}
      />
    </main>
  );
}
