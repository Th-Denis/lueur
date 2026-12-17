/**
 * Icônes de l'interface (ADR 0028, D2), dessinées à la main en SVG.
 *
 * Pourquoi pas une bibliothèque d'icônes : une vingtaine de pictogrammes
 * suffisent, et chaque dépendance ajoutée doit être justifiée (règle 9).
 * Toutes partagent la même grille 24 × 24, un trait de 2 px arrondi et la
 * couleur du texte (`currentColor`). Elles sont décoratives (`aria-hidden`) :
 * le bouton ou le lien qui les porte donne toujours un nom accessible.
 */
import type { ReactNode } from 'react';

/** Propriétés communes des icônes. */
interface IconProps {
  /** Côté de l'icône ; 1.25em par défaut, pour suivre la taille du texte. */
  readonly size?: number | string;
}

/**
 * Cadre commun : grille 24 × 24, trait arrondi, couleur héritée.
 *
 * @param props - Taille et tracés de l'icône.
 * @returns Le SVG décoratif.
 */
function IconFrame({ size = '1.25em', children }: IconProps & { children: ReactNode }): ReactNode {
  return (
    <svg
      className="icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

/** Cadeau : onglet des calendriers reçus. */
export function GiftIcon(props: IconProps): ReactNode {
  return (
    <IconFrame {...props}>
      <rect x="3" y="8" width="18" height="4" rx="1" />
      <path d="M5 12v8h14v-8M12 8v12M12 8c-1.5-3-5-3.5-5-1.2C7 8 9 8 12 8zM12 8c1.5-3 5-3.5 5-1.2C17 8 15 8 12 8z" />
    </IconFrame>
  );
}

/** Calendrier : onglet de ses calendriers. */
export function CalendarIcon(props: IconProps): ReactNode {
  return (
    <IconFrame {...props}>
      <rect x="4" y="5" width="16" height="16" rx="2" />
      <path d="M16 3v4M8 3v4M4 11h16" />
    </IconFrame>
  );
}

/** Calendrier marqué d'un point : revenir à aujourd'hui. */
export function TodayIcon(props: IconProps): ReactNode {
  return (
    <IconFrame {...props}>
      <rect x="4" y="5" width="16" height="16" rx="2" />
      <path d="M16 3v4M8 3v4M4 11h16" />
      <circle cx="12" cy="16" r="1.5" fill="currentColor" />
    </IconFrame>
  );
}

/** Deux personnes : onglet des contacts. */
export function UsersIcon(props: IconProps): ReactNode {
  return (
    <IconFrame {...props}>
      <circle cx="9" cy="8" r="3.5" />
      <path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6M16 4.5a3.5 3.5 0 0 1 0 7M18 14.5c1.8.8 3 2.9 3 5.5" />
    </IconFrame>
  );
}

/** Engrenage : réglages. */
export function SettingsIcon(props: IconProps): ReactNode {
  return (
    <IconFrame {...props}>
      <circle cx="12" cy="12" r="3" />
      <path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M5.3 18.7l2.1-2.1M16.6 7.4l2.1-2.1" />
      <circle cx="12" cy="12" r="6.5" />
    </IconFrame>
  );
}

/** Chevron gauche : retour, mois ou photo précédents. */
export function ChevronLeftIcon(props: IconProps): ReactNode {
  return (
    <IconFrame {...props}>
      <path d="M15 5l-7 7 7 7" />
    </IconFrame>
  );
}

/** Chevron droit : mois ou photo suivants, entrée de liste. */
export function ChevronRightIcon(props: IconProps): ReactNode {
  return (
    <IconFrame {...props}>
      <path d="M9 5l7 7-7 7" />
    </IconFrame>
  );
}

/** Croix : fermer. */
export function CloseIcon(props: IconProps): ReactNode {
  return (
    <IconFrame {...props}>
      <path d="M6 6l12 12M18 6L6 18" />
    </IconFrame>
  );
}

/** Plus : créer, inviter, ajouter. */
export function PlusIcon(props: IconProps): ReactNode {
  return (
    <IconFrame {...props}>
      <path d="M12 5v14M5 12h14" />
    </IconFrame>
  );
}

/** Crayon : renommer. */
export function PencilIcon(props: IconProps): ReactNode {
  return (
    <IconFrame {...props}>
      <path d="M4 20h4L19 9l-4-4L4 16v4zM13.5 6.5l4 4" />
    </IconFrame>
  );
}

/** Corbeille : supprimer, retirer. */
export function TrashIcon(props: IconProps): ReactNode {
  return (
    <IconFrame {...props}>
      <path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" />
    </IconFrame>
  );
}

/** Cadenas : case fermée, photo figée. */
export function LockIcon(props: IconProps): ReactNode {
  return (
    <IconFrame {...props}>
      <rect x="5" y="11" width="14" height="10" rx="2" />
      <path d="M8 11V8a4 4 0 0 1 8 0v3" />
    </IconFrame>
  );
}

/** Œil : photo déjà vue par un destinataire, donc figée (ADR 0048). */
export function EyeIcon(props: IconProps): ReactNode {
  return (
    <IconFrame {...props}>
      <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z" />
      <circle cx="12" cy="12" r="3" />
    </IconFrame>
  );
}

/** Bouclier coché : contact aux clés vérifiées. */
export function ShieldCheckIcon(props: IconProps): ReactNode {
  return (
    <IconFrame {...props}>
      <path d="M12 3l7 3v5c0 4.5-3 8.5-7 10-4-1.5-7-5.5-7-10V6l7-3z" />
      <path d="M9 12l2 2 4-4" />
    </IconFrame>
  );
}

/** Personne et plus : ajouter un destinataire, inviter. */
export function UserPlusIcon(props: IconProps): ReactNode {
  return (
    <IconFrame {...props}>
      <circle cx="9" cy="8" r="3.5" />
      <path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6M19 8v6M16 11h6" />
    </IconFrame>
  );
}

/** Cloche : notifications. */
export function BellIcon(props: IconProps): ReactNode {
  return (
    <IconFrame {...props}>
      <path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4l2-2zM10 21h4" />
    </IconFrame>
  );
}

/** Clé : sécurité du compte. */
export function KeyIcon(props: IconProps): ReactNode {
  return (
    <IconFrame {...props}>
      <circle cx="8" cy="15" r="4" />
      <path d="M11 12l9-9M17 6l3 3M15 8l2 2" />
    </IconFrame>
  );
}

/** Téléphone : appareils connectés. */
export function DeviceIcon(props: IconProps): ReactNode {
  return (
    <IconFrame {...props}>
      <rect x="7" y="3" width="10" height="18" rx="2" />
      <path d="M11 18h2" />
    </IconFrame>
  );
}

/** Trois points verticaux : menu d'actions secondaires. */
export function MoreIcon(props: IconProps): ReactNode {
  return (
    <IconFrame {...props}>
      <circle cx="12" cy="5" r="1" fill="currentColor" />
      <circle cx="12" cy="12" r="1" fill="currentColor" />
      <circle cx="12" cy="19" r="1" fill="currentColor" />
    </IconFrame>
  );
}

/** Loupe « plus » : agrandir la photo. */
export function ZoomInIcon(props: IconProps): ReactNode {
  return (
    <IconFrame {...props}>
      <circle cx="11" cy="11" r="7" />
      <path d="M20 20l-4-4M11 8v6M8 11h6" />
    </IconFrame>
  );
}

/** Loupe « moins » : réduire la photo. */
export function ZoomOutIcon(props: IconProps): ReactNode {
  return (
    <IconFrame {...props}>
      <circle cx="11" cy="11" r="7" />
      <path d="M20 20l-4-4M8 11h6" />
    </IconFrame>
  );
}

/** Coins vers l'extérieur : voir en plein écran. */
export function ExpandIcon(props: IconProps): ReactNode {
  return (
    <IconFrame {...props}>
      <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
    </IconFrame>
  );
}

/** Caméra vidéo : signale une vidéo courte (ADR 0037). */
export function VideoIcon(props: IconProps): ReactNode {
  return (
    <IconFrame {...props}>
      <rect x="3" y="6" width="13" height="12" rx="2" />
      <path d="M16 10.5 21 7v10l-5-3.5" />
    </IconFrame>
  );
}
