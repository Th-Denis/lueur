/**
 * Nom d'un calendrier reçu dans la vue unifiée (ADR 0026, D1) :
 * « {titre} · {pseudo} ».
 *
 * Le titre est celui ouvert dans le navigateur, toujours isolé dans un
 * `<bdi>` (`CalendarTitleText`) ; tant qu'il n'est pas ouvert, « Calendrier
 * reçu » ; si la clé de l'expéditeur a changé, aucun titre n'est ouvert et le
 * nom le signale (« clé à revérifier »).
 */
import type { ReactNode } from 'react';

import { CalendarTitleText } from '../calendar-title-text';
import type { RecipientTitle } from '../received-trust';
import { FORMER_CONTACT } from './received-days';

/** Propriétés du composant. */
export interface CalendarLabelProps {
  /** Titre ouvert, `undefined` tant que les titres ne sont pas prêts. */
  readonly title: RecipientTitle | undefined;
  /** Pseudo du propriétaire, ou `null` s'il n'est plus un contact. */
  readonly pseudo: string | null;
}

/**
 * Nom d'un calendrier reçu.
 *
 * @param props - Voir `CalendarLabelProps`.
 * @returns Le titre (isolé) et le pseudo.
 * @example
 * ```tsx
 * <CalendarLabel title={titles.get(id)} pseudo={owner?.pseudo ?? null} />
 * ```
 */
export function CalendarLabel({ title, pseudo }: CalendarLabelProps): ReactNode {
  return (
    <>
      {title === undefined ? (
        'Calendrier reçu'
      ) : title.blocked ? (
        'Calendrier reçu (clé à revérifier)'
      ) : (
        <CalendarTitleText title={title.text} />
      )}
      {' · '}
      {pseudo ?? FORMER_CONTACT}
    </>
  );
}
