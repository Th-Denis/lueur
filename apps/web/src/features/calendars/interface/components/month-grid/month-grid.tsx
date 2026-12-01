'use client';

/**
 * Grille d'un mois, générique (ADR 0026, D1) : semaines du lundi au
 * dimanche, cases carrées sur toute la largeur, aujourd'hui mis en évidence,
 * flèches « mois précédent / suivant », bouton « Aujourd'hui » et balayage
 * horizontal au doigt.
 *
 * Rien n'y est propre aux calendriers reçus : le contenu de chaque case vient
 * de `renderDay` et le tap de `onDayTap`. La gestion de ses propres
 * calendriers l'utilise aussi (`owner-month/`, ADR 0026, Conséquences).
 *
 * Le mois initial est celui de l'appareil (affichage seulement, voir
 * `useDeviceToday`), ou celui que choisit `initialMonth` à partir de ce jour
 * (la grille du propriétaire ouvre sur sa prochaine photo) ; avant
 * l'hydratation, la grille n'est pas dessinée (le serveur ne connaît pas la
 * date de l'appareil). Avec `monthPicker`, un champ « Aller au mois » mène
 * directement à un mois lointain (un calendrier préparé des années à
 * l'avance), sans des dizaines de flèches.
 *
 * Accessibilité : une liste ordonnée de jours ; une case avec contenu est un
 * bouton dont le nom (`DayCell.label`) dit la date et le contenu ; la case
 * d'aujourd'hui porte `aria-current="date"` ; le mois affiché est annoncé
 * (`aria-live`). Cibles d'au moins 44 px sur un écran de 375 px.
 */
import { useId, useState, type ReactNode } from 'react';

import {
  buildMonthWeeks,
  dayNumber,
  formatDay,
  formatMonth,
  monthOfDay,
  sameMonth,
  shiftMonth,
  WEEKDAY_LABELS,
  type DayKey,
  type MonthKey,
} from './month-calendar';
import { useDeviceToday } from './use-device-today';
import { useHorizontalSwipe } from './use-horizontal-swipe';
import { ChevronLeftIcon, ChevronRightIcon, TodayIcon } from '../../../../../ui/icons';

/** Contenu d'une case qui a quelque chose à montrer. */
export interface DayCell {
  /** Contenu visuel, sous le numéro du jour (décoratif, caché aux lecteurs d'écran). */
  readonly content: ReactNode;
  /** Nom accessible complet du bouton (date comprise). */
  readonly label: string;
  /**
   * Classe ajoutée à la case (variante visuelle propre à la vue, par
   * exemple une case vide de la grille du propriétaire). Par défaut, la case
   * prend le style « remplie ».
   */
  readonly className?: string;
}

/** Propriétés de la grille. */
export interface MonthGridProps {
  /**
   * Contenu d'un jour, ou `null` si le jour est vide (case non cliquable).
   * Appelé pour chaque jour du mois affiché.
   */
  readonly renderDay: (day: DayKey) => DayCell | null;
  /**
   * Tap (ou Entrée) sur une case avec contenu.
   *
   * @param day - Jour choisi.
   * @param trigger - Bouton de la case, pour y rendre le focus ensuite.
   */
  readonly onDayTap: (day: DayKey, trigger: HTMLButtonElement) => void;
  /** Nom accessible de la grille (ex. « Calendrier des photos reçues »). */
  readonly label: string;
  /**
   * Mois affiché au départ, choisi à partir du jour de l'appareil (par
   * défaut : le mois de ce jour). Affichage seulement.
   */
  readonly initialMonth?: (today: DayKey) => MonthKey | null;
  /** Affiche le champ « Aller au mois » (`AAAA-MM`). */
  readonly monthPicker?: boolean;
}

/** Forme d'un mois saisi (`<input type="month">`, ou texte de repli). */
const MONTH_INPUT_PATTERN = /^(\d{4})-(\d{2})$/;

/**
 * Lit un mois saisi.
 *
 * @param value - Valeur du champ, `AAAA-MM`.
 * @returns Le mois, ou `null` si la saisie n'en est pas un.
 */
function parseMonthInput(value: string): MonthKey | null {
  const match = MONTH_INPUT_PATTERN.exec(value.trim());
  if (match === null) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  return month >= 1 && month <= 12 ? { year, month } : null;
}

/**
 * Valeur d'un mois pour le champ.
 *
 * @param month - Mois.
 * @returns `AAAA-MM`.
 */
function monthInputValue(month: MonthKey): string {
  return `${String(month.year).padStart(4, '0')}-${String(month.month).padStart(2, '0')}`;
}

/**
 * Grille du mois avec sa navigation.
 *
 * @param props - Voir `MonthGridProps`.
 * @returns La grille, ou un message d'attente avant l'hydratation.
 * @example
 * ```tsx
 * <MonthGrid label="Photos reçues" renderDay={render} onDayTap={open} />
 * ```
 */
