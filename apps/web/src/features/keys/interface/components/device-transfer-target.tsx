'use client';

/**
 * Ajout d'un appareil par QR code, côté NOUVEL appareil (la « cible »,
 * ADR 0047, PR B), sur l'écran « Retrouver vos clés ».
 *
 * Parcours :
 * 1. une paire `crypto_kx` éphémère est tirée dans la page, un transfert est
 *    ouvert chez le serveur, et le QR code (transfert + clé publique) est
 *    affiché ;
 * 2. la page interroge le transfert toutes les 2 s ; quand l'appareil vérifié
 *    l'a rejoint, elle calcule la session et affiche le code à 6 chiffres ;
 * 3. l'utilisateur compare avec le code affiché sur l'autre appareil :
 *    « Les codes sont identiques » ou « Les codes sont différents » ;
 * 4. SEULEMENT après « identiques », et une fois l'enveloppe déposée, la page
 *    la relève, l'ouvre, vérifie que les clés sont celles du compte et les
 *    remet à l'appelant (coffre puis vérification de l'appareil).
 *
 * Pourquoi la relève attend la confirmation sur CET appareil (relecture de
 * sécurité de la PR A, B1 ; ADR 0047, D2) : c'est la cible que le code
 * protège. Un serveur qui aurait remplacé la clé de l'appareil vérifié par
 * la sienne pourrait déposer une enveloppe valide contenant SES clés ; seul
 * un code différent le trahit. « Différents » annule sans rien relever :
 * aucune remise n'est consommée.
 *
 * Confidentialité (règle 1) : la clé privée éphémère et la clé de session ne
 * quittent pas la page et sont effacées à la fin (succès, annulation ou
 * démontage) ; le serveur ne reçoit que la clé publique.
 */
import {
  base64UrlToBytes,
  bytesToHex,
  deviceTransferQrMatrix,
  deviceTransferQrText,
  bytesToBase64Url,
} from '@lueur/core';
import { loadLueurCrypto, type UserKeyPairs } from '@lueur/crypto';
import { useEffect, useRef, useState, type ReactNode } from 'react';

import {
  cancelDeviceTransferAction,
  deliverDeviceTransferAction,
  pollDeviceTransferAction,
  startDeviceTransferAction,
} from '../device-transfer-actions';
import { QrCodeImage } from './qr-code-image';

/** Intervalle entre deux interrogations, en millisecondes. */
const POLL_INTERVAL_MS = 2000;

/** Étapes de l'écran. */
type Step =
  | { readonly name: 'starting' }
  | { readonly name: 'showing'; readonly qrText: string }
  | { readonly name: 'comparing'; readonly code: string }
  | { readonly name: 'waiting'; readonly code: string }
  | { readonly name: 'receiving' }
  | { readonly name: 'failed'; readonly message: string };

/** Messages d'erreur, sans aucun détail technique (règle 5). */
const MESSAGES = {
  expired:
    'Le QR code a expiré ou le transfert a été annulé. Recommencez pour afficher un nouveau QR code.',
  throttled: 'Trop de tentatives. Réessayez un peu plus tard.',
  signedOut: 'Votre session a expiré. Reconnectez-vous.',
  mfa: 'Votre compte est protégé par la validation en deux étapes : reconnectez-vous et saisissez un code.',
  unavailable: 'Le service est momentanément indisponible. Réessayez dans quelques instants.',
  mismatch:
    'Les clés reçues ne sont pas celles de votre compte. Rien n’a été enregistré. Recommencez, ou utilisez une autre méthode.',
  staleKeys: 'Les clés de votre compte viennent de changer. Recommencez le transfert.',
} as const;

/**
 * Message d'un refus commun des actions du transfert.
 *
 * @param reason - Motif renvoyé par l'action serveur.
 * @returns Le message affiché.
 */
function commonMessage(reason: string): string {
  switch (reason) {
    case 'not_found':
      return MESSAGES.expired;
    case 'throttled':
      return MESSAGES.throttled;
    case 'not_signed_in':
      return MESSAGES.signedOut;
    case 'mfa_required':
      return MESSAGES.mfa;
    case 'stale_keys':
      return MESSAGES.staleKeys;
    default:
      return MESSAGES.unavailable;
  }
}

