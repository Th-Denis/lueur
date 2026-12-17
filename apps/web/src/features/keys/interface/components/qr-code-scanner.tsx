'use client';

/**
 * Lecture d'un QR code par la caméra, partagée par « Scanner mon kit »
 * (ADR 0046) et par l'ajout d'un appareil par QR code (ADR 0047).
 *
 * Fonctionnement : la caméra arrière filme ; quatre fois par seconde, une
 * image réduite (640 px au plus) est lue par jsQR, chargé à la demande. Dès
 * qu'un QR a la forme attendue (fonction `decode` de l'appelant : phrase du
 * kit, transfert d'appareil), la caméra est coupée et la valeur décodée
 * remise à l'appelant.
 *
 * Confidentialité (règle 1) : les images et le texte lu restent dans la
 * page ; rien n'est enregistré, envoyé ni journalisé. Un autre QR est ignoré
 * sans être affiché. La caméra est coupée à la fermeture (voyant éteint).
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';

import { phraseFromKitQr } from '../../application/recovery-kit-scan';

/** Intervalle entre deux lectures, en millisecondes. */
const SCAN_INTERVAL_MS = 250;
/** Plus grand côté de l'image lue (au-delà, la lecture ralentit pour rien). */
const MAX_SCAN_SIDE = 640;

/**
 * Indique si le navigateur sait ouvrir la caméra (contexte sécurisé, API
 * présente). La permission n'est demandée qu'à l'ouverture. Le nom date du
 * kit de secours (ADR 0046) ; la fonction sert aussi à l'ajout d'un appareil
 * par QR code (ADR 0047).
 *
 * @returns `true` si un scan par la caméra (« Scanner mon kit », « Scanner le
 *   QR code du nouvel appareil ») peut être proposé.
 */
export function cameraScanLikelyAvailable(): boolean {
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
 * @param fallback - Ce que l'utilisateur peut faire sans caméra (en
 *   minuscule, terminé par un point).
 * @returns Le message affiché.
 */
function cameraErrorMessage(error: unknown, fallback: string): string {
  const name = error instanceof DOMException ? error.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return `Lueur n’a pas accès à l’appareil photo. Autorisez-le, ou ${fallback}`;
  }
  const capitalized = fallback.charAt(0).toUpperCase() + fallback.slice(1);
  if (name === 'NotFoundError' || name === 'OverconstrainedError') {
    return `Aucun appareil photo n’est disponible. ${capitalized}`;
  }
  return `L’appareil photo n’a pas pu s’ouvrir. ${capitalized}`;
}

/** Propriétés du lecteur générique. */
export interface QrCodeScannerProps<Value> {
  /** Décode le texte d'un QR ; `null` pour l'ignorer et continuer à scanner. */
  readonly decode: (text: string | null) => Value | null;
  /** Valeur décodée du premier QR reconnu (la caméra est déjà coupée). */
  readonly onResult: (value: Value) => void;
  /** Fermeture sans lecture. */
  readonly onClose: () => void;
  /** Nom du groupe pour les lecteurs d'écran. */
  readonly label: string;
  /** Consigne sous l'aperçu. */
  readonly hint: string;
  /** Solution sans caméra, en minuscule, terminée par un point. */
  readonly fallback: string;
}

/**
 * Lecteur de QR code par la caméra.
 *
 * @param props - Voir `QrCodeScannerProps`.
 * @returns Le lecteur (aperçu de la caméra et bouton de fermeture).
 * @example
 * ```tsx
 * <QrCodeScanner decode={parseDeviceTransferQr} onResult={join} onClose={close} label="…" hint="…" fallback="…" />
 * ```
 */
export function QrCodeScanner<Value>({
  decode,
  onResult,
  onClose,
  label,
  hint,
  fallback,
}: QrCodeScannerProps<Value>): ReactNode {
  const video = useRef<HTMLVideoElement>(null);
  const [failure, setFailure] = useState<string | null>(null);
  // Rappels les plus récents, lus par la boucle sans la relancer.
  const onResultRef = useRef(onResult);
  const decodeRef = useRef(decode);
  const fallbackRef = useRef(fallback);
  useEffect(() => {
    onResultRef.current = onResult;
    decodeRef.current = decode;
    fallbackRef.current = fallback;
  }, [onResult, decode, fallback]);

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
            let value: Value | null;
            try {
              const ratio = Math.min(
                1,
                MAX_SCAN_SIDE / Math.max(element.videoWidth, element.videoHeight),
              );
              canvas.width = Math.round(element.videoWidth * ratio);
              canvas.height = Math.round(element.videoHeight * ratio);
              context.drawImage(element, 0, 0, canvas.width, canvas.height);
              image = context.getImageData(0, 0, canvas.width, canvas.height);
              value = decodeRef.current(
                jsQR(image.data, image.width, image.height, { inversionAttempts: 'dontInvert' })
                  ?.data ?? null,
              );
            } catch (error) {
              // Lecture impossible (hors du `try` englobant : on est dans un
              // minuteur) : caméra coupée et message, jamais une caméra
              // allumée sans explication (relecture ADR 0046, N2).
              stop();
              setFailure(cameraErrorMessage(error, fallbackRef.current));
              return;
            } finally {
              // L'image lue est effacée, réussie ou non : elle peut montrer le kit.
              image?.data.fill(0);
              context.clearRect(0, 0, canvas.width, canvas.height);
            }
            if (value !== null) {
              stop();
              onResultRef.current(value);
              return;
            }
          }
          timer = setTimeout(scan, SCAN_INTERVAL_MS);
        };
        scan();
      } catch (error) {
        stop();
        setFailure(cameraErrorMessage(error, fallbackRef.current));
      }
    })();
    return stop;
  }, []);

  return (
    <div className="kit-scanner" role="group" aria-label={label}>
      {failure === null ? (
        <>
          <video
            ref={video}
            className="kit-scanner__video"
            playsInline
            muted
            aria-label="Aperçu de l’appareil photo"
          />
          <p className="auth-form__hint">{hint}</p>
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

/** Propriétés du lecteur du kit. */
export interface RecoveryKitScannerProps {
  /** Phrase lue dans un QR de kit (12 mots séparés par une espace). */
  readonly onPhrase: (phrase: string) => void;
  /** Fermeture sans lecture. */
  readonly onClose: () => void;
}

/**
 * « Scanner mon kit » (ADR 0046) : lecteur du QR code du kit de secours, sur
 * l'écran de restauration d'un nouvel appareil. La phrase lue est vérifiée
 * par l'appelant comme une phrase saisie (Worker de restauration).
 *
 * @param props - Voir `RecoveryKitScannerProps`.
 * @returns Le lecteur.
 * @example
 * ```tsx
 * <RecoveryKitScanner onPhrase={restore} onClose={() => setScanning(false)} />
 * ```
 */
export function RecoveryKitScanner({ onPhrase, onClose }: RecoveryKitScannerProps): ReactNode {
  return (
    <QrCodeScanner
      decode={phraseFromKitQr}
      onResult={onPhrase}
      onClose={onClose}
      label="Scanner mon kit de secours"
      hint="Placez le QR code de votre kit dans le cadre."
      fallback="saisissez les 12 mots de votre kit."
    />
  );
}
