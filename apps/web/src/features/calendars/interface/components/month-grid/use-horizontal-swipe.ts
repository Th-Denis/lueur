'use client';

/**
 * Balayage horizontal au doigt (ADR 0026, D1 et D2), par les « pointer
 * events » du navigateur, sans bibliothèque.
 *
 * Pourquoi seulement le toucher et le stylet : à la souris, les boutons
 * « Précédent » et « Suivant » suffisent, et un glisser de souris sert à
 * sélectionner du texte. La zone concernée doit porter `touch-action: pan-y`
 * (classe `.swipe-area` de globals.css) : le navigateur garde le défilement
 * vertical et nous laisse les gestes horizontaux. Quand il prend la main pour
 * défiler, il envoie `pointercancel` : le geste est alors oublié.
 *
 * Suivi du doigt (ADR 0042) : avec `onDrag`, l'appelant reçoit le
 * déplacement horizontal pendant le geste, pour faire suivre le contenu ; puis
 * `null` quand le geste s'arrête SANS balayage reconnu (contenu à remettre en
 * place). Quand un balayage est reconnu, `onDrag(null)` n'est pas appelé :
 * l'étape qui part s'en va depuis là où le doigt l'a laissée.
 */
import { useRef, type PointerEvent } from 'react';

import { classifySwipe, type SwipeDirection } from './swipe';

/** Gestionnaires à poser sur la zone de balayage. */
export interface SwipeHandlers {
  /** Début du geste : point de départ retenu (doigt ou stylet principal). */
  readonly onPointerDown: (event: PointerEvent<HTMLElement>) => void;
  /** Pendant le geste : déplacement transmis à `onDrag`, s'il est fourni. */
  readonly onPointerMove: (event: PointerEvent<HTMLElement>) => void;
  /** Fin du geste : classé par `classifySwipe`, puis oublié. */
  readonly onPointerUp: (event: PointerEvent<HTMLElement>) => void;
  /** Geste repris par le navigateur (défilement) : oublié. */
  readonly onPointerCancel: () => void;
}

/**
 * Reconnaît un balayage horizontal sur une zone.
 *
 * @param onSwipe - Appelé avec le sens reconnu.
 * @param onDrag - Facultatif : déplacement horizontal du doigt (pixels) pendant
 *   le geste, puis `null` si le geste s'arrête sans balayage reconnu.
 * @returns Les gestionnaires à poser sur la zone.
 * @example
 * ```tsx
 * const swipe = useHorizontalSwipe((direction) => go(direction));
 * <div className="swipe-area" {...swipe}>…</div>
 * ```
 */
export function useHorizontalSwipe(
  onSwipe: (direction: SwipeDirection) => void,
  onDrag?: (dx: number | null) => void,
): SwipeHandlers {
  const start = useRef<{ readonly id: number; readonly x: number; readonly y: number } | null>(
    null,
  );
  return {
    onPointerDown(event) {
      if (event.pointerType === 'mouse' || !event.isPrimary) {
        return;
      }
      start.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
    },
    onPointerMove(event) {
      const origin = start.current;
      if (onDrag === undefined || origin?.id !== event.pointerId) {
        return;
      }
      onDrag(event.clientX - origin.x);
    },
    onPointerUp(event) {
      const origin = start.current;
      start.current = null;
      if (origin?.id !== event.pointerId) {
        return;
      }
      const direction = classifySwipe({
        dx: event.clientX - origin.x,
        dy: event.clientY - origin.y,
      });
      if (direction !== null) {
        onSwipe(direction);
      } else {
        onDrag?.(null);
      }
    },
    onPointerCancel() {
      // Geste repris par le navigateur : le contenu revient en place.
      if (start.current !== null) {
        onDrag?.(null);
      }
      start.current = null;
    },
  };
}
