'use client';

/**
 * Petit éditeur de photo de l'expéditeur, avant chiffrement (demande de
 * Thibaut du 2026-12-01) : recadrer, pivoter, appliquer un filtre doux.
 *
 * - Fenêtre modale plein écran (`<dialog>`), sombre comme la visionneuse.
 * - Aperçu : la photo tournée et filtrée, dessinée par EXACTEMENT le même
 *   code que la photo envoyée (`renderEdited`), à taille réduite ; le cadre
 *   de recadrage se pose dessus (coins à saisir, cadre à déplacer, flèches du
 *   clavier : déplacer ; Maj + flèches : redimensionner).
 * - Proportions : libre, carré, 3:4, 4:3.
 * - Filtres : vignettes dessinées avec la photo elle-même.
 *
 * Rien n'est envoyé ici : l'éditeur rend des retouches (`PhotoEdits`), que
 * `preparePhoto` applique au moment de l'envoi, avant le chiffrement
 * (règle 1). Le fichier d'origine n'est jamais modifié.
 *
 * Pourquoi le cadre est positionné en CSSOM (`element.style`) plutôt que par
 * un attribut `style` rendu par React : la CSP de production interdit les
 * styles en ligne dans le HTML ; et un mouvement de doigt n'a pas à passer
 * par un rendu complet.
 */
import {
  CROP_ASPECTS,
  dragCrop,
  fitCropToAspect,
  FULL_CROP,
  NO_EDITS,
  PHOTO_FILTER_LABELS,
  PHOTO_FILTERS,
  rotatedSize,
  rotateEdits,
  type CropHandle,
  type CropRect,
  type PhotoEdits,
  type PhotoFilter,
} from '@lueur/core';
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';

import { CloseIcon } from '../../../../../ui/icons';
import { PHOTO_REJECTION_MESSAGES } from '../messages';
import {
  decodeCheckedPhoto,
  drawEditedInto,
  PhotoPreparationError,
  type DecodedImage,
} from '../image-processing';

/** Plus grand côté de l'aperçu : net sur un écran de téléphone, léger. */
const PREVIEW_MAX_SIDE = 1080;

/** Plus grand côté des vignettes de filtre. */
const SWATCH_MAX_SIDE = 96;

/** Pas des flèches du clavier, en fraction de l'image. */
const KEY_STEP = 0.02;

/** Identifiant d'une proportion proposée. */
type AspectId = (typeof CROP_ASPECTS)[number]['id'];

/** Propriétés de l'éditeur. */
export interface PhotoEditorProps {
  /** Fichier choisi (jamais modifié). */
  readonly file: File;
  /** Retouches de départ (celles déjà choisies, ou aucune). */
  readonly initial: PhotoEdits;
  /** « Valider » : les retouches choisies. */
  readonly onDone: (edits: PhotoEdits) => void;
  /** « Annuler », croix ou Échap : rien ne change. */
  readonly onCancel: () => void;
}

/** Geste en cours sur le cadre. */
interface CropGesture {
  readonly pointerId: number;
  readonly handle: CropHandle;
  readonly crop: CropRect;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Proportions en fractions de l'image tournée (un carré en pixels n'est pas
 * un carré en fractions).
 *
 * @param aspect - Proportion choisie.
 * @param image - Image décodée.
 * @param edits - Retouches (pour la rotation).
 * @returns Largeur / hauteur en fractions, ou `null` (libre).
 */
function fractionRatio(
  aspect: AspectId,
  image: DecodedImage | null,
  edits: PhotoEdits,
): number | null {
  const ratio = CROP_ASPECTS.find((entry) => entry.id === aspect)?.ratio ?? null;
  if (ratio === null || image === null) {
    return null;
  }
  const size = rotatedSize({ width: image.width, height: image.height }, edits.turns);
  return (ratio * size.height) / size.width;
}

/**
 * Éditeur de photo.
 *
 * @param props - Voir `PhotoEditorProps`.
 * @returns La fenêtre modale.
 */
