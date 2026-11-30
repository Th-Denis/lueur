/**
 * Page « Mes calendriers » (étape 5c-1, ADR 0016) : liste des calendriers du
 * compte et création d'un calendrier.
 *
 * Gardes : session (et étape MFA), pseudo choisi (sinon « /bienvenue »), puis
 * jeu de clés publié et appareil vérifié (sinon « /bienvenue/cles » : la RLS
 * ne montre rien et les fonctions refusent tout à un appareil non vérifié).
 *
 * Le navigateur ne reçoit que les copies SCELLÉES du titre et leurs
 * signatures : il les ouvre lui-même avec la clé de son coffre local. Le
 * serveur ne voit jamais un titre en clair (règle 1).
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import type { ReactNode } from 'react';

import { requireSignedInPage } from '../../features/auth/interface/page-guards';
import { listCalendars } from '../../features/calendars/application/calendar-management';
import { CalendarsOverview } from '../../features/calendars/interface/components/calendars-overview';
import { createCalendarDependencies } from '../../features/calendars/interface/composition';
import { requireVerifiedDevicePage } from '../../features/keys/interface/page-guards';

/** Titre de l'onglet. */
export const metadata: Metadata = { title: 'Mes calendriers · Lueur' };

/**
 * Erreur levée quand les calendriers ne peuvent pas être lus (refus fermé).
 * Non exportée : un fichier de page Next.js n'accepte que ses exports réservés.
 */
class CalendarListUnavailableError extends Error {
  public constructor() {
    super('Calendriers indisponibles.');
    this.name = 'CalendarListUnavailableError';
  }
}

/**
 * Page serveur des calendriers.
 *
 * @returns La page.
 * @throws {MfaStateUnavailableError} si l'état de la MFA ne peut pas être lu.
 * @throws {KeyStatusUnavailableError} si l'état des clés ne peut pas être lu.
 * @throws {CalendarListUnavailableError} si les calendriers ne peuvent pas être lus.
 */
export default async function CalendarsPage(): Promise<ReactNode> {
  const { session, pseudo } = await requireSignedInPage();
  if (pseudo === null) {
    redirect('/bienvenue');
  }
  await requireVerifiedDevicePage(session);
  const result = await listCalendars(await createCalendarDependencies());
  if (result.outcome !== 'listed') {
    // Session et MFA déjà vérifiées par la page : tout autre refus est une
    // panne (refus fermé, sans détail).
    throw new CalendarListUnavailableError();
  }
  return (
    <main className="auth-page">
      <h1>Mes calendriers</h1>
      <p>
        Créez un calendrier, puis choisissez parmi vos contacts ceux qui le recevront. Chaque photo
        restera cachée jusqu’à sa date d’ouverture.
      </p>
      <CalendarsOverview
        ownerId={session.userId}
        calendars={result.calendars.map((calendar) => ({
          id: calendar.id,
          titleRevision: calendar.titleRevision,
          sealedTitle: calendar.sealedTitle,
          titleSignature: calendar.titleSignature,
        }))}
      />
      <p>
        <Link href="/espace">Retour à mon espace</Link>
      </p>
    </main>
  );
}
