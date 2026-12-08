'use client';

/**
 * Vue unifiée des calendriers reçus (ADR 0026) : puces de filtre, grille du
 * mois avec un point par calendrier et par jour, visionneuse du jour.
 *
 * Sécurité (ADR 0026, D3, identique à 7a) :
 * - titres et photos ne s'ouvrent qu'avec la clé de signature du
 *   PROPRIÉTAIRE de chaque calendrier, retenue par le contrôle local
 *   (`useTrustedSenders`) ; une clé changée bloque tout ce calendrier, avec
 *   un renvoi vers la vérification en personne ;
 * - l'expéditeur attendu par les vérifications est toujours le propriétaire,
 *   jamais la valeur annoncée par le serveur ;
 * - la grille ne télécharge rien : seuls les états décidés par la base
 *   (`isOpen`, et `isSeen` pour les pastilles) colorent les points ; les
 *   photos ne sont demandées que dans la visionneuse : une case jamais vue
 *   au toucher de « Ouvrir », une case déjà vue seule après 300 ms de
 *   présence sur son étape, par la même route de révélation (ADR 0042,
 *   option A) ;
 * - la date de l'appareil ne sert qu'à l'affichage (mois initial,
 *   « aujourd'hui »), jamais à décider d'une ouverture.
 *
 * Le filtre est porté par l'adresse (`/recus?calendrier={id}`) : il est mis à
 * jour par `history.replaceState`, sans nouvelle requête au serveur.
 *
 * Cases vues (ADR 0038, D1 et D2) : l'état « vu » vient de la base
 * (`isSeen`, lisible du seul destinataire), complété par les photos affichées
 * pendant cette visite. Une photo affichée éteint sa pastille aussitôt et est
 * signalée à la base (`markItemsSeenAction`) ; si le signalement échoue, la
 * case redevient « à voir » au prochain affichage de la page.
 *
 * Pourquoi plus de cache de l'appareil (`localStorage`, ADR 0019) : la base
 * efface volontairement des vues (média remplacé, destinataire retiré) ; un
 * cache local qui les réécrirait marquerait « vu » un média jamais affiché
 * (relecture de sécurité ADR 0038, N5). La base est la seule source.
 */
import Link from 'next/link';
import { useCallback, useMemo, useState, type ReactNode } from 'react';

import type { CalendarSlot, OpenedItem } from '../../../application/received-ports';
import { markItemsSeenAction } from '../../item-view-actions';
import { RECEIVED_CHANGED_EVENT } from '../../received-status-snapshot';
import type { OpenableItem } from '../../media-opening';
import type { SeenItems } from '../../seen-items';
import type { RecipientTitleCopy } from '../../title-copies';
import { KEYS_UNAVAILABLE } from '../messages';
import { MonthGrid, type DayCell } from '../month-grid/month-grid';
import type { DayKey } from '../month-grid/month-calendar';
import { useRecipientTitles, useTrustedSenders, type ReceivedOwner } from '../received-trust';
import { useThumbnailBudget } from '../slot-door';
import { CalendarFilterChips } from './calendar-filter-chips';
import { CalendarLabel } from './calendar-label';
import { DayDots } from './day-dots';
import { DayViewer, type ViewerCalendar } from './day-viewer';
import {
  calendarColors,
  calendarNames,
  describeDay,
  filterCalendars,
  FORMER_CONTACT,
  groupSlotsByDay,
  hasUnseenSlot,
  withLocalSeen,
} from './received-days';
import { buildViewerSequence } from './viewer-sequence';

/** Calendrier reçu tel que la page le transmet. */
export interface ReceivedMonthCalendar {
  /** Copie du titre du destinataire. */
  readonly copy: RecipientTitleCopy;
  /** Propriétaire, ou `null` s'il n'est plus un contact. */
  readonly owner: ReceivedOwner | null;
  /** Cases (date et état décidés par la base). */
  readonly slots: readonly CalendarSlot[];
  /** Items des seules cases ouvertes. */
  readonly openedItems: readonly OpenedItem[];
}

/** Propriétés de la vue. */
export interface ReceivedMonthViewProps {
  /** Compte de la session (le destinataire). */
  readonly userId: string;
  /** Calendriers reçus, dans l'ordre des puces. */
  readonly calendars: readonly ReceivedMonthCalendar[];
  /** Filtre validé par la page (identifiant de la liste), ou `null` (« Tous »). */
  readonly initialFilter: string | null;
}

/**
 * Visionneuse ouverte : jour, et case à qui rendre le focus (et depuis
 * laquelle la visionneuse grandit, ADR 0042).
 */
