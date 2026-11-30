/**
 * Page d'un calendrier (étape 5c-1, ADR 0016) : titre, renommage,
 * destinataires et suppression, pour son propriétaire.
 *
 * Mêmes gardes que « /calendriers ». Un identifiant mal formé, un calendrier
 * absent, supprimé ou d'un autre compte donnent la même page 404 : aucune
 * distinction (A01, IDOR). La RLS reste seule juge de ce qui est lu.
 *
 * Le navigateur reçoit la copie scellée du titre du propriétaire, les
 * destinataires actuels et les contacts du compte avec leur jeu de clés
 * actif et leur vérification enregistrée : il ouvre le titre, recalcule
 * l'état de chaque contact et scelle lui-même les copies (règle 1).
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import type { ReactNode } from 'react';

import { requireSignedInPage } from '../../../features/auth/interface/page-guards';
import { readCalendar } from '../../../features/calendars/application/calendar-management';
import { CalendarEditor } from '../../../features/calendars/interface/components/calendar-editor';
import { createCalendarDependencies } from '../../../features/calendars/interface/composition';
import { requireVerifiedDevicePage } from '../../../features/keys/interface/page-guards';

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
  const { session, pseudo } = await requireSignedInPage();
  if (pseudo === null) {
    redirect('/bienvenue');
  }
  await requireVerifiedDevicePage(session);
  const { calendarId } = await params;
  const result = await readCalendar(await createCalendarDependencies(), calendarId);
  if (result.outcome === 'not_found') {
    notFound();
  }
  if (result.outcome !== 'found') {
    throw new CalendarUnavailableError();
  }
  const { calendar, recipientIds } = result.detail;
  return (
    <main className="auth-page">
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
      />
      <p>
        <Link href="/calendriers">Retour à mes calendriers</Link>
      </p>
    </main>
  );
}
