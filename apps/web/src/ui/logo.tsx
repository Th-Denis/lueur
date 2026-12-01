/**
 * Logo de Lueur (ADR 0028, D6) : une porte de calendrier entrouverte, d'où
 * filtre une lueur, sur fond rouge sapin.
 *
 * Le même dessin sert au favicon (`app/icon.svg`), aux icônes d'application
 * (`public/icons/`, `app/apple-icon.png`), à la barre de navigation et à la
 * page d'accueil. Ce composant en est la référence, en coordonnées 96 × 96 ;
 * les fichiers statiques n'en sont que des copies (SVG recopié tel quel, PNG
 * tirés du même dessin), car Next.js et le manifeste les servent comme
 * fichiers. Toute retouche du logo doit donc être reportée dans
 * `app/icon.svg`, puis les PNG régénérés par `scripts/generate-app-icons.mjs`.
 */
import type { ReactNode } from 'react';

/** Couleurs du logo : celles de la palette (packages/design-tokens). */
const FIR = '#9E2A2B';
const FIR_DARK = '#7E2021';
const CREAM = '#F6EFE3';
const KRAFT = '#C9A27E';

/**
 * Dessin du logo sans le fond : la baie éclairée, le battant entrouvert, sa
 * poignée et trois rayons.
 *
 * @returns Les éléments SVG du dessin, en coordonnées 96 × 96.
 */
function LogoDrawing(): ReactNode {
  return (
    <>
      {/* Baie de la porte, éclairée de l'intérieur : la « lueur ». */}
      <rect x="28" y="20" width="40" height="56" rx="4" fill={CREAM} />
      {/* Battant ouvert vers soi : plus haut côté poignée, effet de perspective. */}
      <path
        d="M28 20 L50 26 L50 82 L28 76 Z"
        fill={FIR_DARK}
        stroke={KRAFT}
        strokeWidth="2"
        strokeLinejoin="round"
      />
      <circle cx="45" cy="52" r="2.2" fill={KRAFT} />
      {/* Rayons qui s'échappent par l'ouverture. */}
      <path
        d="M73 33 L83 28 M74 48 L86 48 M73 63 L83 68"
        stroke={CREAM}
        strokeWidth="3.5"
        strokeLinecap="round"
      />
    </>
  );
}

/** Propriétés du logo. */
interface LogoMarkProps {
  /** Côté du logo en pixels CSS. */
  readonly size?: number;
}

/**
 * Logo carré à coins arrondis (fond rouge sapin), décoratif : le nom
 * « Lueur » est toujours écrit à côté, en texte.
 *
 * @param props - Taille du logo.
 * @returns Le SVG du logo.
 */
export function LogoMark({ size = 32 }: LogoMarkProps): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 96 96" aria-hidden="true" focusable="false">
      <rect width="96" height="96" rx="22" fill={FIR} />
      <LogoDrawing />
    </svg>
  );
}
