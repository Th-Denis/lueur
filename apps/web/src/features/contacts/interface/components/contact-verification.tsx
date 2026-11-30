'use client';

/**
 * Vérification des clés des contacts dans le navigateur (étape 4c, ADR 0013).
 *
 * - `useContactVerification` : charge les clés du COFFRE LOCAL, garde
 *   seulement les clés publiques (les clés privées sont effacées aussitôt) et
 *   calcule l'état de chaque contact en revérifiant sa signature
 *   (`evaluateVerification`). Le serveur ne dit jamais « vérifié ». Depuis
 *   5c-1, l'état est confronté aux clés épinglées sur cet appareil
 *   (`key-pins.ts`) : une vérification effacée ou une clé changée en silence
 *   donne `changed`. Depuis 7a (relecture de sécurité, N1 ; ADR 0019,
 *   Conséquences), le résultat est étiqueté par la liste de contacts pour
 *   laquelle il a été calculé : une nouvelle liste rend `loading` jusqu'au
 *   nouveau calcul. Le hook sert aussi à l'éditeur de calendrier (5c-1) et à
 *   la confiance dans les expéditeurs de calendriers reçus
 *   (`calendars/interface/components/received-trust.ts`).
 * - `signContactVerification` : relit la clé privée de signature dans le
 *   coffre au moment de confirmer, signe, puis l'efface.
 * - `SafetyNumberCheck` : affiche le numéro de sécurité à comparer en personne
 *   et la confirmation.
 *
 * Règle 1 : aucune clé privée ne quitte le navigateur ; l'action serveur ne
 * reçoit qu'une signature. Rien n'est journalisé.
 */
import { bytesToBase64Url } from '@lueur/core';
import { loadLueurCrypto, type LueurCrypto, type UserPublicKeys } from '@lueur/crypto';
import { openBrowserKeyVault } from '@lueur/crypto/web';
import { useEffect, useState, type ReactNode } from 'react';

import type { ContactKeySet } from '../../application/ports';
import { applyKeyPin, createKeyPinStore, type KeyPinStore } from '../key-pins';
import {
  decodeContactKeys,
  evaluateVerification,
  formatSafetyNumber,
  type VerifiableContact,
  type VerificationStatus,
} from '../verification-status';

/** État du calcul des vérifications. */
export type VerificationView =
  | { readonly state: 'loading' }
  /** Clés absentes du coffre de ce navigateur, ou coffre illisible. */
  | { readonly state: 'unavailable' }
  | {
      readonly state: 'ready';
      readonly crypto: LueurCrypto;
      /** Clés publiques du propriétaire, lues dans le coffre local. */
      readonly ownerKeys: UserPublicKeys;
      /** État de chaque contact, par identifiant de compte. */
      readonly statuses: ReadonlyMap<string, VerificationStatus>;
    };

/**
 * Lit les clés publiques du propriétaire dans le coffre local.
 *
 * Pourquoi effacer les clés privées tout de suite : l'affichage n'en a pas
 * besoin ; elles ne sont relues qu'au moment de signer.
 *
 * @param crypto - API cryptographique.
 * @param ownerId - Compte de la session.
 * @returns Les clés publiques, ou `null` si le coffre n'a pas de clés actives.
 * @throws {CryptoError} erreurs du coffre local (`DECRYPTION_FAILED`,
 *   `OPERATION_FAILED`, `INVALID_INPUT`), traitées par l'appelant comme
 *   « vérification indisponible ».
 */
async function loadOwnerPublicKeys(
  crypto: LueurCrypto,
  ownerId: string,
): Promise<UserPublicKeys | null> {
  const vault = await openBrowserKeyVault();
  const keys = await vault.load(ownerId);
  if (keys === null) {
    return null;
  }
  const publicKeys = crypto.getPublicKeys(keys);
  crypto.wipe(keys.signing.privateKey);
  crypto.wipe(keys.encryption.privateKey);
  return publicKeys;
}

/**
 * Épingles des clés des contacts sur le `localStorage` de ce navigateur, ou
 * en mémoire seulement s'il est inaccessible.
 *
 * @param ownerId - Compte de la session.
 * @returns Le magasin des épingles.
 */
