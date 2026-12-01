/**
 * Affichage d'une date d'ouverture flottante (`reveal_local`), partagé par
 * la vue du propriétaire (grille et édition d'un jour, ADR 0026) et la vue
 * destinataire (étape 7a, `slot-door.tsx`, `received-month/`).
 *
 * Pourquoi un module à part : l'édition d'un jour et la section des photos
 * s'importeraient sinon l'une l'autre.
 */

/** Format d'affichage d'une date d'ouverture (jamais converti de fuseau). */
const REVEAL_FORMAT = new Intl.DateTimeFormat('fr-FR', {
  dateStyle: 'long',
  timeStyle: 'short',
  // Date « flottante » : lue comme de l'UTC pour ne subir AUCUN décalage.
  timeZone: 'UTC',
});

/**
 * Affiche une date d'ouverture flottante telle qu'elle a été choisie, sans
 * jamais la convertir dans le fuseau de l'appareil. Partagée avec la vue
 * destinataire depuis l'étape 7a (aujourd'hui `slot-door.tsx` et
 * `received-month/`, ADR 0026).
 *
 * @param revealLocal - Forme AAAA-MM-JJTHH:MM:SS.
 * @returns La date en français, par exemple « 1 décembre 2026 à 08:00 », ou
 *   le texte reçu tel quel s'il n'est pas une date lisible.
 * @example
 * ```ts
 * formatRevealLocal('2026-12-01T08:00:00'); // « 1 décembre 2026 à 08:00 »
 * ```
 */
export function formatRevealLocal(revealLocal: string): string {
  const date = new Date(`${revealLocal}Z`);
  return Number.isNaN(date.getTime()) ? revealLocal : REVEAL_FORMAT.format(date);
}
