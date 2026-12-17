/**
 * Page « Votre phrase de récupération » (ADR 0027, D2) : la phrase gardée
 * « plus tard » dans le coffre local de cet appareil, à enregistrer dans le
 * kit de secours ou à noter puis à confirmer par la ressaisie de 3 mots.
 *
 * Pourquoi elle reste alors que le « Plus tard » a disparu (ADR 0046, D4) :
 * les appareils de comptes créés avant l'ADR 0046 peuvent encore garder une
 * telle phrase ; aucun nouveau compte n'arrive ici.
 *
 * Gardes, comme toute page de l'espace : session (et étape MFA : afficher la
 * phrase exige une session à jour), pseudo choisi (sinon « /bienvenue »),
 * puis jeu de clés publié et appareil vérifié (sinon « /bienvenue/cles »).
 *
 * La page serveur ne transmet que l'identifiant du compte : la phrase est
 * relue, affichée et effacée dans le navigateur (règle 1), par le composant
 * client `RecoveryPhraseNotes`, qui propose aussi le kit de secours (ADR 0046 ;
 * le pseudo y est imprimé).
 */
import type { Metadata } from 'next';
import type { ReactNode } from 'react';

import { RecoveryPhraseNotes } from '../../../../features/keys/interface/components/recovery-phrase-notes';
import { requireReadyPage } from '../../../../features/keys/interface/page-guards';
import { PageHeader } from '../../../../ui/page-header';

/** Titre de l'onglet. */
export const metadata: Metadata = { title: 'Phrase de récupération · Lueur' };

/**
 * Page serveur de la phrase gardée « plus tard » (comptes créés avant
 * l'ADR 0046).
 *
 * @returns La page.
 * @throws {MfaStateUnavailableError} si l'état de la MFA ne peut pas être lu.
 * @throws {KeyStatusUnavailableError} si l'état des clés ne peut pas être lu
 *   (refus fermé).
 */
export default async function RecoveryPhrasePage(): Promise<ReactNode> {
  // Session, étape MFA, pseudo, clés et appareil, lus ensemble (ADR 0034).
  const { session, pseudo } = await requireReadyPage();
  return (
    <main className="auth-page">
      <PageHeader
        title="Phrase de récupération"
        back={{ href: '/espace', label: 'Retour aux réglages' }}
      />
      <RecoveryPhraseNotes userId={session.userId} pseudo={pseudo} />
    </main>
  );
}
