/**
 * Chargement de la liste des calendriers : squelette affiché aussitôt pendant que le serveur lit
 * la session, les clés et les données (ADR 0034).
 *
 * Placé dans ce dossier, et non plus haut : un squelette envoie la page en
 * 200 avant sa garde. Les pages qui répondent 404 (calendrier introuvable ou
 * d'un autre compte, `[calendarId]`) n'en ont donc JAMAIS au-dessus d'elles,
 * pour garder des 404 réels et identiques (protection IDOR, ADR 0034, D4).
 */
import type { ReactNode } from 'react';

import { PageSkeleton } from '../../../../ui/page-skeleton';

/**
 * Squelette de la page.
 *
 * @returns Le squelette.
 */
export default function Loading(): ReactNode {
  return <PageSkeleton variant="list" />;
}
