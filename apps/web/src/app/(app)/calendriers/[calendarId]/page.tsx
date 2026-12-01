/**
 * Page d'un calendrier (étape 5c-1, ADR 0016) : titre, renommage,
 * destinataires et suppression, pour son propriétaire ; depuis l'étape 5c-2
 * (ADR 0017), ses photos (ajout, remplacement, retrait, partage avec un
 * destinataire ajouté) ; depuis l'ADR 0026, ses photos sont présentées en
 * grille du mois, avec l'édition d'un jour (jusqu'à 5 photos par jour).
 * L'en-tête (retour, titre, crayon, menu « ⋮ ») est dessiné par
 * `CalendarEditor` et non par `PageHeader` : le titre n'est connu qu'une fois
 * ouvert dans le navigateur (ADR 0028, D4).
 *
 * Mêmes gardes que « /calendriers ». Un identifiant mal formé, un calendrier
 * absent, supprimé ou d'un autre compte donnent la même page 404 : aucune
 * distinction (A01, IDOR). La RLS reste seule juge de ce qui est lu.
 *
 * Le navigateur reçoit la copie scellée du titre du propriétaire, les
 * destinataires actuels, les photos (date, état, gel, empreintes et l'accès
 * du propriétaire, jamais une photo ni un fichier chiffré) et les contacts du
 * compte avec leur jeu de clés actif et leur vérification enregistrée : il
 * ouvre le titre, recalcule l'état de chaque contact et scelle lui-même les
 * copies et les photos (règle 1).
 */
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import type { ReactNode } from 'react';

import { readCalendar } from '../../../../features/calendars/application/calendar-management';
import { listItems } from '../../../../features/calendars/application/item-management';
import { CalendarEditor } from '../../../../features/calendars/interface/components/calendar-editor';
import {
  createCalendarDependencies,
  createItemDependencies,
} from '../../../../features/calendars/interface/composition';
import { RecoveryPhraseReminder } from '../../../../features/keys/interface/components/recovery-phrase-reminder';
import { CopiedSessionCheck } from '../../../../features/keys/interface/components/copied-session-check';
import { requireReadyPage } from '../../../../features/keys/interface/page-guards';
import { startEarly } from '../../../../server/start-early';

/** Titre de l'onglet : générique, le titre réel n'est connu que du navigateur. */
export const metadata: Metadata = { title: 'Calendrier · Lueur' };

/**
 * Erreur levée quand le calendrier ne peut pas être lu (refus fermé).
 * Non exportée : un fichier de page Next.js n'accepte que ses exports réservés.
 */
class CalendarUnavailableError extends Error {
  public constructor() {
    super('Calendrier indisponible.');
    this.name = 'CalendarUnavailableError';
  }
}

/** Propriétés de la page (paramètres de route asynchrones, Next.js 16). */
interface CalendarPageProps {
  readonly params: Promise<{ readonly calendarId: string }>;
}

/**
 * Page serveur d'un calendrier.
 *
 * @param props - Paramètres de route.
 * @returns La page.
 * @throws {MfaStateUnavailableError} si l'état de la MFA ne peut pas être lu.
 * @throws {KeyStatusUnavailableError} si l'état des clés ne peut pas être lu.
 * @throws {CalendarUnavailableError} si le calendrier ne peut pas être lu.
 */
export default async function CalendarPage({ params }: CalendarPageProps): Promise<ReactNode> {
  // Session, étape MFA, pseudo, clés et appareil, lus ensemble (ADR 0034).
  const { calendarId } = await params;
  // Données demandées pendant la garde, lues seulement après elle (ADR 0034).
  // Dépendances assemblées AVANT de lancer les lectures : si l'une échoue,
  // aucune lecture déjà partie ne reste sans suivi.
  const [calendarDependencies, itemDependencies] = await Promise.all([
    createCalendarDependencies(),
    createItemDependencies(),
  ]);
  const reads = startEarly(
    Promise.all([
      readCalendar(calendarDependencies, calendarId),
      listItems(itemDependencies, calendarId),
    ]),
  );
  const { session } = await requireReadyPage();
  const [result, itemList] = await reads;
  if (result.outcome === 'not_found') {
    notFound();
  }
  // Items lus avec le même filtre que le calendrier (expéditeur = compte) :
  // un calendrier trouvé a forcément une liste ; tout autre cas est une panne.
  if (result.outcome !== 'found' || itemList.outcome !== 'listed') {
    throw new CalendarUnavailableError();
  }
  const { calendar, recipientIds } = result.detail;
  return (
    // `month-page` : page plus large, sans marges sur téléphone, pour que
    // chaque case de la grille du mois garde au moins 44 px (ADR 0026).
    // `page--wide` : sur PC, place pour deux colonnes, la grille et le
    // panneau des destinataires (ADR 0028, D4).
    <main className="auth-page month-page page--wide">
      <RecoveryPhraseReminder userId={session.userId} />
      {/* App installée sur iPhone sans les clés de Safari (ADR 0031). */}
      <CopiedSessionCheck userId={session.userId} />
      <CalendarEditor
        ownerId={session.userId}
        calendar={{
          id: calendar.id,
          titleRevision: calendar.titleRevision,
          sealedTitle: calendar.sealedTitle,
          titleSignature: calendar.titleSignature,
        }}
        recipientIds={recipientIds}
        contacts={result.contacts.map((contact) => ({
          userId: contact.userId,
          pseudo: contact.pseudo,
          keys: contact.keys,
          verification: contact.verification,
        }))}
        items={itemList.items}
      />
    </main>
  );
}