function browserKeyPinStore(ownerId: string): KeyPinStore {
  try {
    return createKeyPinStore(window.localStorage, ownerId);
  } catch {
    return createKeyPinStore(null, ownerId);
  }
}

/** État « en cours », partagé : un objet stable n'invalide pas les mémos des appelants. */
const LOADING_VIEW: VerificationView = { state: 'loading' };

/**
 * Calcule l'état de vérification des contacts, dans le navigateur.
 *
 * @param ownerId - Compte de la session (identifiant, pas un secret).
 * @param contacts - Contacts transmis par le serveur (liste stable entre deux
 *   rendus : une nouvelle liste relance le calcul et rend `loading` d'ici là).
 * @returns L'état du calcul, toujours celui de CETTE liste.
 * @example
 * ```tsx
 * const view = useContactVerification(userId, contacts);
 * ```
 */
export function useContactVerification(
  ownerId: string,
  contacts: readonly VerifiableContact[],
): VerificationView {
  // Résultat ÉTIQUETÉ par la liste et le compte pour lesquels il a été
  // calculé (relecture 7a, N1) : quand le serveur transmet une nouvelle liste
  // (rafraîchissement, navigation), l'ancien résultat ne doit jamais être
  // associé aux NOUVELLES clés. Tant que le nouveau calcul n'est pas fini,
  // l'état redevient `loading` : une clé substituée ne passe pas le contrôle
  // d'épinglage par décalage.
  const [computed, setComputed] = useState<{
    readonly view: VerificationView;
    readonly ownerId: string;
    readonly contacts: readonly VerifiableContact[];
  } | null>(null);

  useEffect(() => {
    // Ignore un résultat arrivé après le démontage ou une nouvelle liste.
    // Objet plutôt que variable : l'analyse de flux ne voit pas la
    // modification faite par la fonction de nettoyage.
    const run = { cancelled: false };
    void (async () => {
      try {
        const crypto = await loadLueurCrypto();
        const ownerKeys = await loadOwnerPublicKeys(crypto, ownerId);
        if (run.cancelled) {
          return;
        }
        if (ownerKeys === null) {
          setComputed({ view: { state: 'unavailable' }, ownerId, contacts });
          return;
        }
        const statuses = new Map<string, VerificationStatus>();
        // Épingles de cet appareil (relecture 5c-1, B1) : une vérification
        // effacée par le serveur, ou une clé changée en silence, donne
        // `changed` au lieu de « non vérifié ».
        const pins = browserKeyPinStore(ownerId);
        for (const contact of contacts) {
          const pinned = applyKeyPin(
            evaluateVerification(crypto, ownerId, ownerKeys.signingPublicKey, contact),
            contact.keys,
            pins.get(contact.userId),
          );
          if (pinned.pin !== undefined) {
            pins.set(contact.userId, pinned.pin);
          }
          statuses.set(contact.userId, pinned.status);
        }
        setComputed({ view: { state: 'ready', crypto, ownerKeys, statuses }, ownerId, contacts });
      } catch {
        // Coffre ou libsodium indisponible : aucun contact n'apparaît
        // vérifié (échec fermé), sans détail.
        if (!run.cancelled) {
          setComputed({ view: { state: 'unavailable' }, ownerId, contacts });
        }
      }
    })();
    return () => {
      run.cancelled = true;
    };
  }, [ownerId, contacts]);

  if (computed?.ownerId !== ownerId || computed.contacts !== contacts) {
    return LOADING_VIEW;
  }
  return computed.view;
}

/**
 * Signe la vérification des clés actuelles d'un contact avec la clé privée
 * du coffre local, puis l'efface.
 *
 * @param crypto - API cryptographique.
 * @param ownerId - Compte de la session.
 * @param contactId - Compte du contact.
 * @param keys - Jeu de clés actif du contact, tel qu'affiché.
 * @returns La signature en base64url, ou `null` si les clés du coffre ou du
 *   contact sont illisibles.
 * @throws {CryptoError} erreurs du coffre local (`DECRYPTION_FAILED`,
 *   `OPERATION_FAILED`, `INVALID_INPUT`) ; `INVALID_INPUT` si le contact est le
 *   propriétaire lui-même ou si un identifiant est mal formé ;
 *   `OPERATION_FAILED` si libsodium échoue. L'appelant les traite comme un
 *   échec sans détail.
 * @example
 * ```ts
 * const signature = await signContactVerification(crypto, userId, contact.userId, contact.keys);
 * ```
 */
