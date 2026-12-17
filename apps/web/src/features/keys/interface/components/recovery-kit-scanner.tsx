'use client';

/**
 * « Scanner mon kit » (ADR 0046) : lecture, par la caméra, du QR code du kit
 * de secours, sur l'écran de restauration d'un nouvel appareil.
 *
 * Fonctionnement : la caméra arrière filme ; quatre fois par seconde, une
 * image réduite (640 px au plus) est lue par jsQR, chargé à la demande. Dès
 * qu'un QR a la forme d'une phrase de Lueur (`phraseFromKitQr`), la caméra
 * est coupée et la phrase remise à l'appelant, qui la vérifie comme une
 * phrase saisie (Worker de restauration).
 *
 * Confidentialité (règle 1) : les images et la phrase restent dans la page ;
 * rien n'est enregistré, envoyé ni journalisé. Un autre QR est ignoré sans
 * être affiché. La caméra est coupée à la fermeture (voyant éteint).
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';

import { phraseFromKitQr } from '../../application/recovery-kit-scan';

/** Intervalle entre deux lectures, en millisecondes. */
const SCAN_INTERVAL_MS = 250;
/** Plus grand côté de l'image lue (au-delà, la lecture ralentit pour rien). */
const MAX_SCAN_SIDE = 640;

/**
 * Indique si le navigateur sait ouvrir la caméra (contexte sécurisé, API
 * présente). La permission n'est demandée qu'à l'ouverture.
 *
 * @returns `true` si « Scanner mon kit » peut être proposé.
 */
export function kitScanLikelyAvailable(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.isSecureContext &&
    // `mediaDevices` est absent hors contexte sécurisé, malgré son type.
    'mediaDevices' in navigator &&
    typeof navigator.mediaDevices.getUserMedia === 'function'
  );
}

/**
 * Message d'un échec d'ouverture de la caméra (liste fermée, sans détail).
 *
 * @param error - Erreur de `getUserMedia`.
 * @returns Le message affiché.
 */
function cameraErrorMessage(error: unknown): string {
  const name = error instanceof DOMException ? error.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'Lueur n’a pas accès à l’appareil photo. Autorisez-le, ou saisissez les 12 mots de votre kit.';
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') {
    return 'Aucun appareil photo n’est disponible. Saisissez les 12 mots de votre kit.';
  }
  return 'L’appareil photo n’a pas pu s’ouvrir. Saisissez les 12 mots de votre kit.';
}

/** Propriétés du lecteur. */
export interface RecoveryKitScannerProps {
  /** Phrase lue dans un QR de kit (12 mots séparés par une espace). */
  readonly onPhrase: (phrase: string) => void;
  /** Fermeture sans lecture. */
  readonly onClose: () => void;
}

/**
 * Lecteur du QR code du kit de secours.
 *
 * @param props - Voir `RecoveryKitScannerProps`.
 * @returns Le lecteur (aperçu de la caméra et bouton de fermeture).
 * @example
 * ```tsx
 * <RecoveryKitScanner onPhrase={restore} onClose={() => setScanning(false)} />
 * ```
 */
export function RecoveryKitScanner({ onPhrase, onClose }: RecoveryKitScannerProps): ReactNode {
  const video = useRef<HTMLVideoElement>(null);
  const [failure, setFailure] = useState<string | null>(null);
  // Rappel le plus récent, lu par la boucle sans la relancer.
  const onPhraseRef = useRef(onPhrase);
  useEffect(() => {
    onPhraseRef.current = onPhrase;
  }, [onPhrase]);

  useEffect(() => {
    // Objet muté par le nettoyage : la boucle s'arrête si le lecteur se ferme.
    const lifecycle = { stopped: false };
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { willReadFrequently: true });

    const stop = (): void => {
      lifecycle.stopped = true;
      clearTimeout(timer);
      stream?.getTracks().forEach((track) => {
        track.stop();
      });
    };

    void (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: { ideal: 'environment' } },
        });
        // Chargée après l'accord de la caméra : rien n'est téléchargé si
        // l'utilisateur refuse.
        const { default: jsQR } = await import('jsqr');
        if (lifecycle.stopped || video.current === null || context === null) {
          stop();
          return;
        }
        video.current.srcObject = stream;
        await video.current.play();
        const scan = (): void => {
          const element = video.current;
          if (lifecycle.stopped || element === null) {
            return;
          }
          if (element.videoWidth > 0) {
            let image: ImageData | null = null;
            let phrase: string | null = null;
            try {
              const ratio = Math.min(
                1,
                MAX_SCAN_SIDE / Math.max(element.videoWidth, element.videoHeight),
              );
              canvas.width = Math.round(element.videoWidth * ratio);
              canvas.height = Math.round(element.videoHeight * ratio);
              context.drawImage(element, 0, 0, canvas.width, canvas.height);
              image = context.getImageData(0, 0, canvas.width, canvas.height);
              phrase = phraseFromKitQr(
                jsQR(image.data, image.width, image.height, { inversionAttempts: 'dontInvert' })
                  ?.data ?? null,
              );
            } catch (error) {
              // Lecture impossible (hors du `try` englobant : on est dans un
              // minuteur) : caméra coupée et message, jamais une caméra
              // allumée sans explication (relecture ADR 0046, N2).
              stop();
              setFailure(cameraErrorMessage(error));
              return;
            } finally {
              // L'image lue est effacée, réussie ou non : elle peut montrer le kit.
              image?.data.fill(0);
              context.clearRect(0, 0, canvas.width, canvas.height);
            }
            if (phrase !== null) {
              stop();
              onPhraseRef.current(phrase);
              return;
            }
          }
          timer = setTimeout(scan, SCAN_INTERVAL_MS);
        };
        scan();
      } catch (error) {
        stop();
        setFailure(cameraErrorMessage(error));
      }
    })();
    return stop;
  }, []);

  return (
    <div className="kit-scanner" role="group" aria-label="Scanner mon kit de secours">
      {failure === null ? (
        <>
          <video
            ref={video}
            className="kit-scanner__video"
            playsInline
            muted
            aria-label="Aperçu de l’appareil photo"
          />
          <p className="auth-form__hint">Placez le QR code de votre kit dans le cadre.</p>
        </>
      ) : (
        <p className="auth-form__message auth-form__message--error" role="alert">
          {failure}
        </p>
      )}
      <button type="button" className="button-ghost" onClick={onClose}>
        Fermer l’appareil photo
      </button>
    </div>
  );
}
