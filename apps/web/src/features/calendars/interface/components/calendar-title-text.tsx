/**
 * Affichage d'un titre de calendrier ouvert dans le navigateur (étape 5c-1,
 * ADR 0016, D3).
 *
 * Pourquoi `<bdi>` : un client modifié pourrait sceller un titre contenant
 * des marques bidirectionnelles que `calendarTitleSchema` refuse. L'élément
 * isole le titre (`unicode-bidi: isolate`) : ses marques ne débordent jamais
 * sur le texte voisin (relecture de sécurité 5b, N10). React échappe le
 * texte : aucun balisage n'est interprété.
 */
import type { ReactNode } from 'react';

/** Propriétés du composant. */
export interface CalendarTitleTextProps {
  /** Titre ouvert, ou `null` si la copie a été refusée. */
  readonly title: string | null;
}

/**
 * Titre isolé, ou « Titre illisible » si la copie a été refusée.
 *
 * @param props - Propriétés.
 * @returns Le titre.
 * @example
 * ```tsx
 * <CalendarTitleText title={title} />
 * ```
 */
export function CalendarTitleText({ title }: CalendarTitleTextProps): ReactNode {
  if (title === null) {
    return <span className="calendar-title calendar-title--unreadable">Titre illisible</span>;
  }
  return <bdi className="calendar-title">{title}</bdi>;
}
