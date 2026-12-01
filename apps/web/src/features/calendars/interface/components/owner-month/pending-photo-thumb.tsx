'use client';

/**
 * Vignette d'une photo choisie, pas encore envoyée (liste « Avant l'envoi »
 * de l'éditeur du jour) : dessinée avec ses retouches, par le même code que
 * la photo envoyée (`renderEdited`).
 *
 * Le fichier est décodé sur l'appareil, puis libéré ; rien ne part au
 * serveur. Un fichier illisible laisse une vignette vide : l'erreur claire
 * vient de l'envoi (même contrôle que `preparePhoto`).
 *
 * Limite connue (ADR 0033, suivi N5) : chaque vignette décode le fichier
 * ENTIER, à chaque changement de retouches, et jusqu'à 5 vignettes le font
 * en parallèle ; sur un téléphone modeste, avec des photos lourdes, cela
 * coûte de la mémoire. Pistes : décoder une fois par fichier, ou
 * `createImageBitmap` avec redimensionnement.
 */
import type { PhotoEdits } from '@lueur/core';
import { useEffect, useRef, type ReactNode } from 'react';

import { decodeCheckedPhoto, drawEditedInto } from '../image-processing';

/** Plus grand côté de la vignette (affichée en 3,5 rem, nette en 2x). */
const THUMB_MAX_SIDE = 112;

/** Propriétés de la vignette. */
export interface PendingPhotoThumbProps {
  /** Fichier choisi. */
  readonly file: File;
  /** Retouches choisies. */
  readonly edits: PhotoEdits;
}

/**
 * Vignette d'une photo choisie.
 *
 * @param props - Fichier et retouches.
 * @returns Le canevas (décoratif : le nom du fichier est à côté).
 */
export function PendingPhotoThumb({ file, edits }: PendingPhotoThumbProps): ReactNode {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    let cancelled = false;
    void decodeCheckedPhoto(file)
      .then((image) => {
        try {
          const target = canvas.current;
          if (cancelled || target === null) {
            return;
          }
          // Échec de dessin : vignette vide (l'envoi donnera le motif).
          drawEditedInto(target, image, edits, THUMB_MAX_SIDE);
        } finally {
          image.release();
        }
      })
      .catch(() => {
        // Illisible : vignette vide ; l'envoi donnera le motif.
      });
    return () => {
      cancelled = true;
    };
  }, [file, edits]);
  return <canvas ref={canvas} className="pending-photos__thumb" aria-hidden="true" />;
}
