/**
 * En-tête compact des pages connectées (ADR 0028, D2) : retour à gauche,
 * titre sur une ligne, actions en icônes à droite.
 *
 * Remplace les liens « Retour à… » placés en bas de page : le retour est
 * toujours au même endroit, en haut à gauche, comme dans une application.
 */
import Link from 'next/link';
import type { ReactNode } from 'react';

import { ChevronLeftIcon } from './icons';

/** Propriétés de l'en-tête. */
interface PageHeaderProps {
  /** Titre de la page (seul `h1` de la page). */
  readonly title: ReactNode;
  /** Page parente ; sans elle, pas de bouton retour (rubrique principale). */
  readonly back?: { readonly href: string; readonly label: string };
  /** Boutons-icônes affichés à droite du titre. */
  readonly actions?: ReactNode;
}

/**
 * En-tête de page : retour éventuel, titre, actions.
 *
 * @param props - Titre, page parente et actions.
 * @returns L'en-tête.
 */
export function PageHeader({ title, back, actions }: PageHeaderProps): ReactNode {
  return (
    <header className="page-header">
      {back === undefined ? null : (
        <Link
          href={back.href}
          className="icon-button page-header__back"
          aria-label={back.label}
          title={back.label}
        >
          <ChevronLeftIcon />
        </Link>
      )}
      <h1>{title}</h1>
      {actions === undefined ? null : <div className="page-header__actions">{actions}</div>}
    </header>
  );
}