export function PhotoEditor({ file, initial, onDone, onCancel }: PhotoEditorProps): ReactNode {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const cropHintId = useId();
  const [image, setImage] = useState<DecodedImage | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [edits, setEdits] = useState<PhotoEdits>(initial);
  const [aspect, setAspect] = useState<AspectId>('free');
  const preview = useRef<HTMLCanvasElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const area = useRef<HTMLDivElement>(null);
  const gesture = useRef<CropGesture | null>(null);

  // Modale au montage ; fermeture au démontage.
  useEffect(() => {
    const element = dialog.current;
    if (element !== null && !element.open) {
      element.showModal();
    }
    return () => {
      if (element?.open === true) {
        element.close();
      }
    };
  }, []);

  // Décodage du fichier choisi (mêmes contrôles que l'envoi) ; libéré à la
  // fermeture.
  useEffect(() => {
    let decoded: DecodedImage | null = null;
    let cancelled = false;
    void decodeCheckedPhoto(file)
      .then((result) => {
        if (cancelled) {
          result.release();
          return;
        }
        decoded = result;
        setImage(result);
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          setFailure(
            caught instanceof PhotoPreparationError
              ? PHOTO_REJECTION_MESSAGES[caught.reason]
              : PHOTO_REJECTION_MESSAGES.undecodable,
          );
        }
      });
    return () => {
      cancelled = true;
      decoded?.release();
    };
  }, [file]);

  // Aperçu : la photo entière, tournée et filtrée (le cadre montre le
  // recadrage par-dessus).
  useEffect(() => {
    const target = preview.current;
    if (image === null || target === null) {
      return;
    }
    const drawn = drawEditedInto(
      target,
      image,
      { turns: edits.turns, crop: FULL_CROP, filter: edits.filter },
      PREVIEW_MAX_SIDE,
    );
    if (!drawn) {
      setFailure(PHOTO_REJECTION_MESSAGES.undecodable);
    }
  }, [image, edits.turns, edits.filter]);

  // Cadre posé en pourcentages de l'aperçu.
  useLayoutEffect(() => {
    const element = frame.current;
    if (element === null) {
      return;
    }
    element.style.left = `${String(edits.crop.x * 100)}%`;
    element.style.top = `${String(edits.crop.y * 100)}%`;
    element.style.width = `${String(edits.crop.width * 100)}%`;
    element.style.height = `${String(edits.crop.height * 100)}%`;
  }, [edits.crop, image]);

  const ratio = fractionRatio(aspect, image, edits);

  /** Choisit une proportion : le cadre s'y ajuste, centré. */
  const chooseAspect = (next: AspectId): void => {
    setAspect(next);
    const chosen = CROP_ASPECTS.find((entry) => entry.id === next)?.ratio ?? null;
    if (chosen !== null && image !== null) {
      const size = rotatedSize({ width: image.width, height: image.height }, edits.turns);
      setEdits({ ...edits, crop: fitCropToAspect(edits.crop, chosen, size) });
    }
  };

  /** Pivote d'un quart de tour ; une proportion imposée est gardée. */
  const rotate = (direction: 1 | -1): void => {
    const rotated = rotateEdits(edits, direction);
    const chosen = CROP_ASPECTS.find((entry) => entry.id === aspect)?.ratio ?? null;
    if (chosen !== null && image !== null) {
      const size = rotatedSize({ width: image.width, height: image.height }, rotated.turns);
      setEdits({ ...rotated, crop: fitCropToAspect(rotated.crop, chosen, size) });
      return;
    }
    setEdits(rotated);
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    const bounds = area.current?.getBoundingClientRect();
    if (bounds === undefined || bounds.width === 0 || bounds.height === 0) {
      return;
    }
    const target = event.target as HTMLElement;
    const handle = (target.dataset['handle'] ?? 'move') as CropHandle;
    event.currentTarget.setPointerCapture(event.pointerId);
    event.preventDefault();
    gesture.current = {
      pointerId: event.pointerId,
      handle,
      crop: edits.crop,
      x: event.clientX,
      y: event.clientY,
      width: bounds.width,
      height: bounds.height,
    };
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    const start = gesture.current;
    if (start?.pointerId !== event.pointerId) {
      return;
    }
    const dx = (event.clientX - start.x) / start.width;
    const dy = (event.clientY - start.y) / start.height;
    setEdits((current) => ({
      ...current,
      crop: dragCrop(start.crop, start.handle, dx, dy, ratio),
    }));
  };

  const endGesture = (): void => {
    gesture.current = null;
  };

  const onCropKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const steps: Record<string, readonly [number, number]> = {
      ArrowLeft: [-KEY_STEP, 0],
      ArrowRight: [KEY_STEP, 0],
      ArrowUp: [0, -KEY_STEP],
      ArrowDown: [0, KEY_STEP],
    };
    const step = steps[event.key];
    if (step === undefined) {
      return;
    }
    event.preventDefault();
    // Maj + flèches : le coin bas-droit, donc la taille ; sinon tout le cadre.
    const handle: CropHandle = event.shiftKey ? 'se' : 'move';
    setEdits((current) => ({
      ...current,
      crop: dragCrop(current.crop, handle, step[0], step[1], ratio),
    }));
  };

  return (
    <dialog
      ref={dialog}
      className="photo-editor"
      aria-labelledby={titleId}
      // Pourquoi arrêter la propagation : React fait remonter `close` et
      // `cancel` dans l'arbre des COMPOSANTS (pas celui du DOM) ; sans cela,
      // fermer l'éditeur fermait aussi l'édition du jour qui le contient, et
      // la sélection « Avant l'envoi » était perdue.
      onCancel={(event) => {
        event.stopPropagation();
      }}
      onClose={(event) => {
        event.stopPropagation();
        onCancel();
      }}
    >
      <div className="photo-editor__bar">
        <h2 id={titleId} className="photo-editor__title">
          Retoucher la photo
        </h2>
        <button
          type="button"
          className="icon-button"
          aria-label="Annuler les retouches"
          title="Annuler"
          onClick={() => {
            dialog.current?.close();
          }}
        >
          <CloseIcon />
        </button>
      </div>

      {/* Photo en haut et panneau fixe en bas sur téléphone ; côte à côte en
          paysage et sur grand écran (globals.css) : les réglages restent
          toujours visibles, sans défilement. */}
      <div className="photo-editor__layout">
        <div className="photo-editor__stage">
          {failure !== null ? (
            <p className="auth-form__message auth-form__message--error" role="alert">
              {failure}
            </p>
          ) : image === null ? (
            <p role="status">Ouverture de la photo…</p>
          ) : (
            <>
              <div ref={area} className="photo-editor__area">
                <canvas ref={preview} className="photo-editor__preview" aria-hidden="true" />
                <div
                  ref={frame}
                  className="photo-editor__crop"
                  role="group"
                  aria-label="Cadre de recadrage"
                  aria-describedby={cropHintId}
                  tabIndex={0}
                  onPointerDown={onPointerDown}
                  onPointerMove={onPointerMove}
                  onPointerUp={endGesture}
                  onPointerCancel={endGesture}
                  onKeyDown={onCropKeyDown}
                >
                  {(['nw', 'ne', 'sw', 'se'] as const).map((corner) => (
                    <span
                      key={corner}
                      className={`photo-editor__handle photo-editor__handle--${corner}`}
                      data-handle={corner}
                      aria-hidden="true"
                    />
                  ))}
                </div>
              </div>
              <p id={cropHintId} className="sr-only">
                Flèches : déplacer le cadre. Maj et flèches : le redimensionner.
              </p>
            </>
          )}
        </div>

        <div className="photo-editor__panel">
          {image === null ? null : (
            <>
              <div className="photo-editor__row">
                <div
                  className="photo-editor__tools"
                  role="toolbar"
                  aria-label="Recadrage et rotation"
                >
                  <button
                    type="button"
                    className="photo-editor__tool photo-editor__tool--icon"
                    aria-label="Pivoter à gauche"
                    title="Pivoter à gauche"
                    onClick={() => {
                      rotate(-1);
                    }}
                  >
                    <span aria-hidden="true">↺</span>
                  </button>
                  <button
                    type="button"
                    className="photo-editor__tool photo-editor__tool--icon"
                    aria-label="Pivoter à droite"
                    title="Pivoter à droite"
                    onClick={() => {
                      rotate(1);
                    }}
                  >
                    <span aria-hidden="true">↻</span>
                  </button>
                </div>
                <fieldset className="photo-editor__choices">
                  <legend>Proportions</legend>
                  {CROP_ASPECTS.map((entry) => (
                    <button
                      key={entry.id}
                      type="button"
                      className="filter-chip"
                      aria-pressed={aspect === entry.id}
                      onClick={() => {
                        chooseAspect(entry.id);
                      }}
                    >
                      {entry.label}
                    </button>
                  ))}
                </fieldset>
                <button
                  type="button"
                  className="photo-editor__tool"
                  onClick={() => {
                    setAspect('free');
                    setEdits(NO_EDITS);
                  }}
                >
                  Réinitialiser
                </button>
              </div>
              <fieldset className="photo-editor__choices photo-editor__filters">
                <legend>Filtre</legend>
                {PHOTO_FILTERS.map((filter) => (
                  <button
                    key={filter}
                    type="button"
                    className="photo-editor__filter"
                    aria-pressed={edits.filter === filter}
                    onClick={() => {
                      setEdits({ ...edits, filter });
                    }}
                  >
                    <FilterSwatch image={image} turns={edits.turns} filter={filter} />
                    <span>{PHOTO_FILTER_LABELS[filter]}</span>
                  </button>
                ))}
              </fieldset>
            </>
          )}

          <div className="photo-editor__actions">
            <button
              type="button"
              className="button-secondary"
              onClick={() => {
                dialog.current?.close();
              }}
            >
              Annuler
            </button>
            <button
              type="button"
              disabled={image === null}
              onClick={() => {
                onDone(edits);
              }}
            >
              Valider
            </button>
          </div>
        </div>
      </div>
    </dialog>
  );
}

/** Propriétés d'une vignette de filtre. */
interface FilterSwatchProps {
  readonly image: DecodedImage;
  readonly turns: PhotoEdits['turns'];
  readonly filter: PhotoFilter;
}

/**
 * Vignette d'un filtre, dessinée avec la photo (tournée, non recadrée).
 *
 * @param props - Image, rotation, filtre.
 * @returns Le canevas.
 */
function FilterSwatch({ image, turns, filter }: FilterSwatchProps): ReactNode {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const target = canvas.current;
    if (target === null) {
      return;
    }
    // Échec : vignette vide, le filtre reste choisissable.
    drawEditedInto(target, image, { turns, crop: FULL_CROP, filter }, SWATCH_MAX_SIDE);
  }, [image, turns, filter]);
  return <canvas ref={canvas} className="photo-editor__swatch" aria-hidden="true" />;
}
