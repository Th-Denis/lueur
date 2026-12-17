/**
 * Page « Votre phrase de récupération » (ADR 0027, D2) : la phrase gardée
 * « plus tard » dans le coffre local de cet appareil, à noter puis à
 * confirmer par la ressaisie de 3 mots.
 *
 * Gardes, comme toute page de l'espace : session (et étape MFA : afficher la
 * phrase exige une session à jour), pseudo choisi (sinon « /bienvenue »),
 * puis jeu de clés publié et appareil vérifié (sinon « /bienvenue/cles »).
 *
 * La page serveur ne transmet que l'identifiant du compte : la phrase est
 * relue, affichée et effacée dans le navigateur (règle 1), par le composant
 * client `RecoveryPhraseNotes`. Le paramètre `raison` (arrivée depuis
 * l'inscription par passkey, ADR 0045) est validé contre une liste fermée et
 * ne change qu'un texte d'explication.
 */
import type { Metadata } from 'next';
import type { ReactNode } from 'react';

import { RecoveryPhraseNotes } from '../../../../features/keys/interface/components/recovery-phrase-notes';
import { requireReadyPage } from '../../../../features/keys/interface/page-guards';
import { parsePhraseAfterPasskeyReason } from '../../../../features/keys/interface/phrase-after-passkey';
import { PageHeader } from '../../../../ui/page-header';

/** Titre de l'onglet. */
export const metadata: Metadata = { title: 'Phrase de récupération · Lueur' };

/** Propriétés de la page. */
interface RecoveryPhrasePageProps {
  /** Paramètres d'adresse (`raison`, facultatif). */
  readonly searchParams: Promise<Readonly<Record<string, string | string[] | undefined>>>;
}

/**
 * Page serveur de la phrase notée plus tard.
 *
 * @param props - Paramètres d'adresse.
 * @returns La page.
 * @throws {MfaStateUnavailableError} si l'état de la MFA ne peut pas être lu.
 * @throws {KeyStatusUnavailableError} si l'état des clés ne peut pas être lu
 *   (refus fermé).
 */
export default async function RecoveryPhrasePage({
  searchParams,
}: RecoveryPhrasePageProps): Promise<ReactNode> {
  // Session, étape MFA, pseudo, clés et appareil, lus ensemble (ADR 0034).
  const { session } = await requireReadyPage();
  const { raison } = await searchParams;
  return (
    <main className="auth-page">
      <PageHeader
        title="Phrase de récupération"
        back={{ href: '/espace', label: 'Retour aux réglages' }}
      />
      <RecoveryPhraseNotes userId={session.userId} reason={parsePhraseAfterPasskeyReason(raison)} />
    </main>
  );
}
