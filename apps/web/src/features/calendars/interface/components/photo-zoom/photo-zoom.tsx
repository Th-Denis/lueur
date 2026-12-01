'use client';

/**
 * Photo en plein écran avec zoom (visionneuse du jour, demande de Thibaut du
 * 2026-12-01) : la photo seule, sans cadre Polaroid, sur fond sombre.
 *
 * Gestes, par les « pointer events » du navigateur, sans bibliothèque :
 * - pincer à deux doigts pour zoomer (jusqu'à `MAX_SCALE`) ;
 * - double-toucher (ou double-clic) pour agrandir au point touché, ou revenir
 *   à la photo entière ;
 * - un doigt (ou la souris enfoncée) pour déplacer la photo agrandie ;
 * - molette sur ordinateur ; boutons « Agrandir » / « Réduire », touches
 *   « + », « - » et « 0 » au clavier ;
 * - balayage horizontal, photo entière seulement : photo précédente ou
 *   suivante (comme dans la visionneuse) ; agrandie, le doigt déplace.
 *
 * Pourquoi la transformation est posée directement sur l'élément (CSSOM) au
 * lieu d'un attribut `style` rendu par React : la CSP de production interdit
 * les styles en ligne dans le HTML, et une mise à jour par mouvement de doigt
 * n'a pas à passer par un rendu React.
 *
 * Aucune donnée ne sort : l'image est l'URL `blob:` déjà déchiffrée par la
 * visionneuse, qui la révoque elle-même.
 */
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

import { CloseIcon, ZoomInIcon, ZoomOutIcon } from '../../../../../ui/icons';
import { classifySwipe, type SwipeDirection } from '../month-grid/swipe';
import {
  clampPan,
  containedSize,
  IDENTITY,
  MAX_SCALE,
  MIN_SCALE,
  panBy,
  pinchTo,
  toggleZoom,
  toTransform,
  zoomAt,
  type FocalPoint,
  type PinchStart,
  type ZoomGeometry,
  type ZoomState,
} from './zoom-math';

/** Délai maximal entre deux touchers pour un double-toucher. */
const DOUBLE_TAP_MS = 300;

/** Distance maximale entre deux touchers d'un double-toucher. */
const DOUBLE_TAP_DISTANCE_PX = 30;

/** Mouvement en deçà duquel un toucher reste un toucher (pas un glisser). */
const TAP_SLOP_PX = 10;

/** Facteur des boutons et touches « Agrandir » / « Réduire ». */
const STEP_FACTOR = 1.5;

/** Propriétés de la photo en plein écran. */
export interface PhotoZoomProps {
  /** URL `blob:` de la photo déchiffrée. */
  readonly url: string;
  /** Texte alternatif. */
  readonly alt: string;
  /** Retour à la visionneuse (croix, Échap géré par la visionneuse). */
  readonly onClose: () => void;
  /** Balayage sur la photo entière : étape précédente ou suivante. */
  readonly onSwipe: (direction: SwipeDirection) => void;
}

/** Pointeur suivi pendant un geste. */
interface TrackedPointer {
  readonly x: number;
  readonly y: number;
}

/**
 * Photo plein écran, zoomable.
 *
 * @param props - Voir `PhotoZoomProps`.
 * @returns La couche plein écran (à placer DANS la `<dialog>` de la
 *   visionneuse, qui est sur la couche supérieure).
 */
