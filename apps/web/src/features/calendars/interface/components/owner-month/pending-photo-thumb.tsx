'use client';

/**
 * Vignette d'une photo choisie, pas encore envoyée (liste « Avant l'envoi »
 * de l'éditeur du jour) : dessinée avec ses retouches, par le même code que
 * la photo envoyée (`renderEdited`).
 *
 * Le fichier est décodé sur l'appareil ; rien ne part au serveur. Un fichier
 * illisible laisse une vignette vide : l'erreur claire vient de l'envoi
 * (mêmes contrôles que `preparePhoto`).
 *
 * Mémoire (ADR 0033, suivi N5) : chaque fichier n'est décodé qu'UNE fois,
 * un seul à la fois, puis réduit à `SOURCE_MAX_SIDE` ; l'image entière est
 * libérée aussitôt. Une retouche redessine la vignette depuis cette copie
 * réduite, sans redécoder (`thumb-source-cache.ts`).
 */
import type { PhotoEdits } from '@lueur/core';
import { useEffect, useRef, type ReactNode } from 'react';

import { decodeReducedPhoto, drawEditedInto } from '../image-processing';

import { createThumbSourceCache } from './thumb-source-cache';

/** Plus grand côté de la vignette (affichée en 3,5 rem, nette en 2x). */
const THUMB_MAX_SIDE = 112;

/**
 * Plus grand côté de la copie réduite gardée par fichier.
 *
 * Pourquoi 768 : une copie de 768 × 576 pèse environ 1,7 Mo en mémoire, au
 * lieu de 48 Mo pour une photo de 12 Mpx. Même au recadrage le plus serré
 * (5 % du côté, `MIN_CROP_FRACTION`), il reste près de 40 px pour une
 * vignette affichée sur 56 px : un peu douce dans ce seul cas extrême, ce
 * qui est acceptable pour un aperçu (la photo envoyée part, elle, de
 * l'original).
 */
const SOURCE_MAX_SIDE = 768;

/**
 * Copies réduites, une par fichier, partagées par toutes les vignettes.
 * Pourquoi au niveau du module : une vignette démontée puis remontée (liste
 * réordonnée, éditeur fermé) retrouve sa copie sans redécoder.
 */
const sources = createThumbSourceCache((file) => decodeReducedPhoto(file, SOURCE_MAX_SIDE));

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
    void sources
      .get(file)
      .then((image) => {
        const target = canvas.current;
        if (cancelled || target === null) {
          return;
        }
        // Échec de dessin : vignette vide (l'envoi donnera le motif).
        drawEditedInto(target, image, edits, THUMB_MAX_SIDE);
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
