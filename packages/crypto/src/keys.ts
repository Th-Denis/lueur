/**
 * Paires de clés d'un utilisateur (specs, section 4, « Clés utilisateur »).
 *
 * Rôle : générer sur l'appareil, à l'inscription, une paire X25519 pour
 * recevoir des photos chiffrées et une paire Ed25519 pour signer celles que
 * l'on envoie. Seules les clés publiques sont publiées sur le serveur.
 *
 * Pourquoi deux paires distinctes plutôt qu'une clé Ed25519 convertie en
 * X25519 : séparer les usages est la recommandation de libsodium ; la
 * conversion reste possible mais lie la sécurité des deux usages.
 */
import { assertLength } from './bytes';
import { guardSodium } from './errors';
import {
  BOX_PRIVATE_KEY_BYTES,
  BOX_PUBLIC_KEY_BYTES,
  SIGN_PRIVATE_KEY_BYTES,
  SIGN_PUBLIC_KEY_BYTES,
} from './constants';
import type { SodiumBackend, SodiumKeyPair } from './sodium/sodium-backend';

/** Clés privées et publiques d'un utilisateur. Les clés privées ne quittent jamais l'appareil en clair. */
export interface UserKeyPairs {
  /** Paire X25519 : chiffrement des clés de photos (`crypto_box`). */
  readonly encryption: SodiumKeyPair;
  /** Paire Ed25519 : signature des photos envoyées. */
  readonly signing: SodiumKeyPair;
}

/** Clés publiques d'un utilisateur, telles que publiées sur le serveur (`user_keys`). */
export interface UserPublicKeys {
  /** Clé publique X25519 (32 octets). */
  readonly encryptionPublicKey: Uint8Array;
  /** Clé publique Ed25519 (32 octets). */
  readonly signingPublicKey: Uint8Array;
}

/**
 * Génère les deux paires de clés d'un nouvel utilisateur.
 *
 * @param sodium - Implémentation libsodium de la plateforme.
 * @returns Les paires X25519 et Ed25519, aléatoires.
 * @throws {CryptoError} `OPERATION_FAILED` en cas d'échec inattendu de libsodium.
 * @example
 * ```ts
 * const crypto = await loadLueurCrypto();
 * const keys = crypto.generateUserKeyPairs();
 * await api.publishPublicKeys(crypto.getPublicKeys(keys));
 * ```
 */
export function generateUserKeyPairs(sodium: SodiumBackend): UserKeyPairs {
  // crypto_box_keypair : clé privée X25519 aléatoire, clé publique dérivée.
  const encryption = guardSodium(() => sodium.boxKeyPair(), 'Échec de la génération des clés.');
  // crypto_sign_keypair : graine Ed25519 aléatoire ; la clé privée de 64
  // octets contient la graine suivie de la clé publique.
  const signing = guardSodium(() => sodium.signKeyPair(), 'Échec de la génération des clés.');
  return { encryption, signing };
}

/**
 * Extrait les clés publiques à publier, en vérifiant leurs tailles.
 *
 * @param keys - Paires de clés de l'utilisateur.
 * @returns Les clés publiques seules.
 * @throws {CryptoError} `INVALID_INPUT` si une clé n'a pas la taille attendue.
 */
export function getPublicKeys(keys: UserKeyPairs): UserPublicKeys {
  assertUserKeyPairs(keys);
  return {
    encryptionPublicKey: keys.encryption.publicKey,
    signingPublicKey: keys.signing.publicKey,
  };
}

/**
 * Vérifie les tailles de toutes les clés d'un utilisateur.
 *
 * @param keys - Paires de clés à vérifier.
 * @throws {CryptoError} `INVALID_INPUT` si une clé n'a pas la taille attendue.
 */
export function assertUserKeyPairs(keys: UserKeyPairs): void {
  assertLength(keys.encryption.publicKey, BOX_PUBLIC_KEY_BYTES, 'Clé publique de chiffrement');
  assertLength(keys.encryption.privateKey, BOX_PRIVATE_KEY_BYTES, 'Clé privée de chiffrement');
  assertLength(keys.signing.publicKey, SIGN_PUBLIC_KEY_BYTES, 'Clé publique de signature');
  assertLength(keys.signing.privateKey, SIGN_PRIVATE_KEY_BYTES, 'Clé privée de signature');
}

/**
 * Vérifie les tailles des clés publiques d'un utilisateur.
 *
 * @param keys - Clés publiques à vérifier.
 * @throws {CryptoError} `INVALID_INPUT` si une clé n'a pas la taille attendue.
 */
export function assertUserPublicKeys(keys: UserPublicKeys): void {
  assertLength(keys.encryptionPublicKey, BOX_PUBLIC_KEY_BYTES, 'Clé publique de chiffrement');
  assertLength(keys.signingPublicKey, SIGN_PUBLIC_KEY_BYTES, 'Clé publique de signature');
}