interface OpenViewer {
  readonly day: DayKey;
  readonly trigger: HTMLButtonElement;
}

/**
 * Signale une case vue à la base, sans attendre ni bloquer la page. Un échec
 * est sans gravité : la case redevient « à voir » au prochain affichage, et
 * sera signalée de nouveau à sa prochaine ouverture. C'est pourquoi une
 * réponse `error` est ignorée et une exception (réseau coupé) avalée ; seule
 * une réponse `ok` prévient la pastille de l'onglet (ADR 0038, D3).
 *
 * @param itemId - Item affiché.
 */
function reportSeen(itemId: string): void {
  markItemsSeenAction([itemId])
    .then((result) => {
      // Enregistré : la pastille de l'onglet « Reçus » redemande l'état sans
      // attendre la vérification régulière (ADR 0038, D3).
      if (result.status === 'ok') {
        window.dispatchEvent(new Event(RECEIVED_CHANGED_EVENT));
      }
    })
    .catch(() => {
      // Réseau ou serveur indisponible : rien à faire, voir ci-dessus.
    });
}

/**
 * Met le filtre dans l'adresse, sans recharger la page.
 *
 * @param calendarId - Calendrier choisi, ou `null` (« Tous »).
 */
function writeFilterToAddress(calendarId: string | null): void {
  const url =
    calendarId === null ? '/recus' : `/recus?calendrier=${encodeURIComponent(calendarId)}`;
  window.history.replaceState(null, '', url);
}

/**
 * Vue unifiée des calendriers reçus.
 *
 * @param props - Voir `ReceivedMonthViewProps`.
 * @returns Les avertissements, les puces, la grille et la visionneuse.
 * @example
 * ```tsx
 * <ReceivedMonthView userId={id} calendars={calendars} initialFilter={filter} />
 * ```
 */
