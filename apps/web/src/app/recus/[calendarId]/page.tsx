/**
 * Page d'un calendrier reçu (étape 7a, ADR 0019) : titre, cases verrouillées
 * ou ouvertes, ouverture des photos.
 *
 * Mêmes gardes que « /calendriers ». Un identifiant mal formé, un calendrier
 * absent, supprimé, ou dont le compte n'est pas destinataire donnent la même
 * page 404 : aucune distinction (A01, IDOR). La RLS reste seule juge.
 *
 * Le navigateur reçoit la copie scellée du titre du destinataire, les cases
 * (date et état décidés par la base, à l'heure du serveur) et, pour les seules
 * cases déjà ouvertes, l'item (champs signés) et la clé enveloppée du
 * destinataire ; jamais une photo ni un fichier chiffré. Il reçoit aussi le
 * contact propriétaire (jeu de clés actif, vérification enregistrée) pour
 * recalculer lui-même si sa clé peut être crue (règle 1).
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import type { ReactNode } from 'react';

import { requireSignedInPage } from '../../../features/auth/interface/page-guards';
import { readReceivedCalendar } from '../../../features/calendars/application/received-calendars';
import { ReceivedCalendar } from '../../../features/calendars/interface/components/received-calendar';
import { createReceivedDependencies } from '../../../features/calendars/interface/composition';
import { requireVerifiedDevicePage } from '../../../features/keys/interface/page-guards';

/** Titre de l'onglet : générique, le titre réel n'est connu que du navigateur. */
export const metadata: Metadata = { title: 'Calendrier reçu · Lueur' };

/**
 * Erreur levée quand le calendrier ne peut pas être lu (refus fermé).
 * Non exportée : un fichier de page Next.js n'accepte que ses exports réservés.
 */
class ReceivedCalendarUnavailableError extends Error {
  public constructor() {
    super('Calendrier indisponible.');
    this.name = 'ReceivedCalendarUnavailableError';
  }
}

/** Propriétés de la page (paramètres de route asynchrones, Next.js 16). */
interface ReceivedCalendarPageProps {
  readonly params: Promise<{ readonly calendarId: string }>;
}

/**
 * Page serveur d'un calendrier reçu.
 *
 * @param props - Paramètres de route.
 * @returns La page.
 * @throws {MfaStateUnavailableError} si l'état de la MFA ne peut pas être lu.
 * @throws {KeyStatusUnavailableError} si l'état des clés ne peut pas être lu.
 * @throws {ReceivedCalendarUnavailableError} si le calendrier ne peut pas être lu.
 */
export default async function ReceivedCalendarPage({
  params,
}: ReceivedCalendarPageProps): Promise<ReactNode> {
  const { session, pseudo } = await requireSignedInPage();
  if (pseudo === null) {
    redirect('/bienvenue');
  }
  await requireVerifiedDevicePage(session);
  const { calendarId } = await params;
  const result = await readReceivedCalendar(await createReceivedDependencies(), calendarId);
  if (result.outcome === 'not_found') {
    notFound();
  }
  if (result.outcome !== 'found') {
    throw new ReceivedCalendarUnavailableError();
  }
  const { calendar, slots, openedItems } = result.detail;
  const { owner } = result;
  return (
    <main className="auth-page">
      <ReceivedCalendar
        userId={session.userId}
        calendar={{
          id: calendar.id,
          ownerId: calendar.ownerId,
          titleRevision: calendar.titleRevision,
          sealedTitle: calendar.sealedTitle,
          titleSignature: calendar.titleSignature,
        }}
        owner={
          owner === null
            ? null
            : {
                userId: owner.userId,
                pseudo: owner.pseudo,
                keys: owner.keys,
                verification: owner.verification,
              }
        }
        slots={slots}
        openedItems={openedItems}
      />
      <p>
        <Link href="/calendriers">Retour à mes calendriers</Link>
      </p>
    </main>
  );
}
