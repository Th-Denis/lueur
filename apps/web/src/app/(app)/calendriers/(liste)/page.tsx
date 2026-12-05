/**
 * Page « Mes calendriers » (étape 5c-1, ADR 0016) : liste des calendriers du
 * compte et création d'un calendrier ; depuis l'étape 7a (ADR 0019), les
 * calendriers reçus.
 *
 * Gardes : session (et étape MFA), pseudo choisi (sinon « /bienvenue »), puis
 * jeu de clés publié et appareil vérifié (sinon « /bienvenue/cles » : la RLS
 * ne montre rien et les fonctions refusent tout à un appareil non vérifié).
 *
 * Le navigateur ne reçoit que les copies SCELLÉES du titre et leurs
 * signatures : il les ouvre lui-même avec la clé de son coffre local. Le
 * serveur ne voit jamais un titre en clair (règle 1).
 *
 * Depuis l'ADR 0038 (D2), chaque calendrier reçu porte aussi `hasUnseen`
 * (au moins une case ouverte pas encore vue, `received_unseen_calendars`),
 * qui affiche sa pastille « à voir » ; une panne de cette lecture rend la page
 * indisponible comme les autres (refus fermé).
 */
import type { Metadata } from 'next';
import type { ReactNode } from 'react';

import { listCalendars } from '../../../../features/calendars/application/calendar-management';
import { listReceivedCalendars } from '../../../../features/calendars/application/received-calendars';
import { CalendarsOverview } from '../../../../features/calendars/interface/components/calendars-overview';
import { ReceivedCalendarsList } from '../../../../features/calendars/interface/components/received-calendars-list';
import {
  createCalendarDependencies,
  createReceivedDependencies,
} from '../../../../features/calendars/interface/composition';
import { RecoveryPhraseReminder } from '../../../../features/keys/interface/components/recovery-phrase-reminder';
import { CopiedSessionCheck } from '../../../../features/keys/interface/components/copied-session-check';
import { requireReadyPage } from '../../../../features/keys/interface/page-guards';
import { startEarly } from '../../../../server/start-early';
import { PageHeader } from '../../../../ui/page-header';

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
  // Session, étape MFA, pseudo, clés et appareil, lus ensemble (ADR 0034).
  // Données demandées pendant la garde, lues seulement après elle (ADR 0034).
  // Dépendances assemblées AVANT de lancer les lectures (aucune lecture
  // orpheline si l'assemblage échoue).
  const [calendarDependencies, receivedDependencies] = await Promise.all([
    createCalendarDependencies(),
    createReceivedDependencies(),
  ]);
  const lists = startEarly(
    Promise.all([listCalendars(calendarDependencies), listReceivedCalendars(receivedDependencies)]),
  );
  const { session } = await requireReadyPage();
  const [result, received] = await lists;
  if (result.outcome !== 'listed' || received.outcome !== 'listed') {
    // Session et MFA déjà vérifiées par la page : tout autre refus est une
    // panne (refus fermé, sans détail).
    throw new CalendarListUnavailableError();
  }
  return (
    <main className="auth-page">
      <PageHeader title="Mes calendriers" />
      <RecoveryPhraseReminder userId={session.userId} />
      {/* App installée sur iPhone sans les clés de Safari (ADR 0031). */}
      <CopiedSessionCheck userId={session.userId} />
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
      {/* Champs recopiés un à un : le composant client ne reçoit que ce dont
          il a besoin pour ouvrir le titre et contrôler la clé du propriétaire,
          jamais une ligne entière venue de la base. */}
      <ReceivedCalendarsList
        userId={session.userId}
        calendars={received.calendars.map(({ calendar, owner, hasUnseen }) => ({
          copy: {
            id: calendar.id,
            ownerId: calendar.ownerId,
            titleRevision: calendar.titleRevision,
            sealedTitle: calendar.sealedTitle,
            titleSignature: calendar.titleSignature,
          },
          owner:
            owner === null
              ? null
              : {
                  userId: owner.userId,
                  pseudo: owner.pseudo,
                  keys: owner.keys,
                  verification: owner.verification,
                },
          hasUnseen,
        }))}
      />
    </main>
  );
}