/** État secret du transfert, gardé hors de React (jamais rendu). */
interface TransferSecrets {
  transferId: string | null;
  keyPair: { readonly publicKey: Uint8Array; readonly privateKey: Uint8Array } | null;
  session: Parameters<Awaited<ReturnType<typeof loadLueurCrypto>>['openDeviceTransfer']>[0] | null;
  /** L'utilisateur a confirmé « codes identiques » sur cet appareil. */
  confirmed: boolean;
  /** L'enveloppe est déposée par l'appareil vérifié. */
  sealed: boolean;
  /** Relève déjà lancée (une seule fois). */
  delivering: boolean;
  /** Terminé (succès ou abandon) : plus aucune interrogation. */
  finished: boolean;
}

/** Propriétés de l'écran. */
export interface DeviceTransferTargetProps {
  /** Compte de la session (transcription du transfert). */
  readonly userId: string;
  /** Clés reçues, vérifiées : l'appelant les range et vérifie l'appareil. */
  readonly onKeys: (keys: UserKeyPairs) => Promise<void>;
  /** Retour à l'écran « Retrouver vos clés ». */
  readonly onClose: () => void;
}

/**
 * Écran du nouvel appareil : QR code, comparaison du code, réception.
 *
 * @param props - Voir `DeviceTransferTargetProps`.
 * @returns L'écran.
 * @example
 * ```tsx
 * <DeviceTransferTarget userId={userId} onKeys={saveAndFinish} onClose={() => setTransfer(false)} />
 * ```
 */
