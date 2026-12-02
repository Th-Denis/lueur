'use client';

/**
 * Appareil photo de Lueur (ADR 0035) : prendre une photo depuis l'éditeur du
 * jour, avec des réglages proches de ceux de l'appareil de l'iPhone.
 *
 * - Réglages : minuteur (3 ou 10 s), caméra avant ou arrière, grille,
 *   proportions (4:3, carré, 16:9), zoom et lampe quand l'appareil le permet.
 * - Ce qui est vu dans le cadre est exactement ce qui est gardé : l'aperçu est
 *   rogné au centre aux proportions choisies, comme la capture
 *   (`captureRect`).
 * - La caméra avant est en miroir, à l'aperçu comme sur la photo (réglage
 *   par défaut de l'iPhone).
 *
 * Limite assumée : la photo vient de l'image vidéo de la caméra, sans les
 * traitements de l'appareil photo natif (mode nuit, fusion des détails).
 * Pour la meilleure qualité, « Ajouter des photos » reste disponible.
 *
 * Confidentialité (règle 1) : l'image ne quitte jamais l'appareil ici ; elle
 * devient un fichier en mémoire, qui suit exactement le chemin d'une photo
 * choisie (liste « Avant l'envoi », éditeur, ré-encodage, chiffrement). La
 * caméra est coupée dès que la fenêtre se ferme (voyant éteint).
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';

import { CloseIcon } from '../../../../../ui/icons';
import {
  CAMERA_ASPECTS,
  captureRect,
  clampZoom,
  nextOption,
  TIMER_OPTIONS,
  type CameraAspectId,
  type TimerSeconds,
} from './camera-math';

/** Qualité JPEG de la capture : la photo est ré-encodée ensuite (2 048 px). */
const CAPTURE_QUALITY = 0.95;

/** Résolution demandée : la meilleure que la caméra accepte. */
const IDEAL_WIDTH = 4032;
const IDEAL_HEIGHT = 3024;

/** Caméra choisie. */
type Facing = 'environment' | 'user';

/** Zoom proposé par la caméra, s'il existe. */
interface ZoomRange {
  readonly min: number;
  readonly max: number;
  readonly step: number;
}

/** Capacités et réglages avancés (non encore typés partout par TypeScript). */
interface AdvancedCapabilities {
  readonly torch?: boolean;
  readonly zoom?: { readonly min: number; readonly max: number; readonly step?: number };
}

/**
 * Indique si le navigateur sait ouvrir la caméra (contexte sécurisé, API
 * présente). La permission n'est demandée qu'à l'ouverture.
 *
 * @returns `true` si le bouton « Prendre une photo » peut être proposé.
 */
export function cameraLikelyAvailable(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.isSecureContext &&
    // `mediaDevices` est absent hors contexte sécurisé, malgré son type.
    'mediaDevices' in navigator &&
    typeof navigator.mediaDevices.getUserMedia === 'function'
  );
}

/**
 * Message d'un échec d'ouverture de la caméra (liste fermée).
 *
 * @param error - Erreur de `getUserMedia`.
 * @returns Le message affiché.
 */
function cameraErrorMessage(error: unknown): string {
  const name = error instanceof DOMException ? error.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'Lueur n’a pas accès à l’appareil photo. Autorisez-le dans les réglages du navigateur, ou choisissez une photo.';
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') {
    return 'Aucun appareil photo n’est disponible sur cet appareil.';
  }
  if (name === 'NotReadableError') {
    return 'L’appareil photo est déjà utilisé par une autre application.';
  }
  return 'L’appareil photo n’a pas pu s’ouvrir. Réessayez, ou choisissez une photo.';
}

/** Propriétés de l'appareil photo. */
export interface CameraCaptureProps {
  /** Photo prise : un fichier JPEG en mémoire. */
  readonly onCaptured: (file: File) => void;
  /** Fermeture sans photo (croix, Échap). */
  readonly onClose: () => void;
}

/**
 * Appareil photo plein écran.
 *
 * @param props - Voir `CameraCaptureProps`.
 * @returns La fenêtre modale.
 */
