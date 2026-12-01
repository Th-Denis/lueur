/**
 * Calculs du zoom d'une photo en plein écran (pincer, double-toucher, molette,
 * déplacement), sans bibliothèque ni accès au DOM : fonctions pures, testées
 * à part.
 *
 * Repère : l'image est centrée dans la zone d'affichage et, à l'échelle 1,
 * entièrement visible (« contain »). L'état `{ scale, x, y }` se lit comme
 * la transformation CSS `translate(x, y) scale(scale)` avec une origine au
 * centre. Les points focaux (doigts, souris) sont exprimés par rapport au
 * CENTRE de la zone d'affichage.
 *
 * Pourquoi borner le déplacement : sans cela, on peut « perdre » la photo
 * hors de l'écran. Le bord de l'image agrandie ne dépasse jamais le bord de
 * la zone vers l'intérieur ; sur un axe où l'image reste plus petite que la
 * zone, elle reste centrée.
 */

/** Échelle minimale : la photo entière, telle qu'affichée sans zoom. */
export const MIN_SCALE = 1;

/** Échelle maximale : au-delà, une photo de téléphone devient floue. */
export const MAX_SCALE = 4;

/** Échelle atteinte par un double-toucher (ou double-clic) sur la photo. */
export const DOUBLE_TAP_SCALE = 2.5;

/** État du zoom : échelle et décalage (en pixels CSS) du centre de l'image. */
export interface ZoomState {
  readonly scale: number;
  readonly x: number;
  readonly y: number;
}

/** Point exprimé par rapport au centre de la zone d'affichage. */
export interface FocalPoint {
  readonly x: number;
  readonly y: number;
}

/** Dimensions utiles au bornage. */
export interface ZoomGeometry {
  /** Zone d'affichage (largeur, hauteur). */
  readonly viewport: { readonly width: number; readonly height: number };
  /** Image affichée à l'échelle 1 (après « contain »). */
  readonly content: { readonly width: number; readonly height: number };
}

/** État de départ : photo entière, centrée. */
export const IDENTITY: ZoomState = { scale: 1, x: 0, y: 0 };

/**
 * Borne une valeur.
 *
 * @param value - Valeur.
 * @param min - Minimum.
 * @param max - Maximum.
 * @returns La valeur bornée.
 */
function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/**
 * Borne l'échelle entre `MIN_SCALE` et `MAX_SCALE`.
 *
 * @param scale - Échelle demandée.
 * @returns L'échelle permise.
 */
export function clampScale(scale: number): number {
  return Number.isFinite(scale) ? clamp(scale, MIN_SCALE, MAX_SCALE) : MIN_SCALE;
}

/**
 * Borne le déplacement pour que l'image agrandie couvre toujours la zone
 * (ou reste centrée sur un axe où elle est plus petite que la zone).
 *
 * @param state - État à borner.
 * @param geometry - Dimensions de la zone et de l'image.
 * @returns L'état borné (`IDENTITY` exactement à l'échelle 1).
 */
export function clampPan(state: ZoomState, geometry: ZoomGeometry): ZoomState {
  const scale = clampScale(state.scale);
  if (scale === MIN_SCALE) {
    return IDENTITY;
  }
  // Débord de l'image agrandie au-delà de la zone, de chaque côté.
  const maxX = Math.max(0, (geometry.content.width * scale - geometry.viewport.width) / 2);
  const maxY = Math.max(0, (geometry.content.height * scale - geometry.viewport.height) / 2);
  return { scale, x: clamp(state.x, -maxX, maxX), y: clamp(state.y, -maxY, maxY) };
}

/**
 * Zoome d'un facteur autour d'un point qui reste immobile à l'écran (sous les
 * doigts ou la souris).
 *
 * @param state - État courant.
 * @param factor - Facteur multiplicatif (> 1 : agrandir).
 * @param focal - Point fixe, par rapport au centre de la zone.
 * @param geometry - Dimensions, pour borner.
 * @returns Le nouvel état borné.
 */
