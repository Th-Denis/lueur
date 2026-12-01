/**
 * Squelettes de chargement des pages de l'app (ADR 0034).
 *
 * Affichés AUSSITÔT par Next.js (`loading.tsx`) pendant que le serveur lit
 * la session, les clés et les données : la barre de navigation reste en
 * place, et la page prend sa forme avant ses contenus. Sans eux, un toucher
 * sur un onglet ne donnait aucun retour pendant le chargement.
 *
 * - Deux formes : une liste (réglages, contacts, calendriers) et une grille
 *   du mois (calendrier reçu ou à remplir).
 * - Accessibilité : un seul message « Chargement… » lu par les lecteurs
 *   d'écran (`role="status"`) ; les blocs gris sont décoratifs.
 * - Mouvement : le léger scintillement est coupé si l'utilisateur a demandé
 *   de réduire les animations (globals.css).
 *
 * Aucune donnée : ce sont des formes vides, rendues sans lecture.
 */
import type { ReactNode } from 'react';

/** Forme du squelette. */
export type SkeletonVariant = 'list' | 'month';

/** Propriétés du squelette. */
export interface PageSkeletonProps {
  /** Forme de la page attendue. */
  readonly variant: SkeletonVariant;
}

/** Nombre de lignes d'une liste. */
const LIST_ROWS = 5;

/** Cases d'une grille du mois (7 colonnes, 5 semaines). */
const MONTH_CELLS = 35;

/**
 * Squelette d'une page en cours de chargement.
 *
 * @param props - Forme attendue.
 * @returns Le squelette.
 * @example
 * ```tsx
 * export default function Loading() {
 *   return <PageSkeleton variant="month" />;
 * }
 * ```
 */
export function PageSkeleton({ variant }: PageSkeletonProps): ReactNode {
  return (
    <main className="auth-page page-skeleton" aria-busy="true">
      <p role="status" className="sr-only">
        Chargement…
      </p>
      <div className="page-skeleton__title skeleton-block" aria-hidden="true" />
      {variant === 'month' ? (
        <div aria-hidden="true">
          <div className="page-skeleton__month-bar skeleton-block" />
          <div className="page-skeleton__grid">
            {Array.from({ length: MONTH_CELLS }, (_, cell) => (
              <span key={cell} className="page-skeleton__cell skeleton-block" />
            ))}
          </div>
        </div>
      ) : (
        <ul className="page-skeleton__list" aria-hidden="true">
          {Array.from({ length: LIST_ROWS }, (_, row) => (
            <li key={row} className="page-skeleton__row skeleton-block" />
          ))}
        </ul>
      )}
    </main>
  );
}