export function PhotoZoom({ url, alt, onClose, onSwipe }: PhotoZoomProps): ReactNode {
  const stage = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  // État courant, hors de React : mis à jour à chaque mouvement de doigt.
  const zoom = useRef<ZoomState>(IDENTITY);
  // Seule l'information « agrandie ou non » sert au rendu (boutons, aide).
  const [zoomed, setZoomed] = useState(false);
  const pointers = useRef(new Map<number, TrackedPointer>());
  const pinch = useRef<PinchStart | null>(null);
  const gesture = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const lastTap = useRef<{ time: number; x: number; y: number } | null>(null);

  /** Dimensions de la zone et de l'image affichée à l'échelle 1. */
  function geometry(): ZoomGeometry {
    const area = stage.current?.getBoundingClientRect();
    const viewport = { width: area?.width ?? 0, height: area?.height ?? 0 };
    const natural = {
      width: image.current?.naturalWidth ?? 0,
      height: image.current?.naturalHeight ?? 0,
    };
    return { viewport, content: containedSize(natural, viewport) };
  }

  /** Point de l'écran, exprimé par rapport au centre de la zone. */
  function toFocal(clientX: number, clientY: number): FocalPoint {
    const area = stage.current?.getBoundingClientRect();
    if (area === undefined) {
      return { x: 0, y: 0 };
    }
    return { x: clientX - (area.left + area.width / 2), y: clientY - (area.top + area.height / 2) };
  }

  /** Applique un état : transformation de l'image, et rendu si besoin. */
  function apply(next: ZoomState): void {
    zoom.current = next;
    if (image.current !== null) {
      image.current.style.transform = toTransform(next);
    }
    setZoomed(next.scale > MIN_SCALE);
  }

  // Focus sur « Fermer » à l'ouverture : le clavier et les lecteurs d'écran
  // savent où ils sont.
  useEffect(() => {
    closeButton.current?.focus();
  }, []);

  // Molette : écouteur non passif (React pose `wheel` en passif), pour
  // empêcher le défilement de la page pendant le zoom.
  useEffect(() => {
    const element = stage.current;
    if (element === null) {
      return undefined;
    }
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault();
      const factor = Math.exp(-event.deltaY * 0.002);
      apply(zoomAt(zoom.current, factor, toFocal(event.clientX, event.clientY), geometry()));
    };
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      element.removeEventListener('wheel', onWheel);
    };
    // `apply`, `toFocal` et `geometry` ne lisent que des refs : un seul
    // abonnement suffit.
  }, []);

  // Fenêtre redimensionnée ou téléphone tourné : l'état est réajusté.
  useEffect(() => {
    const onResize = (): void => {
      apply(clampPan(zoom.current, geometry()));
    };
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
    };
  }, []);

  /** Agrandit ou réduit autour du centre (boutons, clavier). */
  function stepZoom(factor: number): void {
    apply(zoomAt(zoom.current, factor, { x: 0, y: 0 }, geometry()));
  }

  /** Milieu et écart des deux premiers pointeurs. */
  function twoFingers(): { distance: number; midpoint: FocalPoint } | null {
    const [first, second] = [...pointers.current.values()];
    if (first === undefined || second === undefined) {
      return null;
    }
    return {
      distance: Math.hypot(second.x - first.x, second.y - first.y),
      midpoint: toFocal((first.x + second.x) / 2, (first.y + second.y) / 2),
    };
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === '+' || event.key === '=') {
      event.preventDefault();
      stepZoom(STEP_FACTOR);
    } else if (event.key === '-') {
      event.preventDefault();
      stepZoom(1 / STEP_FACTOR);
    } else if (event.key === '0') {
      event.preventDefault();
      apply(IDENTITY);
    } else if (zoom.current.scale > MIN_SCALE && event.key.startsWith('Arrow')) {
      // Agrandie : les flèches déplacent la photo au lieu de changer d'étape.
      event.preventDefault();
      event.stopPropagation();
      const delta = 40;
      const dx = event.key === 'ArrowLeft' ? delta : event.key === 'ArrowRight' ? -delta : 0;
      const dy = event.key === 'ArrowUp' ? delta : event.key === 'ArrowDown' ? -delta : 0;
      apply(panBy(zoom.current, dx, dy, geometry()));
    }
  };

  return (
    <div
      className="photo-zoom"
      role="group"
      aria-roledescription="photo en plein écran"
      aria-label={alt}
      onKeyDown={onKeyDown}
    >
      <div
        ref={stage}
        className="photo-zoom__stage"
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
          if (pointers.current.size === 2) {
            // Deuxième doigt : le geste devient un pincement.
            const fingers = twoFingers();
            pinch.current = fingers === null ? null : { state: zoom.current, ...fingers };
            gesture.current = null;
          } else if (pointers.current.size === 1) {
            gesture.current = { x: event.clientX, y: event.clientY, moved: false };
          }
        }}
        onPointerMove={(event) => {
          const previous = pointers.current.get(event.pointerId);
          if (previous === undefined) {
            return;
          }
          pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
          if (pinch.current !== null) {
            const fingers = twoFingers();
            if (fingers !== null) {
              apply(pinchTo(pinch.current, fingers.distance, fingers.midpoint, geometry()));
            }
            return;
          }
          const start = gesture.current;
          if (start === null) {
            return;
          }
          if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > TAP_SLOP_PX) {
            start.moved = true;
          }
          // Photo agrandie : le doigt (ou la souris) la déplace.
          if (zoom.current.scale > MIN_SCALE) {
            apply(
              panBy(
                zoom.current,
                event.clientX - previous.x,
                event.clientY - previous.y,
                geometry(),
              ),
            );
          }
        }}
        onPointerUp={(event) => {
          pointers.current.delete(event.pointerId);
          if (pinch.current !== null) {
            // Fin du pincement : on attend que tous les doigts soient levés.
            if (pointers.current.size === 0) {
              pinch.current = null;
            }
            return;
          }
          const start = gesture.current;
          gesture.current = null;
          if (start === null) {
            return;
          }
          if (!start.moved) {
            // Toucher : un second toucher proche et rapide fait un double-toucher.
            // (La souris passe par `onDoubleClick`.)
            if (event.pointerType === 'mouse') {
              return;
            }
            const now = event.timeStamp;
            const last = lastTap.current;
            if (
              last !== null &&
              now - last.time < DOUBLE_TAP_MS &&
              Math.hypot(event.clientX - last.x, event.clientY - last.y) < DOUBLE_TAP_DISTANCE_PX
            ) {
              lastTap.current = null;
              apply(toggleZoom(zoom.current, toFocal(event.clientX, event.clientY), geometry()));
            } else {
              lastTap.current = { time: now, x: event.clientX, y: event.clientY };
            }
            return;
          }
          // Photo entière : un glisser horizontal change d'étape.
          if (zoom.current.scale === MIN_SCALE && event.pointerType !== 'mouse') {
            const direction = classifySwipe({
              dx: event.clientX - start.x,
              dy: event.clientY - start.y,
            });
            if (direction !== null) {
              onSwipe(direction);
            }
          }
        }}
        onPointerCancel={(event) => {
          pointers.current.delete(event.pointerId);
          pinch.current = null;
          gesture.current = null;
        }}
        onDoubleClick={(event) => {
          apply(toggleZoom(zoom.current, toFocal(event.clientX, event.clientY), geometry()));
        }}
      >
        {/* URL blob: d'une image déchiffrée en mémoire : next/image ne s'applique pas. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img ref={image} className="photo-zoom__image" src={url} alt={alt} draggable={false} />
      </div>
      <div className="photo-zoom__bar">
        <button
          type="button"
          className="icon-button"
          aria-label="Réduire"
          title="Réduire (−)"
          disabled={!zoomed}
          onClick={() => {
            stepZoom(1 / STEP_FACTOR);
          }}
        >
          <ZoomOutIcon />
        </button>
        <button
          type="button"
          className="icon-button"
          aria-label="Agrandir"
          title="Agrandir (+)"
          onClick={() => {
            if (zoom.current.scale < MAX_SCALE) {
              stepZoom(STEP_FACTOR);
            }
          }}
        >
          <ZoomInIcon />
        </button>
        <button
          ref={closeButton}
          type="button"
          className="icon-button"
          aria-label="Quitter le plein écran"
          title="Quitter le plein écran"
          onClick={onClose}
        >
          <CloseIcon />
        </button>
      </div>
      <p className="photo-zoom__hint" aria-hidden={zoomed}>
        {zoomed ? '' : 'Pincez ou touchez deux fois pour zoomer.'}
      </p>
    </div>
  );
}