export async function signContactVerification(
  crypto: LueurCrypto,
  ownerId: string,
  contactId: string,
  keys: ContactKeySet,
): Promise<string | null> {
  const publicKeys = decodeContactKeys(keys);
  if (publicKeys === null) {
    return null;
  }
  const vault = await openBrowserKeyVault();
  const ownerKeys = await vault.load(ownerId);
  if (ownerKeys === null) {
    return null;
  }
  try {
    const signature = crypto.signContactVerification(
      { ownerId, contact: { userId: contactId, publicKeys } },
      ownerKeys.signing.privateKey,
    );
    return bytesToBase64Url(signature);
  } finally {
    // Les clés restent dans le coffre : la copie en mémoire n'est plus utile.
    crypto.wipe(ownerKeys.signing.privateKey);
    crypto.wipe(ownerKeys.encryption.privateKey);
  }
}

/** Propriétés de `SafetyNumberCheck`. */
export interface SafetyNumberCheckProps {
  /** Pseudo du contact. */
  readonly pseudo: string;
  /** Lignes du numéro de sécurité (voir `formatSafetyNumber`). */
  readonly safetyNumber: readonly string[];
  /** Désactive les boutons pendant une action. */
  readonly pending: boolean;
  /** Confirmation : les numéros sont identiques. */
  readonly onConfirm: () => void;
  /** Abandon. */
  readonly onCancel: () => void;
}

/**
 * Calcule les lignes du numéro de sécurité d'un contact.
 *
 * @param crypto - API cryptographique.
 * @param ownerId - Compte de la session.
 * @param ownerKeys - Clés publiques du propriétaire (coffre local).
 * @param contactId - Compte du contact.
 * @param keys - Jeu de clés actif du contact.
 * @returns Les lignes à afficher, ou `null` si les clés sont illisibles.
 * @example
 * ```ts
 * const lines = safetyNumberLines(view.crypto, userId, view.ownerKeys, contact.userId, contact.keys);
 * ```
 */
export function safetyNumberLines(
  crypto: LueurCrypto,
  ownerId: string,
  ownerKeys: UserPublicKeys,
  contactId: string,
  keys: ContactKeySet,
): readonly string[] | null {
  const publicKeys = decodeContactKeys(keys);
  if (publicKeys === null) {
    return null;
  }
  try {
    return formatSafetyNumber(
      crypto.computeSafetyNumber(
        { userId: ownerId, publicKeys: ownerKeys },
        { userId: contactId, publicKeys },
      ),
    );
  } catch {
    return null;
  }
}

/**
 * Numéro de sécurité à comparer en personne, et confirmation.
 *
 * Le même numéro s'affiche sur les deux appareils, quel que soit celui qui le
 * calcule : chacun lit le sien, l'autre compare.
 *
 * @param props - Voir `SafetyNumberCheckProps`.
 * @returns Le bloc de comparaison.
 * @example
 * ```tsx
 * <SafetyNumberCheck pseudo="bea" safetyNumber={lines} pending={false} onConfirm={confirm} onCancel={close} />
 * ```
 */
export function SafetyNumberCheck({
  pseudo,
  safetyNumber,
  pending,
  onConfirm,
  onCancel,
}: SafetyNumberCheckProps): ReactNode {
  return (
    <div className="safety-number">
      <p>
        Comparez ce numéro avec celui que {pseudo} voit dans « Mes contacts », en personne ou lors
        d’un appel vidéo. Confirmez seulement s’ils sont identiques.
      </p>
      <p className="safety-number__digits" aria-label={`Numéro de sécurité avec ${pseudo}`}>
        {safetyNumber.map((line, index) => (
          // Index dans la clé : deux lignes identiques restent distinctes.
          <span key={`${String(index)}-${line}`} className="safety-number__line">
            {line}
          </span>
        ))}
      </p>
      <button type="button" disabled={pending} onClick={onConfirm}>
        Les numéros sont identiques
      </button>{' '}
      <button type="button" disabled={pending} onClick={onCancel}>
        Annuler
      </button>
    </div>
  );
}
