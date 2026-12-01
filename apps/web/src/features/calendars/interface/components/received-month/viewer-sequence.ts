/**
 * Séquence de la visionneuse d'un jour (ADR 0026, D2), logique pure.
 *
 * Pour chaque calendrier du jour (dans l'ordre des puces) : une carte
 * intercalaire, puis ses photos une à une. « Passer » saute à l'intercalaire
 * du calendrier suivant ; « Précédent » et « Suivant » parcourent la
 * séquence pas à pas, sans boucler.
 */
import type { CalendarSlot } from '../../../application/received-ports';
import type { DayGroup } from './received-days';

/** Étape de la visionneuse. */
export type ViewerStep =
  | {
      /** Carte intercalaire d'un calendrier. */
      readonly kind: 'divider';
      /** Calendrier présenté par l'intercalaire. */
      readonly calendarId: string;
      /** Nombre de photos de ce calendrier ce jour-là. */
      readonly photoCount: number;
    }
  | {
      /** Une photo (ouverte ou encore fermée). */
      readonly kind: 'photo';
      /** Calendrier de la photo. */
      readonly calendarId: string;
      /** Case (date et état décidés par la base). */
      readonly slot: CalendarSlot;
      /** Rang de la photo dans son calendrier, à partir de 1. */
      readonly position: number;
      /** Nombre de photos de ce calendrier ce jour-là. */
      readonly photoCount: number;
    };

/**
 * Construit la séquence d'un jour.
 *
 * @param groups - Groupes du jour, dans l'ordre des puces.
 * @returns Les étapes : intercalaire puis photos, calendrier après calendrier.
 * @example
 * ```ts
 * buildViewerSequence(days.get(day) ?? []);
 * ```
 */
export function buildViewerSequence(groups: readonly DayGroup[]): readonly ViewerStep[] {
  const steps: ViewerStep[] = [];
  for (const group of groups) {
    if (group.slots.length === 0) {
      continue;
    }
    const photoCount = group.slots.length;
    steps.push({ kind: 'divider', calendarId: group.calendarId, photoCount });
    group.slots.forEach((slot, index) => {
      steps.push({
        kind: 'photo',
        calendarId: group.calendarId,
        slot,
        position: index + 1,
        photoCount,
      });
    });
  }
  return steps;
}

/**
 * Étape suivante, sans dépasser la fin.
 *
 * @param steps - Séquence.
 * @param index - Étape actuelle.
 * @returns L'indice suivant, ou `index` à la dernière étape.
 */
export function nextStep(steps: readonly ViewerStep[], index: number): number {
  return Math.min(index + 1, Math.max(steps.length - 1, 0));
}

/**
 * Étape précédente, sans passer avant le début.
 *
 * @param index - Étape actuelle.
 * @returns L'indice précédent, ou 0.
 */
export function previousStep(index: number): number {
  return Math.max(index - 1, 0);
}

/**
 * Intercalaire du calendrier suivant (« Passer »).
 *
 * @param steps - Séquence.
 * @param index - Étape actuelle.
 * @returns L'indice de l'intercalaire suivant, ou `null` s'il n'y a plus de
 *   calendrier après celui-ci (la visionneuse se ferme alors).
 */
export function skipCalendar(steps: readonly ViewerStep[], index: number): number | null {
  for (let next = index + 1; next < steps.length; next += 1) {
    if (steps[next]?.kind === 'divider') {
      return next;
    }
  }
  return null;
}