export function DeviceTransferTarget({
  userId,
  onKeys,
  onClose,
}: DeviceTransferTargetProps): ReactNode {
  const [step, setStep] = useState<Step>({ name: 'starting' });
  const [attempt, setAttempt] = useState(0);
  const secrets = useRef<TransferSecrets>(emptySecrets());
  const onKeysRef = useRef(onKeys);
  // `fail` de la tentative en cours, pour « Les codes sont différents » :
  // efface la session puis annule (relecture PR B, N1).
  const failRef = useRef<((message: string) => Promise<void>) | null>(null);
  useEffect(() => {
    onKeysRef.current = onKeys;
  }, [onKeys]);

  useEffect(() => {
    const current = emptySecrets();
    secrets.current = current;
    let timer: ReturnType<typeof setTimeout> | undefined;

    /** Efface les secrets et arrête les interrogations. */
    const wipe = async (): Promise<void> => {
      current.finished = true;
      clearTimeout(timer);
      const crypto = await loadLueurCrypto();
      if (current.keyPair !== null) {
        crypto.wipe(current.keyPair.privateKey);
      }
      if (current.session !== null) {
        crypto.wipeDeviceTransferSession(current.session);
      }
      current.keyPair = null;
      current.session = null;
    };

    /** Échec affiché ; secrets effacés, transfert annulé s'il existe. */
    const fail = async (message: string): Promise<void> => {
      const transferId = current.transferId;
      await wipe();
      if (transferId !== null) {
        void cancelDeviceTransferAction({ transferId }).catch(() => undefined);
      }
      setStep({ name: 'failed', message });
    };
    failRef.current = fail;

    /** Relève, ouvre et vérifie l'enveloppe ; appelée une seule fois. */
    const receive = async (): Promise<void> => {
      // Garde centrale de B1 : jamais de relève sans confirmation ICI.
      if (!current.confirmed || !current.sealed || current.delivering || current.finished) {
        return;
      }
      current.delivering = true;
      clearTimeout(timer);
      setStep({ name: 'receiving' });
      const transferId = current.transferId;
      const session = current.session;
      if (transferId === null || session === null) {
        await fail(MESSAGES.unavailable);
        return;
      }
      let delivered: Awaited<ReturnType<typeof deliverDeviceTransferAction>>;
      try {
        delivered = await deliverDeviceTransferAction({ transferId });
      } catch {
        await fail(MESSAGES.unavailable);
        return;
      }
      if (delivered.status === 'error') {
        await fail(commonMessage(delivered.reason));
        return;
      }
      const envelope = base64UrlToBytes(delivered.envelope);
      const signingPublicKey = base64UrlToBytes(delivered.signingPublicKey);
      const encryptionPublicKey = base64UrlToBytes(delivered.encryptionPublicKey);
      if (envelope === null || signingPublicKey === null || encryptionPublicKey === null) {
        await fail(MESSAGES.unavailable);
        return;
      }
      const crypto = await loadLueurCrypto();
      let keys: UserKeyPairs;
      try {
        keys = crypto.openDeviceTransfer(session, envelope);
      } catch {
        await fail(MESSAGES.mismatch);
        return;
      }
      // Contrôle de cohérence (relecture de la PR A, seconde passe) : les
      // clés reçues doivent être celles du jeu actif du compte. N'arrête pas
      // un serveur malveillant (il fournit aussi ces clés publiques), mais
      // attrape une enveloppe incohérente (bogue, ancien jeu).
      if (
        bytesToHex(keys.signing.publicKey) !== bytesToHex(signingPublicKey) ||
        bytesToHex(keys.encryption.publicKey) !== bytesToHex(encryptionPublicKey)
      ) {
        crypto.wipe(keys.signing.privateKey);
        crypto.wipe(keys.encryption.privateKey);
        await fail(MESSAGES.mismatch);
        return;
      }
      await wipe();
      // L'appelant range les clés, vérifie l'appareil, puis les efface.
      await onKeysRef.current(keys);
    };

    /** Interroge le transfert jusqu'à la jonction, puis jusqu'au dépôt. */
    const poll = async (): Promise<void> => {
      const transferId = current.transferId;
      const keyPair = current.keyPair;
      if (current.finished || transferId === null || keyPair === null) {
        return;
      }
      let polled: Awaited<ReturnType<typeof pollDeviceTransferAction>>;
      try {
        polled = await pollDeviceTransferAction({ transferId });
      } catch {
        // Réseau passager : on réessaie au prochain tour.
        polled = { status: 'error', reason: 'unavailable' };
      }
      // Relu après l'attente : annulé ou démonté pendant l'appel ?
      if (isFinished(current)) {
        return;
      }
      if (polled.status === 'error') {
        if (polled.reason !== 'unavailable') {
          await fail(commonMessage(polled.reason));
          return;
        }
      } else {
        if (polled.sourcePublicKey !== null && current.session === null) {
          const sourcePublicKey = base64UrlToBytes(polled.sourcePublicKey);
          if (sourcePublicKey === null) {
            await fail(MESSAGES.unavailable);
            return;
          }
          const crypto = await loadLueurCrypto();
          try {
            current.session = crypto.deviceTransferSessionForTarget({
              userId,
              transferId,
              targetKeyPair: keyPair,
              sourcePublicKey,
            });
          } catch {
            await fail(MESSAGES.unavailable);
            return;
          }
          // La clé privée éphémère n'est plus utile : la session est établie.
          crypto.wipe(keyPair.privateKey);
          setStep({ name: 'comparing', code: current.session.confirmationCode });
        }
        current.sealed = polled.sealed;
        if (current.confirmed && current.sealed) {
          await receive();
          return;
        }
      }
      timer = setTimeout(() => {
        void poll();
      }, POLL_INTERVAL_MS);
    };

    void (async () => {
      try {
        const crypto = await loadLueurCrypto();
        const keyPair = crypto.createDeviceTransferKeyPair();
        current.keyPair = keyPair;
        const started = await startDeviceTransferAction({
          targetPublicKey: bytesToBase64Url(keyPair.publicKey),
        });
        if (isFinished(current)) {
          // Démonté ou annulé pendant l'ouverture : le transfert à peine créé
          // est annulé, sinon il consomme le quota du compte (relecture PR B,
          // N2).
          if (started.status === 'ok') {
            void cancelDeviceTransferAction({ transferId: started.transferId }).catch(
              () => undefined,
            );
          }
          return;
        }
        if (started.status === 'error') {
          await fail(commonMessage(started.reason));
          return;
        }
        current.transferId = started.transferId;
        setStep({
          name: 'showing',
          qrText: deviceTransferQrText(started.transferId, keyPair.publicKey),
        });
        timer = setTimeout(() => {
          void poll();
        }, POLL_INTERVAL_MS);
      } catch {
        await fail(MESSAGES.unavailable);
      }
    })();

    // Démontage (retour, page quittée) : secrets effacés, transfert annulé
    // s'il n'a pas abouti.
    return () => {
      const transferId = current.delivering ? null : current.transferId;
      void wipe();
      if (transferId !== null) {
        void cancelDeviceTransferAction({ transferId }).catch(() => undefined);
      }
    };
  }, [userId, attempt]);

  /** « Les codes sont identiques » : la relève peut avoir lieu (une fois déposée). */
  function confirmCodes(code: string): void {
    const current = secrets.current;
    current.confirmed = true;
    setStep({ name: 'waiting', code });
    // Le prochain tour d'interrogation relève dès que l'enveloppe est déposée.
  }

  /** « Les codes sont différents » : annulation, rien n'est relevé. */
  function rejectCodes(): void {
    // Rien n'est relevé ensuite : `fail` pose `finished`, efface la session
    // et annule le transfert.
    secrets.current.finished = true;
    void failRef.current?.(
      'Transfert annulé : rien n’a été transmis à cet appareil. Si les codes ne correspondaient pas, quelqu’un a peut-être tenté de s’interposer ; recommencez, ou utilisez votre phrase de récupération.',
    );
  }

  return (
    <section className="device-transfer" aria-live="polite">
      <TransferStep step={step} onConfirm={confirmCodes} onReject={rejectCodes} />
      <div className="device-transfer__actions">
        {step.name === 'failed' ? (
          <button
            type="button"
            onClick={() => {
              setStep({ name: 'starting' });
              setAttempt((value) => value + 1);
            }}
          >
            Afficher un nouveau QR code
          </button>
        ) : null}
        {step.name === 'receiving' ? null : (
          <button type="button" className="button-ghost" onClick={onClose}>
            {step.name === 'failed' ? 'Retour' : 'Annuler'}
          </button>
        )}
      </div>
    </section>
  );
}

