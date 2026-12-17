'use client';

/**
 * Ajout d'un appareil par QR code, côté appareil VÉRIFIÉ (la « source »,
 * ADR 0047, PR B), depuis Réglages, Appareils connectés.
 *
 * Parcours :
 * 1. l'utilisateur scanne le QR code affiché par le nouvel appareil : il
 *    donne la clé publique de la cible sans passer par le serveur ;
 * 2. la page tire sa propre paire éphémère, calcule la session (et le code à
 *    6 chiffres) et rejoint le transfert ; le serveur renvoie le nom et la
 *    date d'ajout de l'appareil à ajouter ;
 * 3. avertissement explicite (relecture de la PR A, hameçonnage façon
 *    Signal) : « vous allez donner accès à votre compte à cet appareil » ;
 *    puis comparaison du code avec celui du nouvel appareil ;
 * 4. après « Les codes sont identiques », les clés du coffre sont chiffrées
 *    pour le nouvel appareil (`sealDeviceTransfer`) et l'enveloppe déposée.
 *    « Différents » annule.
 *
 * Confidentialité (règle 1) : les clés privées du compte ne quittent le
 * coffre que chiffrées pour la clé de session ; la clé de session et la copie
 * en mémoire des clés sont effacées dès le dépôt, l'annulation ou le
 * démontage.
 */
import { bytesToBase64Url, parseDeviceTransferQr, type DeviceTransferQr } from '@lueur/core';
import { loadLueurCrypto } from '@lueur/crypto';
import { openBrowserKeyVault } from '@lueur/crypto/web';
import { useEffect, useRef, useState, type ReactNode } from 'react';

import {
  cancelDeviceTransferAction,
  joinDeviceTransferAction,
  sealDeviceTransferAction,
} from '../device-transfer-actions';
import { formatCode } from './device-transfer-target';
import { cameraScanLikelyAvailable, QrCodeScanner } from './qr-code-scanner';

/** Session du transfert, telle que la rend `@lueur/crypto`. */
type TransferSession = ReturnType<
  Awaited<ReturnType<typeof loadLueurCrypto>>['joinDeviceTransferAsSource']
>;

/** Étapes de l'écran. */
type Step =
  | { readonly name: 'closed' }
  | { readonly name: 'scanning' }
  | { readonly name: 'joining' }
  | {
      readonly name: 'confirming';
      readonly code: string;
      readonly deviceName: string;
      readonly deviceCreatedAt: string;
    }
  | { readonly name: 'sealing' }
  | { readonly name: 'done' }
  | { readonly name: 'failed'; readonly message: string };

/** Messages d'erreur, sans aucun détail technique (règle 5). */
const MESSAGES = {
  notFound:
    'Ce QR code n’est plus valable (expiré, déjà utilisé ou d’un autre compte). Affichez-en un nouveau sur le nouvel appareil.',
  throttled: 'Trop de tentatives. Réessayez un peu plus tard.',
  signedOut: 'Votre session a expiré. Reconnectez-vous.',
  mfa: 'Votre compte est protégé par la validation en deux étapes : reconnectez-vous et saisissez un code.',
  notVerified: 'Cet appareil n’est pas vérifié : il ne peut pas transmettre vos clés.',
  noKeys:
    'Les clés de votre compte ne sont pas sur cet appareil. Utilisez un autre appareil, ou votre phrase de récupération.',
  staleKeys:
    'Les clés de cet appareil ne sont plus celles de votre compte. Rechargez la page et recommencez.',
  unavailable: 'Le service est momentanément indisponible. Réessayez dans quelques instants.',
} as const;

/**
 * Message d'un refus des actions du transfert.
 *
 * @param reason - Motif renvoyé par l'action serveur.
 * @returns Le message affiché.
 */
function reasonMessage(reason: string): string {
  switch (reason) {
    case 'not_found':
    case 'invalid':
      return MESSAGES.notFound;
    case 'throttled':
      return MESSAGES.throttled;
    case 'not_signed_in':
      return MESSAGES.signedOut;
    case 'mfa_required':
      return MESSAGES.mfa;
    case 'not_verified':
      return MESSAGES.notVerified;
    case 'stale_keys':
      return MESSAGES.staleKeys;
    default:
      return MESSAGES.unavailable;
  }
}

