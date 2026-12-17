/**
 * Affichage d'un QR code en SVG, à partir d'une matrice de modules
 * (`deviceTransferQrMatrix` de `@lueur/core`).
 *
 * Pourquoi du SVG dessiné ici : un seul chemin, net à toutes les tailles,
 * sans image téléchargée ni bibliothèque de rendu. La marge blanche de
 * 4 modules (zone de silence exigée par la norme) et le fond blanc restent
 * fixes, même en thème sombre : les lecteurs attendent du noir sur blanc.
 *
 * Le texte encodé est repris dans `data-qr-text` : il ne contient que des
 * données publiques (ADR 0047 : identifiant du transfert et clé publique
 * éphémère), et les tests de bout en bout s'en servent pour fabriquer la
 * vidéo de la fausse caméra.
 */
import type { ReactNode } from 'react';

/** Zone de silence autour du QR, en modules. */
const QUIET_ZONE = 4;

/** Propriétés du QR code. */
export interface QrCodeImageProps {
  /** Matrice carrée (`true` = module noir), sans marge. */
  readonly matrix: readonly (readonly boolean[])[];
  /** Texte encodé (public), repris dans `data-qr-text`. */
  readonly text: string;
  /** Description pour les lecteurs d'écran. */
  readonly label: string;
}

/**
 * Dessine le QR code.
 *
 * @param props - Voir `QrCodeImageProps`.
 * @returns Le SVG.
 * @example
 * ```tsx
 * <QrCodeImage matrix={deviceTransferQrMatrix(text)} text={text} label="QR code à scanner" />
 * ```
 */
export function QrCodeImage({ matrix, text, label }: QrCodeImageProps): ReactNode {
  const size = matrix.length + QUIET_ZONE * 2;
  // Un carré d'un module par module noir, regroupés en un seul chemin.
  let path = '';
  matrix.forEach((row, y) => {
    row.forEach((dark, x) => {
      if (dark) {
        path += `M${String(x + QUIET_ZONE)} ${String(y + QUIET_ZONE)}h1v1h-1z`;
      }
    });
  });
  return (
    <svg
      className="qr-code"
      viewBox={`0 0 ${String(size)} ${String(size)}`}
      role="img"
      aria-label={label}
      data-qr-text={text}
      shapeRendering="crispEdges"
    >
      <rect width={size} height={size} fill="#ffffff" />
      <path d={path} fill="#000000" />
    </svg>
  );
}
