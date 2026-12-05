/**
 * Page « Reçus » : vue unifiée des calendriers reçus (ADR 0026) : une grille
 * du mois où chaque case regroupe tous les calendriers, des filtres, et une
 * visionneuse du jour.
 *
 * Mêmes gardes que « /calendriers » : session (et étape MFA), pseudo choisi
 * (sinon « /bienvenue »), puis jeu de clés publié et appareil vérifié.
 *
 * Le navigateur reçoit, comme pour l'ancienne page d'un calendrier reçu
 * (ADR 0019, D1), pour au plus 50 calendriers : la copie scellée du titre du
 * destinataire, les cases (date et état décidés par la base, à l'heure du
 * serveur ; depuis l'ADR 0038, aussi l'état « vu » de chaque case ouverte,
 * lu dans les seules lignes `item_views` du compte, qui allume les pastilles
 * « à voir ») et, pour les seules cases déjà ouvertes, l'item (champs
 * signés) et la clé enveloppée du destinataire ; jamais une photo ni un
 * fichier chiffré.
 * Il reçoit aussi le contact propriétaire de chacun (jeu de clés actif,
 * vérification enregistrée) pour recalculer lui-même si sa clé peut être crue
 * (règle 1).
 *
 * Le filtre `?calendrier={id}` n'est retenu que s'il désigne un calendrier de
 * la liste ; toute autre valeur donne « Tous », sans distinction.
 *
 * Depuis l'ADR 0030, c'est aussi la page ouverte par un clic sur la
 * notification du jour de révélation (`/sw.js`) : elle retire la pastille de
 * l'icône de l'application installée (`ClearAppBadge`), les cases du jour
 * étant alors à l'écran.
 */
import type { Metadata } from 'next';
import type { ReactNode } from 'react';

import { readReceivedOverview } from '../../../../features/calendars/application/received-calendars';
import { resolveCalendarFilter } from '../../../../features/calendars/interface/components/received-month/received-days';
import { ReceivedMonthView } from '../../../../features/calendars/interface/components/received-month/received-month-view';
import { createReceivedDependencies } from '../../../../features/calendars/interface/composition';
import { RecoveryPhraseReminder } from '../../../../features/keys/interface/components/recovery-phrase-reminder';
import { CopiedSessionCheck } from '../../../../features/keys/interface/components/copied-session-check';
import { requireReadyPage } from '../../../../features/keys/interface/page-guards';
import { ClearAppBadge } from '../../../../ui/install/clear-app-badge';
import { startEarly } from '../../../../server/start-early';
import { PageHeader } from '../../../../ui/page-header';

/** Titre de l'onglet : générique, les titres réels ne sont connus que du navigateur. */
export const metadata: Metadata = { title: 'Calendriers reçus · Lueur' };

/**
 * Erreur levée quand les calendriers reçus ne peuvent pas être lus (refus fermé).
 * Non exportée : un fichier de page Next.js n'accepte que ses exports réservés.
 */
class ReceivedOverviewUnavailableError extends Error {
  public constructor() {
    super('Calendriers reçus indisponibles.');
    this.name = 'ReceivedOverviewUnavailableError';
  }
}

/** Propriétés de la page (paramètres de recherche asynchrones, Next.js 16). */
interface ReceivedPageProps {
  readonly searchParams: Promise<Readonly<Record<string, string | string[] | undefined>>>;
}

/**
 * Page serveur de la vue unifiée des calendriers reçus.
 *
 * @param props - Paramètres de recherche (`calendrier`).
 * @returns La page.
 * @throws {MfaStateUnavailableError} si l'état de la MFA ne peut pas être lu.
 * @throws {KeyStatusUnavailableError} si l'état des clés ne peut pas être lu.
 * @throws {ReceivedOverviewUnavailableError} si un calendrier ne peut pas être lu.
 */
export default async function ReceivedPage({
  searchParams,
}: ReceivedPageProps): Promise<ReactNode> {
  // Session, étape MFA, pseudo, clés et appareil, lus ensemble (ADR 0034).
  // Données demandées pendant la garde, lues seulement après elle (ADR 0034).
  const overview = startEarly(readReceivedOverview(await createReceivedDependencies()));
  const { session } = await requireReadyPage();
  const result = await overview;
  if (result.outcome !== 'listed') {
    // Session et MFA déjà vérifiées par la page : tout autre refus est une
    // panne (refus fermé, sans détail).
    throw new ReceivedOverviewUnavailableError();
  }
  const { calendrier } = await searchParams;
  const filter = resolveCalendarFilter(
    calendrier,
    result.calendars.map(({ detail }) => detail.calendar.id),
  );
  return (
    <main className="auth-page month-page">
      <PageHeader title="Calendriers reçus" />
      {/* Pastille de l'icône retirée : les cases du jour sont à l'écran (ADR 0030). */}
      <ClearAppBadge />
      <RecoveryPhraseReminder userId={session.userId} />
      {/* App installée sur iPhone sans les clés de Safari (ADR 0031). */}
      <CopiedSessionCheck userId={session.userId} />
      <p>Chaque photo s’ouvre à sa date, à l’heure de chez vous. Touchez un jour pour la voir.</p>
      {/* Champs recopiés un à un : le composant client ne reçoit que ce dont
          il a besoin, jamais une ligne entière venue de la base. */}
      <ReceivedMonthView
        userId={session.userId}
        initialFilter={filter}
        calendars={result.calendars.map(({ detail, owner }) => ({
          copy: {
            id: detail.calendar.id,
            ownerId: detail.calendar.ownerId,
            titleRevision: detail.calendar.titleRevision,
            sealedTitle: detail.calendar.sealedTitle,
            titleSignature: detail.calendar.titleSignature,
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
          slots: detail.slots.map((slot) => ({
            itemId: slot.itemId,
            revealLocal: slot.revealLocal,
            isOpen: slot.isOpen,
            isSeen: slot.isSeen,
          })),
          openedItems: detail.openedItems.map((item) => ({
            id: item.id,
            revision: item.revision,
            senderId: item.senderId,
            revealLocal: item.revealLocal,
            mediaType: item.mediaType,
            photoHash: item.photoHash,
            thumbnailHash: item.thumbnailHash,
            grant: item.grant,
          })),
        }))}
      />
    </main>
  );
}