/**
 * Contenu de l'étape courante.
 *
 * @param props - Étape, « identiques » et « différents ».
 * @returns Le contenu.
 */
function TransferStep({
  step,
  onConfirm: confirmCodes,
  onReject: rejectCodes,
}: {
  readonly step: Step;
  readonly onConfirm: (code: string) => void;
  readonly onReject: () => void;
}): ReactNode {
  switch (step.name) {
    case 'starting':
      return <p role="status">Préparation du QR code…</p>;
    case 'showing':
      return (
        <>
          <p>
            Sur un appareil où Lueur est déjà ouvert et vérifié, allez dans Réglages, Appareils
            connectés, puis « Ajouter un appareil », et scannez ce QR code. Il est valable 5
            minutes.
          </p>
          <QrCodeImage
            matrix={deviceTransferQrMatrix(step.qrText)}
            text={step.qrText}
            label="QR code à scanner avec votre autre appareil"
          />
        </>
      );
    case 'comparing':
      return (
        <>
          <p>Vérifiez que votre autre appareil affiche exactement ce code :</p>
          <p className="device-transfer__code" data-testid="device-transfer-code">
            {formatCode(step.code)}
          </p>
          <p className="auth-form__hint">
            S’il est différent, n’allez pas plus loin : quelqu’un tente peut-être de s’interposer.
          </p>
          <button
            type="button"
            onClick={() => {
              confirmCodes(step.code);
            }}
          >
            Les codes sont identiques
          </button>
          <button type="button" className="button-secondary" onClick={rejectCodes}>
            Les codes sont différents
          </button>
        </>
      );
    case 'waiting':
      return (
        <>
          <p className="device-transfer__code">{formatCode(step.code)}</p>
          <p role="status">
            Code confirmé. Confirmez-le aussi sur votre autre appareil : vos clés arriveront ici
            aussitôt.
          </p>
        </>
      );
    case 'receiving':
      return <p role="status">Réception de vos clés…</p>;
    case 'failed':
      return (
        <p className="auth-form__message auth-form__message--error" role="alert">
          {step.message}
        </p>
      );
  }
}

/**
 * Met en forme le code pour la lecture : « 063 269 ».
 *
 * @param code - Code à 6 chiffres.
 * @returns Le code en deux groupes de trois.
 */
export function formatCode(code: string): string {
  return `${code.slice(0, 3)} ${code.slice(3)}`;
}

/**
 * Lit l'état « terminé » sans que TypeScript le fige après une attente.
 *
 * @param secrets - État secret du transfert.
 * @returns `true` si le transfert est terminé ou abandonné.
 */
function isFinished(secrets: TransferSecrets): boolean {
  return secrets.finished;
}

/** État secret vierge. */
function emptySecrets(): TransferSecrets {
  return {
    transferId: null,
    keyPair: null,
    session: null,
    confirmed: false,
    sealed: false,
    delivering: false,
    finished: false,
  };
}
