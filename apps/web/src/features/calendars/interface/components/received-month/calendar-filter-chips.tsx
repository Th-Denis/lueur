/**
 * Puces de filtre de la vue unifiée (ADR 0026, D1) : « Tous », puis une puce
 * par calendrier reçu, avec sa couleur, et une pastille quand il a au moins
 * une photo à voir (ADR 0038, D2), dite aussi en toutes lettres aux lecteurs
 * d'écran.
 *
 * Boutons à bascule (`aria-pressed`) dans un groupe nommé ; sur téléphone,
 * la rangée défile horizontalement plutôt que de passer à la ligne.
 */
import type { ReactNode } from 'react';

/** Une puce de calendrier. */
export interface FilterChip {
  /** Identifiant du calendrier. */
  readonly id: string;
  /** Nom affiché (titre isolé et pseudo). */
  readonly label: ReactNode;
  /** Indice de couleur du calendrier. */
  readonly color: number;
  /** Au moins une photo ouverte et pas encore vue dans ce calendrier. */
  readonly hasUnseen: boolean;
}

/** Propriétés du composant. */
export interface CalendarFilterChipsProps {
  /** Puces, dans l'ordre d'affichage. */
  readonly chips: readonly FilterChip[];
  /** Calendrier choisi, ou `null` (« Tous »). */
  readonly selected: string | null;
  /** Choix d'un filtre. */
  readonly onSelect: (calendarId: string | null) => void;
}

/**
 * Rangée de puces de filtre.
 *
 * @param props - Voir `CalendarFilterChipsProps`.
 * @returns Le groupe de puces.
 * @example
 * ```tsx
 * <CalendarFilterChips chips={chips} selected={filter} onSelect={setFilter} />
 * ```
 */
export function CalendarFilterChips({
  chips,
  selected,
  onSelect,
}: CalendarFilterChipsProps): ReactNode {
  return (
    <div className="filter-chips" role="group" aria-label="Filtrer par calendrier">
      <button
        type="button"
        className="filter-chip"
        aria-pressed={selected === null}
        onClick={() => {
          onSelect(null);
        }}
      >
        Tous
      </button>
      {chips.map((chip) => (
        <button
          key={chip.id}
          type="button"
          className="filter-chip"
          aria-pressed={selected === chip.id}
          onClick={() => {
            onSelect(chip.id);
          }}
        >
          <span
            className={`day-dot day-dot--open calendar-color-${String(chip.color)}`}
            aria-hidden="true"
          />
          <span>{chip.label}</span>
          {chip.hasUnseen ? (
            <>
              <span className="new-badge" aria-hidden="true" />
              <span className="sr-only"> (photos à voir)</span>
            </>
          ) : null}
        </button>
      ))}
    </div>
  );
}
