'use client';

/**
 * Photos d'un calendrier, côté propriétaire (étape 5c-2, ADR 0017 ; grille
 * du mois depuis l'ADR 0026, Conséquences et D4 ; composant client).
 *
 * La liste des photos est remplacée par la grille générique du mois
 * (`MonthGrid`) :
 * - une case avec une photo montre sa miniature, déchiffrée dans le
 *   navigateur (au plus 25 chargées d'office par affichage, les autres au
 *   tap) ; plusieurs photos donnent des cartes empilées avec « ×N » ; une
 *   photo figée porte un petit cadenas ;
 * - le mois affiché au départ est celui de la prochaine photo à venir,
 *   sinon le mois courant (jour de l'appareil : affichage seulement) ;
 * - un tap sur une case ouvre l'édition du jour (`DayEditor`) : ajout de
 *   jusqu'à 5 photos par jour, envoyées l'une après l'autre ; remplacement
 *   et retrait selon les règles de l'étape 5c-2 (gel, confirmation) ;
 * - une case dont une photo a reçu une réaction porte une pastille, et
 *   l'édition du jour liste les réactions (ADR 0036, D4).
 *
 * Chaque photo suit le parcours de l'étape 5c-2 (`owner-month/photo-sending`) :
 * préparation sans EXIF, chiffrement dans le navigateur, dépôt par notre
 * origine, confirmation. Le serveur ne voit que des fichiers chiffrés
 * (règle 1) ; la base reste juge des plafonds (200 par calendrier, 5 par
 * jour) et du gel.
 */
import { useRouter } from 'next/navigation';
import { useCallback, useMemo, useState, type ReactNode } from 'react';

import { useOwnerReactions } from '../../../reactions/interface/components/use-owner-reactions';
import type { ReactionAuthor } from '../../../reactions/interface/owner-reactions';
import type { OwnedItem } from '../../application/item-ports';
import type { TitleRecipient } from '../title-copies';
import type { DayKey } from './month-grid/month-calendar';
import { MonthGrid } from './month-grid/month-grid';
import { DayEditor } from './owner-month/day-editor';
import { OwnerDayCell } from './owner-month/owner-day-cell';
import {
  dayCellLabel,
  groupItemsByDay,
  pickInitialMonth,
  summarizeDay,
} from './owner-month/owner-days';
import { useOwnerThumbnails } from './owner-month/use-owner-thumbnails';

/** Propriétés du composant. */
export interface CalendarItemsProps {
  /** Compte de la session : expéditeur et clé du coffre local. */
  readonly ownerId: string;
  /** Calendrier affiché. */
  readonly calendarId: string;
  /** Items du calendrier, par date d'ouverture. */
  readonly items: readonly OwnedItem[];
  /**
   * Destinataires actuels à qui sceller, ou `null` si l'un d'eux ne peut pas
   * recevoir de copie (clé changée, clés illisibles, état en cours de calcul).
   */
  readonly sealRecipients: () => readonly TitleRecipient[] | null;
  /**
   * Destinataires qui peuvent avoir réagi, avec leur clé de signature
   * retenue, ou `null` pendant le contrôle local (ADR 0036).
   */
  readonly reactionAuthors: ReadonlyMap<string, ReactionAuthor> | null;
  /** Une autre opération de la page est en cours. */
  readonly disabled: boolean;
}

/** Édition ouverte : jour, et case à qui rendre le focus. */
interface OpenDay {
  readonly day: DayKey;
  readonly trigger: HTMLButtonElement;
}

/** Aucune photo : liste vide stable (évite un nouveau tableau à chaque rendu). */
const NO_ITEMS: readonly OwnedItem[] = [];

/**
 * Photos d'un calendrier : grille du mois et édition d'un jour.
 *
 * @param props - Voir `CalendarItemsProps`.
 * @returns La section « Photos » : consigne, grille du mois et, si un jour
 *   est ouvert, son édition.
 * @example
 * ```tsx
 * <CalendarItems ownerId={ownerId} calendarId={id} items={items} sealRecipients={seal} reactionAuthors={authors} disabled={pending} />
 * ```
 */
export function CalendarItems({
  ownerId,
  calendarId,
  items,
  sealRecipients,
  reactionAuthors,
  disabled,
}: CalendarItemsProps): ReactNode {
  const router = useRouter();
  const [openDay, setOpenDay] = useState<OpenDay | null>(null);
  const days = useMemo(() => groupItemsByDay(items), [items]);
  const thumbnails = useOwnerThumbnails(ownerId, calendarId, items);
  const initialMonth = useCallback((today: DayKey) => pickInitialMonth(items, today), [items]);
  // Réactions reçues (ADR 0036) : seulement sur des photos prêtes.
  const readyItems = useMemo(() => items.filter((item) => item.status === 'ready'), [items]);
  const reactions = useOwnerReactions(ownerId, calendarId, readyItems, reactionAuthors);

  return (
    <section aria-labelledby="calendar-items-heading" className="owner-month">
      <h2 id="calendar-items-heading">Photos</h2>
      <p className="auth-form__hint">
        {items.length === 0
          ? 'Aucune photo pour l’instant. Touchez un jour pour en ajouter (5 au plus par jour).'
          : 'Touchez un jour pour voir, ajouter, remplacer ou retirer ses photos (5 au plus par jour).'}
      </p>
      <MonthGrid
        label="Calendrier de mes photos"
        monthPicker
        initialMonth={initialMonth}
        renderDay={(day) => {
          const dayItems = days.get(day) ?? NO_ITEMS;
          const summary = summarizeDay(dayItems);
          const reacted = dayItems.some((item) => reactions.byItem.has(item.id));
          return {
            label: reacted
              ? `${dayCellLabel(day, summary)}, avec des réactions`
              : dayCellLabel(day, summary),
            className:
              summary.count === 0
                ? 'month-grid__day--empty owner-day'
                : 'month-grid__day--filled month-grid__day--photos owner-day',
            content: <OwnerDayCell items={dayItems} thumbnails={thumbnails} reacted={reacted} />,
          };
        }}
        onDayTap={(day, trigger) => {
          setOpenDay({ day, trigger });
        }}
      />
      {openDay === null ? null : (
        <DayEditor
          day={openDay.day}
          items={days.get(openDay.day) ?? NO_ITEMS}
          sending={{ ownerId, calendarId, sealRecipients }}
          disabled={disabled}
          thumbnails={thumbnails}
          reactions={reactions.byItem}
          onChanged={() => {
            router.refresh();
          }}
          onClose={() => {
            const { trigger } = openDay;
            setOpenDay(null);
            // Retour du focus à la case qui a ouvert l'édition.
            if (trigger.isConnected) {
              trigger.focus();
            }
          }}
        />
      )}
    </section>
  );
}