export function ReceivedMonthView({
  userId,
  calendars,
  initialFilter,
}: ReceivedMonthViewProps): ReactNode {
  // Un propriétaire par compte, même s'il a offert plusieurs calendriers.
  const owners = useMemo(() => {
    const byId = new Map<string, ReceivedOwner>();
    for (const calendar of calendars) {
      if (calendar.owner !== null) {
        byId.set(calendar.owner.userId, calendar.owner);
      }
    }
    return [...byId.values()];
  }, [calendars]);
  // Pourquoi les identifiants en plus des contacts : un propriétaire qui n'est
  // plus un contact doit figurer, retenu à `null`, pour rester bloqué.
  const ownerIds = useMemo(
    () => [...new Set(calendars.map((calendar) => calendar.copy.ownerId))],
    [calendars],
  );
  const copies = useMemo(() => calendars.map((calendar) => calendar.copy), [calendars]);
  const senders = useTrustedSenders(userId, owners, ownerIds);
  const titles = useRecipientTitles(userId, copies, senders);
  // Cases affichées pendant cette visite : la pastille s'éteint aussitôt,
  // sans attendre que la page soit relue.
  const [seenThisVisit, setSeenThisVisit] = useState<ReadonlySet<string>>(() => new Set());
  const seenHere = useCallback((itemId: string) => seenThisVisit.has(itemId), [seenThisVisit]);
  // Cases avec l'état « vu » de la base complété par celui de la visite.
  const seenCalendars = useMemo(
    () =>
      calendars.map((calendar) => ({
        ...calendar,
        slots: withLocalSeen(calendar.slots, seenHere),
      })),
    [calendars, seenHere],
  );
  // Mémoire des cases vues confiée aux portes : la base, puis la visite.
  const seen = useMemo<SeenItems>(() => {
    const seenByServer = new Set(
      calendars.flatMap((calendar) =>
        calendar.slots.filter((slot) => slot.isSeen).map((slot) => slot.itemId),
      ),
    );
    return {
      has: (itemId) => seenByServer.has(itemId) || seenHere(itemId),
      add: (itemId) => {
        setSeenThisVisit((previous) => new Set(previous).add(itemId));
        reportSeen(itemId);
      },
    };
  }, [calendars, seenHere]);
  const thumbnails = useThumbnailBudget();
  const [filter, setFilter] = useState<string | null>(initialFilter);
  const [viewer, setViewer] = useState<OpenViewer | null>(null);

  const colors = useMemo(
    () => calendarColors(calendars.map((calendar) => calendar.copy.id)),
    [calendars],
  );
  const titleOf = useCallback(
    (calendarId: string) => (titles.state === 'ready' ? titles.titles.get(calendarId) : undefined),
    [titles],
  );
  const names = useMemo(
    () =>
      calendarNames(
        calendars.map(({ copy, owner }) => ({
          id: copy.id,
          pseudo: owner?.pseudo ?? null,
          title: titleOf(copy.id)?.text ?? null,
        })),
      ),
    [calendars, titleOf],
  );
  const viewerCalendars = useMemo(() => {
    const byId = new Map<string, ViewerCalendar>();
    for (const { copy, owner, openedItems } of calendars) {
      const signingKey =
        senders.state === 'ready' ? (senders.signingKeys.get(copy.ownerId) ?? null) : null;
      const items = new Map<string, OpenableItem>();
      for (const item of openedItems) {
        // L'expéditeur attendu est le PROPRIÉTAIRE du calendrier (celui dont
        // la clé a été retenue), jamais la valeur annoncée par le serveur.
        items.set(item.id, { ...item, calendarId: copy.id, senderId: copy.ownerId });
      }
      byId.set(copy.id, {
        label: <CalendarLabel title={titleOf(copy.id)} pseudo={owner?.pseudo ?? null} />,
        ownerId: copy.ownerId,
        signingKey,
        encryptionKey:
          senders.state === 'ready' ? (senders.encryptionKeys.get(copy.ownerId) ?? null) : null,
        blocked: senders.state === 'ready' && signingKey === null,
        items,
      });
    }
    return byId;
  }, [calendars, senders, titleOf]);

  const visible = useMemo(
    () =>
      filterCalendars(
        seenCalendars.map((calendar) => ({ id: calendar.copy.id, slots: calendar.slots })),
        filter,
      ),
    [seenCalendars, filter],
  );
  const days = useMemo(() => groupSlotsByDay(visible), [visible]);
  const renderDay = useCallback(
    (day: DayKey): DayCell | null => {
      const groups = days.get(day);
      if (groups === undefined || groups.length === 0) {
        return null;
      }
      return {
        content: <DayDots groups={groups} colors={colors} />,
        label: describeDay(day, groups, names),
      };
    },
    [days, colors, names],
  );

  // Propriétaires dont la clé ne peut pas être crue : un avertissement chacun.
  const blockedOwners =
    senders.state === 'ready'
      ? ownerIds.filter((ownerId) => (senders.signingKeys.get(ownerId) ?? null) === null)
      : [];
  const pseudoOf = (ownerId: string): string =>
    owners.find((owner) => owner.userId === ownerId)?.pseudo ?? FORMER_CONTACT;

  if (calendars.length === 0) {
    return <p>Aucun calendrier ne vous a encore été offert.</p>;
  }

  return (
    <>
      {titles.state === 'unavailable' ? (
        <p className="auth-form__message auth-form__message--error" role="alert">
          {KEYS_UNAVAILABLE}
        </p>
      ) : null}
      {blockedOwners.map((ownerId) => (
        <p key={ownerId} className="auth-form__message auth-form__message--error" role="alert">
          La clé de {pseudoOf(ownerId)} a changé ou est illisible : rien ne peut être ouvert tant
          que vous ne l’avez pas vérifiée de nouveau en personne.{' '}
          <Link href="/contacts">Voir mes contacts</Link>
        </p>
      ))}
      <CalendarFilterChips
        chips={seenCalendars.map(({ copy, owner, slots }) => ({
          id: copy.id,
          label: <CalendarLabel title={titleOf(copy.id)} pseudo={owner?.pseudo ?? null} />,
          color: colors.get(copy.id) ?? 0,
          hasUnseen: hasUnseenSlot(slots),
        }))}
        selected={filter}
        onSelect={(calendarId) => {
          setFilter(calendarId);
          writeFilterToAddress(calendarId);
        }}
      />
      <MonthGrid
        label="Calendrier des photos reçues"
        renderDay={renderDay}
        onDayTap={(day, trigger) => {
          setViewer({ day, trigger });
        }}
      />
      {viewer === null ? null : (
        <DayViewer
          key={viewer.day}
          userId={userId}
          day={viewer.day}
          steps={buildViewerSequence(days.get(viewer.day) ?? [])}
          calendars={viewerCalendars}
          seen={seen}
          thumbnails={thumbnails}
          openedFrom={viewer.trigger}
          onClose={() => {
            const { trigger } = viewer;
            setViewer(null);
            // Retour du focus à la case qui a ouvert la visionneuse.
            if (trigger.isConnected) {
              trigger.focus();
            }
          }}
        />
      )}
    </>
  );
}
