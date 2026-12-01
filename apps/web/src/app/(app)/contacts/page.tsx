/**
 * Page « Mes contacts » (étapes 4b et 4c, ADR 0013) : inviter un proche par
 * son email ou son pseudo, répondre aux invitations reçues, retirer un
 * contact, vérifier ses clés (numéro de sécurité).
 *
 * Gardes : session (et étape MFA), pseudo choisi (sinon « /bienvenue » : la
 * base refuse d'inviter ou d'accepter sans pseudo), puis jeu de clés publié et
 * appareil vérifié (sinon « /bienvenue/cles » : la RLS ne montre rien à un
 * appareil non vérifié). Toutes les décisions sont prises par les actions
 * serveur et la base ; la page n'affiche que l'état.
 *
 * Le navigateur ne reçoit que des pseudos et les identifiants nécessaires aux
 * actions (invitation reçue, compte d'un contact) ; jamais l'invitation qu'on
 * a envoyée, ni le fuseau ou l'email d'un autre compte. Étape 4c : il reçoit
 * aussi le jeu de clés publiques actif de chaque contact et la vérification
 * enregistrée, qu'il revérifie lui-même : le serveur ne dit jamais « vérifié ».
 */
import type { Metadata } from 'next';
import type { ReactNode } from 'react';

import { listContacts } from '../../../features/contacts/application/contact-management';
import { ContactsPanel } from '../../../features/contacts/interface/components/contacts-panel';
import { createContactDependencies } from '../../../features/contacts/interface/composition';
import { RecoveryPhraseReminder } from '../../../features/keys/interface/components/recovery-phrase-reminder';
import { CopiedSessionCheck } from '../../../features/keys/interface/components/copied-session-check';
import { requireReadyPage } from '../../../features/keys/interface/page-guards';
import { startEarly } from '../../../server/start-early';
import { PageHeader } from '../../../ui/page-header';

/** Titre de l'onglet. */
export const metadata: Metadata = { title: 'Mes contacts · Lueur' };

/**
 * Erreur levée quand les contacts ne peuvent pas être lus (refus fermé).
 * Non exportée : un fichier de page Next.js n'accepte que ses exports réservés.
 */
class ContactListUnavailableError extends Error {
  public constructor() {
    super('Contacts indisponibles.');
    this.name = 'ContactListUnavailableError';
  }
}

/**
 * Page serveur des contacts.
 *
 * @returns La page.
 * @throws {MfaStateUnavailableError} si l'état de la MFA ne peut pas être lu.
 * @throws {KeyStatusUnavailableError} si l'état des clés ne peut pas être lu.
 * @throws {ContactListUnavailableError} si les contacts ne peuvent pas être lus.
 */
export default async function ContactsPage(): Promise<ReactNode> {
  // Session, étape MFA, pseudo, clés et appareil, lus ensemble (ADR 0034).
  // Données demandées pendant la garde, lues seulement après elle (ADR 0034).
  const contacts = startEarly(listContacts(await createContactDependencies()));
  const { session, pseudo } = await requireReadyPage();
  const result = await contacts;
  if (result.outcome !== 'listed') {
    // La page a déjà vérifié la session et la MFA : tout autre refus est une
    // panne (refus fermé, sans détail).
    throw new ContactListUnavailableError();
  }
  return (
    <main className="auth-page">
      <PageHeader title="Mes contacts" />
      <RecoveryPhraseReminder userId={session.userId} />
      {/* App installée sur iPhone sans les clés de Safari (ADR 0031). */}
      <CopiedSessionCheck userId={session.userId} />
      <p>
        Vos contacts sont les proches à qui vous pourrez offrir un calendrier. Votre pseudo est{' '}
        <strong>{pseudo}</strong> : donnez-le à vos proches pour qu’ils vous invitent.
      </p>
      <ContactsPanel
        ownerId={session.userId}
        contacts={result.contacts.map((contact) => ({
          userId: contact.userId,
          pseudo: contact.pseudo,
          keys: contact.keys,
          verification: contact.verification,
        }))}
        invitations={result.invitations.map((invitation) => ({
          id: invitation.id,
          inviterPseudo: invitation.inviterPseudo,
        }))}
      />
    </main>
  );
}