export function MonthGrid({
  renderDay,
  onDayTap,
  label,
  initialMonth,
  monthPicker = false,
}: MonthGridProps): ReactNode {
  const today = useDeviceToday();
  const pickerId = useId();
  // `null` : le mois de départ (suit la date de l'appareil tant que
  // l'utilisateur n'a pas navigué).
  const [chosen, setChosen] = useState<MonthKey | null>(null);
  const todayMonth = today === null ? null : monthOfDay(today);
  const startMonth = today === null ? null : (initialMonth?.(today) ?? todayMonth);
  const month = chosen ?? startMonth;
  const go = (delta: number): void => {
    if (month !== null) {
      setChosen(shiftMonth(month, delta));
    }
  };
  const swipe = useHorizontalSwipe((direction) => {
    go(direction === 'next' ? 1 : -1);
  });

  if (month === null) {
    return <p aria-busy="true">Chargement du calendrier…</p>;
  }
  const isCurrentMonth = todayMonth !== null && sameMonth(month, todayMonth);
  const monthTitle = formatMonth(month);

  return (
    <section className="month-grid" aria-label={label}>
      <div className="month-grid__header">
        <button
          type="button"
          className="month-grid__arrow"
          aria-label="Mois précédent"
          onClick={() => {
            go(-1);
          }}
        >
          <ChevronLeftIcon />
        </button>
        <h2 className="month-grid__title" aria-live="polite">
          {monthTitle}
        </h2>
        <button
          type="button"
          className="month-grid__arrow"
          aria-label="Mois suivant"
          onClick={() => {
            go(1);
          }}
        >
          <ChevronRightIcon />
        </button>
        <button
          type="button"
          className="icon-button month-grid__today"
          aria-label="Aujourd’hui"
          title="Aujourd’hui"
          disabled={isCurrentMonth}
          onClick={() => {
            // Le mois d'aujourd'hui explicitement : le mois de départ peut
            // être un autre (prochaine photo du propriétaire).
            setChosen(todayMonth);
          }}
        >
          <TodayIcon />
        </button>
      </div>
      {monthPicker ? (
        <div className="month-grid__picker">
          <label htmlFor={pickerId}>Aller au mois</label>
          <input
            id={pickerId}
            type="month"
            // Repli en texte (navigateurs sans sélecteur de mois) : même forme.
            placeholder="AAAA-MM"
            value={monthInputValue(month)}
            onChange={(event) => {
              const picked = parseMonthInput(event.target.value);
              if (picked !== null) {
                setChosen(picked);
              }
            }}
          />
        </div>
      ) : null}
      <div className="month-grid__weekdays" aria-hidden="true">
        {WEEKDAY_LABELS.map((weekday) => (
          <abbr key={weekday.long} title={weekday.long}>
            {weekday.short}
          </abbr>
        ))}
      </div>
      <ol className="month-grid__days swipe-area" aria-label={`Jours de ${monthTitle}`} {...swipe}>
        {buildMonthWeeks(month)
          .flat()
          .map((day, index) =>
            day === null ? (
              // Case hors du mois : vide, ignorée par les lecteurs d'écran.
              <li key={`blank-${String(index)}`} className="month-grid__blank" aria-hidden="true" />
            ) : (
              <DayButton
                key={day}
                day={day}
                isToday={day === today}
                cell={renderDay(day)}
                onDayTap={onDayTap}
              />
            ),
          )}
      </ol>
    </section>
  );
}

/** Propriétés d'une case. */
interface DayButtonProps {
  /** Jour de la case. */
  readonly day: DayKey;
  /** Jour de l'appareil (affichage seulement). */
  readonly isToday: boolean;
  /** Contenu fourni par la vue, ou `null` (case non cliquable). */
  readonly cell: DayCell | null;
  /** Tap sur la case, transmis tel quel à la vue. */
  readonly onDayTap: MonthGridProps['onDayTap'];
}

/**
 * Une case du mois : bouton si elle a un contenu, simple numéro sinon.
 *
 * @param props - Voir `DayButtonProps`.
 * @returns La case.
 */
function DayButton({ day, isToday, cell, onDayTap }: DayButtonProps): ReactNode {
  const className = isToday ? 'month-grid__day month-grid__day--today' : 'month-grid__day';
  if (cell === null) {
    return (
      <li className={className} aria-current={isToday ? 'date' : undefined}>
        <span className="month-grid__number" aria-hidden="true">
          {dayNumber(day)}
        </span>
        <span className="sr-only">{formatDay(day)}</span>
      </li>
    );
  }
  return (
    <li className={`${className} ${cell.className ?? 'month-grid__day--filled'}`}>
      <button
        type="button"
        className="month-grid__button"
        aria-label={cell.label}
        aria-current={isToday ? 'date' : undefined}
        onClick={(event) => {
          onDayTap(day, event.currentTarget);
        }}
      >
        <span className="month-grid__number" aria-hidden="true">
          {dayNumber(day)}
        </span>
        <span className="month-grid__content" aria-hidden="true">
          {cell.content}
        </span>
      </button>
    </li>
  );
}
