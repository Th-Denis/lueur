/**
 * Points d'une case du mois (ADR 0026, D1) : un point par calendrier ayant
 * une photo ce jour-là, à sa couleur ; plein si au moins une photo est
 * ouverte, cadenas sinon.
 *
 * Purement décoratif : le nom accessible de la case dit la même chose en
 * toutes lettres (`describeDay`). Au-delà de `MAX_DOTS` calendriers, un
 * « +n » évite de déborder d'une case de 44 px.
 */
import type { ReactNode } from 'react';

import type { DayGroup } from './received-days';

/** Nombre de points dessinés au plus dans une case. */
const MAX_DOTS = 3;

/** Propriétés du composant. */
export interface DayDotsProps {
  /** Groupes du jour, dans l'ordre des puces. */
  readonly groups: readonly DayGroup[];
  /** Indice de couleur de chaque calendrier. */
  readonly colors: ReadonlyMap<string, number>;
}

/**
 * Points d'une case.
 *
 * @param props - Voir `DayDotsProps`.
 * @returns Les points.
 * @example
 * ```tsx
 * <DayDots groups={days.get(day) ?? []} colors={colors} />
 * ```
 */
export function DayDots({ groups, colors }: DayDotsProps): ReactNode {
  const shown = groups.slice(0, MAX_DOTS);
  const hidden = groups.length - shown.length;
  return (
    <span className="day-dots">
      {shown.map((group) => (
        <span
          key={group.calendarId}
          className={`day-dot calendar-color-${String(colors.get(group.calendarId) ?? 0)} ${
            group.openCount > 0 ? 'day-dot--open' : 'day-dot--locked'
          }`}
        />
      ))}
      {hidden > 0 ? <span className="day-dots__more">+{hidden}</span> : null}
    </span>
  );
}