export function zoomAt(
  state: ZoomState,
  factor: number,
  focal: FocalPoint,
  geometry: ZoomGeometry,
): ZoomState {
  const scale = clampScale(state.scale * factor);
  // Le point de l'image sous `focal` doit y rester : son écart au centre de
  // l'image grandit dans le même rapport que l'échelle.
  const ratio = scale / state.scale;
  return clampPan(
    {
      scale,
      x: focal.x - (focal.x - state.x) * ratio,
      y: focal.y - (focal.y - state.y) * ratio,
    },
    geometry,
  );
}

/**
 * Double-toucher (ou double-clic) : agrandit vers le point touché, ou revient
 * à la photo entière si elle était déjà agrandie.
 *
 * @param state - État courant.
 * @param focal - Point touché, par rapport au centre de la zone.
 * @param geometry - Dimensions, pour borner.
 * @returns Le nouvel état.
 */
export function toggleZoom(state: ZoomState, focal: FocalPoint, geometry: ZoomGeometry): ZoomState {
  if (state.scale > MIN_SCALE) {
    return IDENTITY;
  }
  return zoomAt(state, DOUBLE_TAP_SCALE / state.scale, focal, geometry);
}

/** Début d'un pincement : état et position des deux doigts à ce moment. */
export interface PinchStart {
  readonly state: ZoomState;
  /** Distance entre les deux doigts (pixels CSS, > 0). */
  readonly distance: number;
  /** Milieu des deux doigts, par rapport au centre de la zone. */
  readonly midpoint: FocalPoint;
}

/**
 * Pincement en cours : l'échelle suit l'écartement des doigts, et le point de
 * l'image qui était sous leur milieu suit ce milieu (on peut pincer et
 * déplacer d'un même geste).
 *
 * @param start - État et doigts au début du pincement.
 * @param distance - Distance actuelle entre les doigts.
 * @param midpoint - Milieu actuel des doigts, par rapport au centre.
 * @param geometry - Dimensions, pour borner.
 * @returns Le nouvel état borné.
 */
export function pinchTo(
  start: PinchStart,
  distance: number,
  midpoint: FocalPoint,
  geometry: ZoomGeometry,
): ZoomState {
  if (start.distance <= 0 || distance <= 0) {
    return start.state;
  }
  const scale = clampScale((start.state.scale * distance) / start.distance);
  const ratio = scale / start.state.scale;
  return clampPan(
    {
      scale,
      x: midpoint.x - (start.midpoint.x - start.state.x) * ratio,
      y: midpoint.y - (start.midpoint.y - start.state.y) * ratio,
    },
    geometry,
  );
}

/**
 * Déplace la photo agrandie (un doigt, ou la souris enfoncée).
 *
 * @param state - État courant.
 * @param dx - Déplacement horizontal du pointeur.
 * @param dy - Déplacement vertical du pointeur.
 * @param geometry - Dimensions, pour borner.
 * @returns Le nouvel état borné.
 */
export function panBy(state: ZoomState, dx: number, dy: number, geometry: ZoomGeometry): ZoomState {
  return clampPan({ scale: state.scale, x: state.x + dx, y: state.y + dy }, geometry);
}

/**
 * Taille de l'image affichée à l'échelle 1 dans la zone (« contain »).
 *
 * @param natural - Dimensions intrinsèques de l'image.
 * @param viewport - Dimensions de la zone.
 * @returns Les dimensions affichées (nulles si l'image n'est pas chargée).
 */
export function containedSize(
  natural: { readonly width: number; readonly height: number },
  viewport: { readonly width: number; readonly height: number },
): { readonly width: number; readonly height: number } {
  if (natural.width <= 0 || natural.height <= 0) {
    return { width: 0, height: 0 };
  }
  const ratio = Math.min(viewport.width / natural.width, viewport.height / natural.height);
  return { width: natural.width * ratio, height: natural.height * ratio };
}

/**
 * Rend la transformation CSS de l'état.
 *
 * @param state - État du zoom.
 * @returns La valeur de `transform`.
 */
export function toTransform(state: ZoomState): string {
  return `translate(${String(state.x)}px, ${String(state.y)}px) scale(${String(state.scale)})`;
}
