/**
 * Points d'une case du mois (ADR 0026, D1) : un point par calendrier ayant
 * une photo ce jour-là, à sa couleur ; plein si au moins une photo est
 * ouverte, cadenas sinon. Depuis l'ADR 0038 (D2), une pastille « à voir »
 * marque le coin de la case dès qu'une photo ouverte n'a pas encore été vue,
 * et le point du calendrier concerné est cerclé.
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
  const hasUnseen = groups.some((group) => group.unseenCount > 0);
  return (
    <span className="day-dots">
      {shown.map((group) => (
        <span
          key={group.calendarId}
          className={`day-dot calendar-color-${String(colors.get(group.calendarId) ?? 0)} ${
            group.openCount > 0 ? 'day-dot--open' : 'day-dot--locked'
          }${group.unseenCount > 0 ? ' day-dot--unseen' : ''}`}
        />
      ))}
      {hidden > 0 ? <span className="day-dots__more">+{hidden}</span> : null}
      {/* Pastille de la case : au moins une photo à voir, tous calendriers
          visibles confondus (y compris au-delà des points dessinés). */}
      {hasUnseen ? <span className="new-badge day-badge" /> : null}
    </span>
  );
}
