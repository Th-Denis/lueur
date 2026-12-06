'use client';

/**
 * Navigation principale des pages connectées (ADR 0028, D1).
 *
 * Un seul balisage, deux dispositions choisies par la CSS selon la largeur :
 * - moins de 768 px : barre d'onglets fixe en bas, quatre onglets icône et
 *   nom (Reçus, Mes calendriers, Contacts, Réglages) ;
 * - 768 px et plus : barre fixe en haut, logo à gauche, trois rubriques au
 *   centre, engrenage des réglages à droite (nom visible au survol).
 *
 * Composant client uniquement pour lire l'adresse courante
 * (`usePathname`) et marquer l'onglet actif (`aria-current="page"`). Il ne
 * lit aucune donnée du compte : les pastilles d'onglet (ADR 0038, D3) lui
 * sont passées toutes faites par la mise en page (`badges`), ce qui garde
 * ce composant d'interface indépendant des fonctionnalités.
 */
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';

import { CalendarIcon, GiftIcon, SettingsIcon, UsersIcon } from './icons';
import { isActiveSection } from './nav-sections';
import { LogoMark } from './logo';

/** Une entrée de la navigation. */
interface NavEntry {
  /** Adresse de la rubrique. */
  readonly href: string;
  /** Nom complet (nom accessible, et affiché sur grand écran). */
  readonly label: string;
  /** Nom court affiché sous l'icône sur téléphone, s'il diffère. */
  readonly shortLabel?: string;
  /** Préfixes d'adresse qui rendent l'entrée active. */
  readonly prefixes: readonly string[];
  /** Icône de l'entrée. */
  readonly icon: ReactNode;
  /** Réglages : icône seule à droite sur grand écran. */
  readonly isSettings?: boolean;
}

/** Les quatre rubriques, dans l'ordre des onglets. */
const ENTRIES: readonly NavEntry[] = [
  { href: '/recus', label: 'Reçus', prefixes: ['/recus'], icon: <GiftIcon /> },
  {
    href: '/calendriers',
    label: 'Mes calendriers',
    shortLabel: 'Calendriers',
    prefixes: ['/calendriers'],
    icon: <CalendarIcon />,
  },
  { href: '/contacts', label: 'Contacts', prefixes: ['/contacts'], icon: <UsersIcon /> },
  {
    // « /espace » reste la page du compte : arrivée des parcours
    // d'authentification (ADR 0028, D1).
    href: '/espace',
    label: 'Réglages',
    prefixes: ['/espace', '/reglages'],
    icon: <SettingsIcon />,
    isSettings: true,
  },
];

/** Propriétés de la navigation. */
export interface AppNavProps {
  /**
   * Pastilles à poser sur des onglets, par adresse de rubrique (ex.
   * `/recus`). Chaque pastille fournit aussi son texte accessible, ajouté au
   * nom de l'onglet.
   */
  readonly badges?: Readonly<Record<string, ReactNode>>;
}

/**
 * Barre de navigation principale (bas sur téléphone, haut sur grand écran).
 *
 * @param props - Pastilles éventuelles des onglets.
 * @returns La navigation, avec l'onglet actif marqué.
 */
export function AppNav({ badges = {} }: AppNavProps): ReactNode {
  const pathname = usePathname();
  return (
    <nav className="app-nav" aria-label="Navigation principale">
      <Link href="/recus" className="app-nav__brand">
        <LogoMark size={30} />
        <span>Lueur</span>
      </Link>
      <ul className="app-nav__tabs">
        {ENTRIES.map((entry) => {
          const active = isActiveSection(pathname, entry.prefixes);
          return (
            <li
              key={entry.href}
              className={entry.isSettings === true ? 'app-nav__item--settings' : undefined}
            >
              <Link
                href={entry.href}
                className="app-nav__tab"
                aria-current={active ? 'page' : undefined}
                aria-label={entry.shortLabel === undefined ? undefined : entry.label}
                title={entry.label}
              >
                {entry.icon}
                {entry.shortLabel === undefined ? (
                  <span className="app-nav__label">{entry.label}</span>
                ) : (
                  <>
                    {/* Nom court à l'écran sur téléphone ; le nom accessible
                        reste le nom complet (aria-label). */}
                    <span className="app-nav__label app-nav__label--short" aria-hidden="true">
                      {entry.shortLabel}
                    </span>
                    <span className="app-nav__label app-nav__label--long">{entry.label}</span>
                  </>
                )}
                {/* Après le libellé : le texte accessible de la pastille complète
                    le nom (« Reçus (photos à voir) ») ; son placement visuel
                    est absolu (CSS), au coin de l'icône. */}
                {badges[entry.href]}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