export function CameraCapture({ onCaptured, onClose }: CameraCaptureProps): ReactNode {
  const dialog = useRef<HTMLDialogElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const stream = useRef<MediaStream | null>(null);
  const countdownTimer = useRef<number | null>(null);
  // Fenêtre encore ouverte : l'encodage de la photo est asynchrone ; une photo
  // finie après la fermeture est ignorée (relecture 0035, N1).
  const mounted = useRef(true);
  const [facing, setFacing] = useState<Facing>('environment');
  const [aspect, setAspect] = useState<CameraAspectId>('4:3');
  const [timer, setTimer] = useState<TimerSeconds>(0);
  const [grid, setGrid] = useState(false);
  const [torchSupported, setTorchSupported] = useState(false);
  const [torch, setTorch] = useState(false);
  const [zoomRange, setZoomRange] = useState<ZoomRange | null>(null);
  const [zoom, setZoom] = useState(1);
  const [countdown, setCountdown] = useState<number | null>(null);
  const [ready, setReady] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [flash, setFlash] = useState(false);

  // Modale au montage ; fermeture au démontage.
  useEffect(() => {
    const element = dialog.current;
    mounted.current = true;
    if (element !== null && !element.open) {
      element.showModal();
    }
    return () => {
      mounted.current = false;
      if (element?.open === true) {
        element.close();
      }
    };
  }, []);

  // Ouverture de la caméra choisie ; coupée au changement et à la fermeture.
  useEffect(() => {
    let cancelled = false;
    void navigator.mediaDevices
      .getUserMedia({
        audio: false,
        video: {
          facingMode: { ideal: facing },
          width: { ideal: IDEAL_WIDTH },
          height: { ideal: IDEAL_HEIGHT },
        },
      })
      .then(async (opened) => {
        if (cancelled) {
          opened.getTracks().forEach((track) => {
            track.stop();
          });
          return;
        }
        stream.current = opened;
        const [track] = opened.getVideoTracks();
        // `getCapabilities` manque sur certains navigateurs, malgré son type.
        const withCapabilities = track as
          | (Omit<MediaStreamTrack, 'getCapabilities'> & {
              readonly getCapabilities?: () => MediaTrackCapabilities;
            })
          | undefined;
        const capabilities = (withCapabilities?.getCapabilities?.() ?? {}) as AdvancedCapabilities;
        setTorchSupported(capabilities.torch === true);
        setZoomRange(
          capabilities.zoom !== undefined && capabilities.zoom.max > capabilities.zoom.min
            ? {
                min: capabilities.zoom.min,
                max: capabilities.zoom.max,
                step: capabilities.zoom.step ?? 0.1,
              }
            : null,
        );
        setZoom(capabilities.zoom?.min ?? 1);
        const element = video.current;
        if (element !== null) {
          element.srcObject = opened;
          await element.play().catch(() => undefined);
        }
        setReady(true);
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setFailure(cameraErrorMessage(error));
        }
      });
    return () => {
      cancelled = true;
      stream.current?.getTracks().forEach((track) => {
        track.stop();
      });
      stream.current = null;
      if (countdownTimer.current !== null) {
        window.clearTimeout(countdownTimer.current);
        countdownTimer.current = null;
      }
    };
  }, [facing]);

  /**
   * Applique un réglage avancé à la caméra (zoom, lampe), sans échouer si
   * l'appareil le refuse.
   *
   * @param constraint - Réglage.
   */
  const applyAdvanced = (
    constraint: MediaTrackConstraintSet & { readonly torch?: boolean; readonly zoom?: number },
  ): void => {
    const [track] = stream.current?.getVideoTracks() ?? [];
    void track?.applyConstraints({ advanced: [constraint] }).catch(() => undefined);
  };

  /** Prend la photo : image de la caméra, rognée et en miroir si besoin. */
  const capture = (): void => {
    const element = video.current;
    if (element === null) {
      return;
    }
    // Orientation du cadre affiché (celle de l'écran) : la photo est ce qui a
    // été vu.
    const orientation = window.matchMedia('(orientation: landscape)').matches
      ? 'landscape'
      : 'portrait';
    const rect = captureRect(element.videoWidth, element.videoHeight, aspect, orientation);
    if (rect === null) {
      return;
    }
    const canvas = document.createElement('canvas');
    canvas.width = rect.width;
    canvas.height = rect.height;
    const context = canvas.getContext('2d');
    if (context === null) {
      setFailure(cameraErrorMessage(null));
      return;
    }
    if (facing === 'user') {
      // Miroir, comme l'aperçu : la photo ressemble à ce qui a été vu.
      context.translate(rect.width, 0);
      context.scale(-1, 1);
    }
    context.drawImage(
      element,
      rect.x,
      rect.y,
      rect.width,
      rect.height,
      0,
      0,
      rect.width,
      rect.height,
    );
    setFlash(true);
    canvas.toBlob(
      (blob) => {
        // Le canevas est vidé : les pixels ne restent pas en mémoire.
        canvas.width = 0;
        canvas.height = 0;
        if (!mounted.current) {
          return;
        }
        if (blob === null) {
          setFailure(cameraErrorMessage(null));
          return;
        }
        onCaptured(new File([blob], `photo-${String(Date.now())}.jpg`, { type: 'image/jpeg' }));
      },
      'image/jpeg',
      CAPTURE_QUALITY,
    );
  };

  /** Déclencheur : tout de suite, ou après le minuteur (annulable). */
  const shoot = (): void => {
    if (countdown !== null) {
      // Deuxième appui pendant le décompte : annulation.
      if (countdownTimer.current !== null) {
        window.clearTimeout(countdownTimer.current);
        countdownTimer.current = null;
      }
      setCountdown(null);
      return;
    }
    if (timer === 0) {
      capture();
      return;
    }
    const tick = (remaining: number): void => {
      if (remaining === 0) {
        countdownTimer.current = null;
        setCountdown(null);
        capture();
        return;
      }
      setCountdown(remaining);
      countdownTimer.current = window.setTimeout(() => {
        tick(remaining - 1);
      }, 1000);
    };
    tick(timer);
  };

  const aspectClass = `camera__frame camera__frame--${aspect.replace(':', '-')}`;

  return (
    <dialog
      ref={dialog}
      className="camera"
      aria-label="Prendre une photo"
      // Même raison que l'éditeur de photo : sans cela, fermer la caméra
      // fermait aussi la fenêtre du jour qui la contient.
      onCancel={(event) => {
        event.stopPropagation();
      }}
      onClose={(event) => {
        event.stopPropagation();
        onClose();
      }}
    >
      <div className="camera__bar">
        <button
          type="button"
          className="icon-button"
          aria-label="Fermer l’appareil photo"
          title="Fermer"
          onClick={() => {
            dialog.current?.close();
          }}
        >
          <CloseIcon />
        </button>
        <div className="camera__settings">
          {torchSupported ? (
            <button
              type="button"
              className="camera__setting"
              aria-pressed={torch}
              onClick={() => {
                applyAdvanced({ torch: !torch });
                setTorch(!torch);
              }}
            >
              Lampe
            </button>
          ) : null}
          <button
            type="button"
            className="camera__setting"
            aria-pressed={timer !== 0}
            aria-label={`Minuteur : ${timer === 0 ? 'désactivé' : `${String(timer)} secondes`}`}
            onClick={() => {
              setTimer(nextOption(TIMER_OPTIONS, timer));
            }}
          >
            {timer === 0 ? 'Minuteur' : `${String(timer)} s`}
          </button>
          <button
            type="button"
            className="camera__setting"
            aria-pressed={grid}
            onClick={() => {
              setGrid(!grid);
            }}
          >
            Grille
          </button>
        </div>
      </div>

      <div className="camera__stage">
        {failure !== null ? (
          <p className="auth-form__message auth-form__message--error" role="alert">
            {failure}
          </p>
        ) : (
          <div className={aspectClass}>
            <video
              ref={video}
              className={
                facing === 'user' ? 'camera__video camera__video--mirror' : 'camera__video'
              }
              playsInline
              muted
              autoPlay
              aria-label="Aperçu de l’appareil photo"
            />
            {grid ? <span className="camera__grid" aria-hidden="true" /> : null}
            {flash ? (
              <span
                className="camera__flash"
                aria-hidden="true"
                onAnimationEnd={() => {
                  setFlash(false);
                }}
              />
            ) : null}
            {countdown === null ? null : (
              <span className="camera__countdown" aria-hidden="true">
                {countdown}
              </span>
            )}
            {ready ? null : (
              <p className="camera__status" role="status">
                Ouverture de l’appareil photo…
              </p>
            )}
          </div>
        )}
        <p className="sr-only" aria-live="assertive">
          {countdown === null ? '' : String(countdown)}
        </p>
      </div>

      <div className="camera__controls">
        {zoomRange === null ? null : (
          <label className="camera__zoom">
            <span>Zoom</span>
            <input
              type="range"
              min={zoomRange.min}
              max={zoomRange.max}
              step={zoomRange.step}
              value={zoom}
              onChange={(event) => {
                const value = clampZoom(Number(event.target.value), zoomRange.min, zoomRange.max);
                setZoom(value);
                applyAdvanced({ zoom: value });
              }}
            />
          </label>
        )}
        <div className="camera__aspects" role="group" aria-label="Proportions">
          {CAMERA_ASPECTS.map((entry) => (
            <button
              key={entry.id}
              type="button"
              className="camera__setting"
              aria-pressed={aspect === entry.id}
              onClick={() => {
                setAspect(entry.id);
              }}
            >
              {entry.label}
            </button>
          ))}
        </div>
        <div className="camera__shutter-row">
          <span className="camera__spacer" />
          <button
            type="button"
            className="camera__shutter"
            aria-label={countdown === null ? 'Prendre la photo' : 'Annuler le minuteur'}
            disabled={!ready || failure !== null}
            onClick={shoot}
          />
          <button
            type="button"
            className="camera__setting camera__flip"
            aria-label={
              facing === 'environment' ? 'Passer à la caméra avant' : 'Passer à la caméra arrière'
            }
            title="Changer de caméra"
            disabled={countdown !== null}
            onClick={() => {
              // Nouvelle caméra : réglages propres à l'ancienne remis à zéro.
              setReady(false);
              setFailure(null);
              setTorch(false);
              setFacing(facing === 'environment' ? 'user' : 'environment');
            }}
          >
            ⟲
          </button>
        </div>
      </div>
    </dialog>
  );
}
