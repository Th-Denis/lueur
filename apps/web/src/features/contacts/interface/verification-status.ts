/**
 * État de vérification d'un contact, calculé DANS LE NAVIGATEUR (étape 4c,
 * ADR 0013).
 *
 * Le serveur transmet le jeu de clés actif du contact et la signature
 * enregistrée ; il ne dit jamais « vérifié ». Ce module revérifie la signature
 * avec la clé publique de signature du COFFRE LOCAL : un serveur malveillant
 * qui substituerait une clé publique, ou réécrirait la vérification, ne peut
 * pas produire une signature valide sans la clé privée du propriétaire. Le
 * contact apparaît alors « à revérifier ».
 *
 * Fonctions pures (aucun accès au coffre ni au réseau) : testées avec la vraie
 * implémentation libsodium.
 */
import { base64UrlToBytes } from '@lueur/core';
import type { LueurCrypto, UserPublicKeys } from '@lueur/crypto';

import type { ContactKeySet, StoredContactVerification } from '../application/ports';

/**
 * État affiché pour un contact :
 * - `verified` : signature valide pour exactement les clés actuelles ;
 * - `unverified` : jamais vérifié ;
 * - `changed` : une vérification existe, mais ne vaut pas pour les clés
 *   actuelles (le contact a changé de clés, les vôtres ont changé, ou la
 *   donnée a été altérée) : alerte, à revérifier ;
 * - `unavailable` : clés du contact illisibles, aucune vérification possible.
 */
export type VerificationStatus = 'verified' | 'unverified' | 'changed' | 'unavailable';

/** Données d'un contact utiles à la vérification. */
export interface VerifiableContact {
  /** Identifiant du compte du contact. */
  readonly userId: string;
  /** Jeu de clés actif, ou `null`. */
  readonly keys: ContactKeySet | null;
  /** Vérification enregistrée, ou `null`. */
  readonly verification: StoredContactVerification | null;
}

/**
 * Décode le jeu de clés d'un contact reçu en base64url.
 *
 * @param keys - Jeu de clés transmis par le serveur.
 * @returns Les clés publiques, ou `null` si une valeur est mal formée.
 * @example
 * ```ts
 * const publicKeys = decodeContactKeys(contact.keys);
 * ```
 */
export function decodeContactKeys(keys: ContactKeySet): UserPublicKeys | null {
  const encryptionPublicKey = base64UrlToBytes(keys.encryptionPublicKey);
  const signingPublicKey = base64UrlToBytes(keys.signingPublicKey);
  // 32 octets : taille des clés publiques X25519 et Ed25519. Les clés viennent
  // du serveur : une forme inattendue rend la vérification impossible
  // (`unavailable`) au lieu de lever une exception.
  if (encryptionPublicKey?.length !== 32 || signingPublicKey?.length !== 32) {
    return null;
  }
  return { encryptionPublicKey, signingPublicKey };
}

/**
 * Calcule l'état de vérification d'un contact.
 *
 * @param crypto - API cryptographique de Lueur.
 * @param ownerId - Compte de la session (le propriétaire).
 * @param ownerSigningPublicKey - Clé publique Ed25519 du propriétaire, lue
 *   dans le coffre local (JAMAIS une valeur reçue du serveur).
 * @param contact - Contact transmis par le serveur.
 * @returns L'état à afficher. Toute donnée inattendue donne `changed` ou
 *   `unavailable`, jamais `verified` (échec fermé).
 * @example
 * ```ts
 * const status = evaluateVerification(crypto, userId, localKeys.signing.publicKey, contact);
 * ```
 */
export function evaluateVerification(
  crypto: LueurCrypto,
  ownerId: string,
  ownerSigningPublicKey: Uint8Array,
  contact: VerifiableContact,
): VerificationStatus {
  const publicKeys = contact.keys === null ? null : decodeContactKeys(contact.keys);
  if (contact.keys === null || publicKeys === null) {
    return 'unavailable';
  }
  if (contact.verification === null) {
    return 'unverified';
  }
  // Une vérification d'un autre jeu (rotation du contact) n'est plus valable.
  if (contact.verification.keyId !== contact.keys.keyId) {
    return 'changed';
  }
  // Revérification de la signature sur les clés ACTUELLES : ne lève jamais
  // pour une signature reçue, renvoie `false` pour toute forme inattendue.
  const valid = crypto.verifyContactVerification(
    { ownerId, contact: { userId: contact.userId, publicKeys } },
    base64UrlToBytes(contact.verification.signature),
    ownerSigningPublicKey,
  );
  return valid ? 'verified' : 'changed';
}

/**
 * Met en forme un numéro de sécurité (12 groupes de 5 chiffres) en lignes de
 * 4 groupes, plus faciles à lire à voix haute.
 *
 * @param groups - Groupes renvoyés par `computeSafetyNumber`.
 * @returns Les lignes à afficher.
 * @example
 * ```ts
 * formatSafetyNumber(groups); // [« 12345 67890 … », …]
 * ```
 */
export function formatSafetyNumber(groups: readonly string[]): readonly string[] {
  const lines: string[] = [];
  for (let index = 0; index < groups.length; index += 4) {
    lines.push(groups.slice(index, index + 4).join(' '));
  }
  return lines;
}
