'use client';

/**
 * Liste des calendriers reçus (étape 7a, ADR 0019, D1 et D2), sur la page
 * « Mes calendriers ».
 *
 * Chaque titre est ouvert dans le navigateur avec la clé du coffre local et
 * la clé de signature du propriétaire retenue par le contrôle local
 * (`useTrustedSenders`). Un propriétaire dont la clé a changé n'affiche
 * aucun titre (« à revérifier ») ; une copie refusée s'affiche « Titre
 * illisible », sans détail.
 *
 * Une pastille « à voir » (ADR 0038, D2) suit le titre d'un calendrier qui a
 * au moins une photo ouverte et pas encore vue (état lu en base par la page,
 * `received_unseen_calendars`), dite aussi en toutes lettres aux lecteurs
 * d'écran.
 */
import Link from 'next/link';
import { useMemo, type ReactNode } from 'react';

import type { RecipientTitleCopy } from '../title-copies';
import { CalendarTitleText } from './calendar-title-text';
import { calendarColors } from './received-month/received-days';
import { KEYS_UNAVAILABLE } from './messages';
import { useRecipientTitles, useTrustedSenders, type ReceivedOwner } from './received-trust';

/** Calendrier reçu tel que la page le transmet. */
export interface ReceivedCalendarItem {
  /** Copie scellée du titre du destinataire, ouverte dans le navigateur. */
  readonly copy: RecipientTitleCopy;
  /** Propriétaire, ou `null` s'il n'est plus un contact. */
  readonly owner: ReceivedOwner | null;
  /** Au moins une photo ouverte et pas encore vue (ADR 0038, D2). */
  readonly hasUnseen: boolean;
}

/** Propriétés du composant. */
export interface ReceivedCalendarsListProps {
  /** Compte de la session (le destinataire). */
  readonly userId: string;
  /** Calendriers reçus, du plus récent au plus ancien. */
  readonly calendars: readonly ReceivedCalendarItem[];
}

/**
 * Liste des calendriers reçus, chacun menant à la vue unifiée filtrée sur
 * lui (`/recus?calendrier={id}`, ADR 0026, D1).
 *
 * Pourquoi `ownerIds` en plus de `owners` : un propriétaire qui n'est plus un
 * contact n'a pas de jeu de clés à vérifier, mais doit tout de même figurer,
 * retenu à `null`, pour que ses titres restent bloqués plutôt qu'absents.
 *
 * @param props - Voir `ReceivedCalendarsListProps`.
 * @returns Le titre de section et la liste (ou un message si elle est vide).
 * @example
 * ```tsx
 * <ReceivedCalendarsList userId={session.userId} calendars={received} />
 * ```
 */
export function ReceivedCalendarsList({
  userId,
  calendars,
}: ReceivedCalendarsListProps): ReactNode {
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
  const ownerIds = useMemo(
    () => [...new Set(calendars.map((calendar) => calendar.copy.ownerId))],
    [calendars],
  );
  const copies = useMemo(() => calendars.map((calendar) => calendar.copy), [calendars]);
  // Même couleur que dans la grille et les filtres de « Reçus » (même
  // attribution par identifiant) : la marque fait le lien (ADR 0048).
  const colors = useMemo(() => calendarColors(copies.map((copy) => copy.id)), [copies]);
  const senders = useTrustedSenders(userId, owners, ownerIds);
  const titles = useRecipientTitles(userId, copies, senders);

  return (
    <>
      <h2>Calendriers reçus</h2>
      {/* `useRecipientTitles` relaie l'état des expéditeurs tant qu'ils ne sont
          pas prêts : ce message couvre aussi un coffre local illisible. */}
      {titles.state === 'unavailable' ? (
        <p className="auth-form__message auth-form__message--error" role="alert">
          {KEYS_UNAVAILABLE}
        </p>
      ) : null}
      {calendars.length === 0 ? (
        <p>Aucun calendrier ne vous a encore été offert.</p>
      ) : (
        <ul className="calendar-list" aria-busy={titles.state === 'loading'}>
          {calendars.map(({ copy, owner, hasUnseen }) => {
            const title = titles.state === 'ready' ? titles.titles.get(copy.id) : undefined;
            const from = owner?.pseudo ?? 'un ancien contact';
            return (
              <li key={copy.id} className="calendar-list__item">
                <Link href={`/recus?calendrier=${copy.id}`}>
                  <span
                    className={`day-dot day-dot--open calendar-mark calendar-color-${String(
                      colors.get(copy.id) ?? 0,
                    )}`}
                    aria-hidden="true"
                  />
                  {title === undefined ? (
                    'Calendrier reçu'
                  ) : title.blocked ? (
                    'Calendrier reçu (clé à revérifier)'
                  ) : (
                    <CalendarTitleText title={title.text} />
                  )}
                  {hasUnseen ? (
                    <>
                      {' '}
                      <span className="new-badge" aria-hidden="true" />
                      <span className="sr-only"> (photos à voir)</span>
                    </>
                  ) : null}
                </Link>{' '}
                <span>de {from}</span>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}