/**
 * Met en forme la date d'ajout de l'appareil (heure de ce navigateur :
 * affichage seulement, jamais une décision).
 *
 * @param iso - Date ISO 8601 renvoyée par le serveur.
 * @returns Par exemple « 17 déc. 2026, 10:42 ».
 */
function formatCreatedAt(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? ''
    : new Intl.DateTimeFormat('fr-FR', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

/** Propriétés de l'écran. */
export interface DeviceTransferSourceProps {
  /** Compte de la session (transcription et coffre). */
  readonly userId: string;
}

/**
 * Bouton « Ajouter un appareil » et parcours de la source.
 *
 * @param props - Voir `DeviceTransferSourceProps`.
 * @returns Le bouton, puis l'écran du parcours.
 * @example
 * ```tsx
 * <DeviceTransferSource userId={session.userId} />
 * ```
 */
export function DeviceTransferSource({ userId }: DeviceTransferSourceProps): ReactNode {
  const [step, setStep] = useState<Step>({ name: 'closed' });
  const [scanAvailable] = useState(() => cameraScanLikelyAvailable());
  // Transfert en cours, hors de React (jamais rendu).
  const transfer = useRef<{ transferId: string; session: TransferSession } | null>(null);
  // Dépôt en cours : un second appel (double clic) est ignoré (relecture PR B,
  // N4) ; un dépôt concurrent pourrait sinon annuler un transfert réussi.
  const sealing = useRef(false);

  /** Efface la session et, si demandé, annule le transfert. */
  async function release(cancel: boolean): Promise<void> {
    const current = transfer.current;
    transfer.current = null;
    if (current === null) {
      return;
    }
    (await loadLueurCrypto()).wipeDeviceTransferSession(current.session);
    if (cancel) {
      void cancelDeviceTransferAction({ transferId: current.transferId }).catch(() => undefined);
    }
  }

  // Démontage (page quittée) : session effacée, transfert annulé.
  useEffect(
    () => () => {
      void release(true);
    },
    // Au démontage seulement.
    [],
  );

  /** QR code lu : session calculée, transfert rejoint. */
  async function join(scanned: DeviceTransferQr): Promise<void> {
    setStep({ name: 'joining' });
    try {
      const crypto = await loadLueurCrypto();
      const session = crypto.joinDeviceTransferAsSource({
        userId,
        transferId: scanned.transferId,
        targetPublicKey: scanned.targetPublicKey,
      });
      transfer.current = { transferId: scanned.transferId, session };
      const joined = await joinDeviceTransferAction({
        transferId: scanned.transferId,
        targetPublicKey: bytesToBase64Url(scanned.targetPublicKey),
        sourcePublicKey: bytesToBase64Url(session.sourcePublicKey),
      });
      if (joined.status === 'error') {
        // Rien à annuler : le transfert n'a pas été rejoint.
        await release(false);
        setStep({ name: 'failed', message: reasonMessage(joined.reason) });
        return;
      }
      setStep({
        name: 'confirming',
        code: session.confirmationCode,
        deviceName: joined.deviceName,
        deviceCreatedAt: joined.deviceCreatedAt,
      });
    } catch {
      await release(true);
      setStep({ name: 'failed', message: MESSAGES.unavailable });
    }
  }

  /** « Les codes sont identiques » : chiffrement et dépôt des clés. */
  async function seal(): Promise<void> {
    const current = transfer.current;
    if (sealing.current) {
      return;
    }
    if (current === null) {
      setStep({ name: 'failed', message: MESSAGES.unavailable });
      return;
    }
    sealing.current = true;
    setStep({ name: 'sealing' });
    try {
      const crypto = await loadLueurCrypto();
      const keys = await (await openBrowserKeyVault()).load(userId);
      if (keys === null) {
        await release(true);
        setStep({ name: 'failed', message: MESSAGES.noKeys });
        return;
      }
      let envelope: Uint8Array;
      try {
        envelope = crypto.sealDeviceTransfer(current.session, keys);
      } finally {
        // Copie en mémoire des clés privées effacée, scellement réussi ou non.
        crypto.wipe(keys.signing.privateKey);
        crypto.wipe(keys.encryption.privateKey);
      }
      const sealed = await sealDeviceTransferAction({
        transferId: current.transferId,
        envelope: bytesToBase64Url(envelope),
        signingPublicKey: bytesToBase64Url(keys.signing.publicKey),
      });
      await release(sealed.status === 'error');
      setStep(
        sealed.status === 'ok'
          ? { name: 'done' }
          : { name: 'failed', message: reasonMessage(sealed.reason) },
      );
    } catch {
      await release(true);
      setStep({ name: 'failed', message: MESSAGES.unavailable });
    } finally {
      sealing.current = false;
    }
  }

  /** « Les codes sont différents » ou abandon : annulation. */
  function abandon(message: string | null): void {
    void release(true);
    setStep(message === null ? { name: 'closed' } : { name: 'failed', message });
  }

  switch (step.name) {
    case 'closed':
      return (
        <section className="device-transfer">
          <h2>Ajouter un appareil</h2>
          <p>
            Sur le nouvel appareil, connectez-vous puis choisissez « Utiliser un appareil déjà
            connecté » : un QR code s’affiche. Scannez-le ici pour lui transmettre vos clés, sans
            phrase de récupération.
          </p>
          {scanAvailable ? (
            <button
              type="button"
              onClick={() => {
                setStep({ name: 'scanning' });
              }}
            >
              Scanner le QR code du nouvel appareil
            </button>
          ) : (
            <p className="auth-form__hint">
              Ce navigateur n’a pas accès à un appareil photo : utilisez votre téléphone, ou votre
              phrase de récupération sur le nouvel appareil.
            </p>
          )}
        </section>
      );
    case 'scanning':
      return (
        <section className="device-transfer">
          <h2>Ajouter un appareil</h2>
          <QrCodeScanner
            decode={parseDeviceTransferQr}
            onResult={(scanned) => {
              void join(scanned);
            }}
            onClose={() => {
              setStep({ name: 'closed' });
            }}
            label="Scanner le QR code du nouvel appareil"
            hint="Placez le QR code affiché par le nouvel appareil dans le cadre."
            fallback="utilisez votre phrase de récupération sur le nouvel appareil."
          />
        </section>
      );
    case 'joining':
    case 'sealing':
      return (
        <section className="device-transfer" aria-live="polite">
          <p role="status">
            {step.name === 'joining' ? 'Connexion au nouvel appareil…' : 'Envoi de vos clés…'}
          </p>
        </section>
      );
    case 'confirming':
      return (
        <section className="device-transfer" aria-live="polite">
          <h2>Ajouter cet appareil à votre compte ?</h2>
          <p className="auth-form__message" role="alert">
            Vous allez donner à « {step.deviceName} »
            {formatCreatedAt(step.deviceCreatedAt) === ''
              ? ''
              : `, connecté le ${formatCreatedAt(step.deviceCreatedAt)},`}{' '}
            un accès complet à votre compte et à vos photos. Ne continuez que si c’est votre
            appareil et qu’il est devant vous. Si quelqu’un vous a envoyé ce QR code, arrêtez.
          </p>
          <p>Vérifiez que le nouvel appareil affiche exactement ce code :</p>
          <p className="device-transfer__code" data-testid="device-transfer-code">
            {formatCode(step.code)}
          </p>
          <button
            type="button"
            onClick={() => {
              void seal();
            }}
          >
            Les codes sont identiques
          </button>
          <button
            type="button"
            className="button-secondary"
            onClick={() => {
              abandon(
                'Transfert annulé : aucune clé n’a été envoyée. Si les codes ne correspondaient pas, recommencez depuis le nouvel appareil.',
              );
            }}
          >
            Les codes sont différents
          </button>
        </section>
      );
    case 'done':
      return (
        <section className="device-transfer" aria-live="polite">
          <p role="status">
            Clés envoyées. Confirmez le code sur le nouvel appareil s’il ne l’est pas encore : il
            sera prêt aussitôt. Un email vous confirme l’ajout.
          </p>
          <button
            type="button"
            className="button-ghost"
            onClick={() => {
              setStep({ name: 'closed' });
            }}
          >
            Fermer
          </button>
        </section>
      );
    case 'failed':
      return (
        <section className="device-transfer" aria-live="polite">
          <p className="auth-form__message auth-form__message--error" role="alert">
            {step.message}
          </p>
          <button
            type="button"
            className="button-ghost"
            onClick={() => {
              abandon(null);
            }}
          >
            Fermer
          </button>
        </section>
      );
  }
}
