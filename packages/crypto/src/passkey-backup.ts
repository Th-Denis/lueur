/**
 * Sauvegarde des clés par passkey (ADR 0032) : les mêmes clés privées que la
 * sauvegarde par phrase (ADR 0007), chiffrées avec une clé tirée de
 * l'extension WebAuthn « PRF » d'une passkey.
 *
 * Principe :
 * - l'authentificateur (trousseau iCloud, gestionnaire Google…) calcule, sur
 *   l'appareil, une sortie PRF de 32 octets à partir d'une entrée fixe
 *   (`passkeyPrfInput`) et d'un secret propre à la passkey, qui ne quitte
 *   jamais l'authentificateur ;
 * - cette sortie est un secret de haute entropie : une seule dérivation
 *   BLAKE2b à clé suffit (pas d'Argon2id, réservé aux secrets humains) ;
 * - la clé dérivée chiffre les clés privées (XChaCha20-Poly1305, comme la
 *   sauvegarde par phrase) ; le serveur ne garde que l'enveloppe chiffrée.
 *
 * Données associées : compte ET identifiant de la passkey. Une enveloppe ne
 * peut donc être ni présentée pour un autre compte, ni échangée avec celle
 * d'une autre passkey du même compte.
 *
 * Règle 1 : la sortie PRF, la clé dérivée et les clés privées en clair ne
 * quittent jamais l'appareil ; la clé dérivée et le clair sont effacés ici,
 * la sortie PRF par l'appelant.
 */
import { assertCanonicalUuid, concatBytes, utf8 } from './bytes';
import {
  AEAD_KEY_BYTES,
  AEAD_NONCE_BYTES,
  AEAD_TAG_BYTES,
  BOX_PRIVATE_KEY_BYTES,
  BOX_PUBLIC_KEY_BYTES,
  DOMAIN,
  SIGN_PRIVATE_KEY_BYTES,
  SIGN_PUBLIC_KEY_BYTES,
} from './constants';
import { CryptoError, guardRandom, guardSodium } from './errors';
import { assertKeyPairsConsistent, assertUserKeyPairs, type UserKeyPairs } from './keys';
import type { SodiumBackend } from './sodium/sodium-backend';

/** Version du format de l'enveloppe par passkey. */
export const PASSKEY_BACKUP_FORMAT_VERSION = 1;

/** Taille de la sortie PRF attendue (WebAuthn : 32 octets). */
export const PASSKEY_PRF_OUTPUT_BYTES = 32;

/** Taille du clair : clé publique et privée de chiffrement, privée de signature. */
const PLAINTEXT_BYTES = BOX_PUBLIC_KEY_BYTES + BOX_PRIVATE_KEY_BYTES + SIGN_PRIVATE_KEY_BYTES;

/** Taille exacte d'une enveloppe v1 : version + nonce + clair + étiquette. */
export const PASSKEY_BACKUP_ENVELOPE_BYTES =
  1 + AEAD_NONCE_BYTES + PLAINTEXT_BYTES + AEAD_TAG_BYTES;

/**
 * Identifiant de passkey en base64url, tel que renvoyé par WebAuthn
 * (`rawId`) : 16 à 1023 octets, soit 22 à 1364 caractères.
 */
const CREDENTIAL_ID_PATTERN = /^[A-Za-z0-9_-]{22,1364}$/;

/**
 * Entrée PRF fixe, la même pour toutes les passkeys de Lueur. L'unicité de
 * la sortie vient du secret propre à chaque passkey ; l'étiquette de domaine
 * évite toute confusion avec un autre usage du PRF.
 *
 * @returns Les octets à passer à `extensions.prf.eval.first`.
 * @example
 * ```ts
 * navigator.credentials.get({ publicKey: { ..., extensions: { prf: { eval: { first: passkeyPrfInput() } } } } });
 * ```
 */
export function passkeyPrfInput(): Uint8Array {
  return utf8(DOMAIN.passkeyPrf);
}

/**
 * Vérifie un identifiant de passkey (base64url).
 *
 * @param credentialId - Identifiant à vérifier.
 * @throws {CryptoError} `INVALID_INPUT` si ce n'est pas un identifiant valide.
 */
function assertCredentialId(credentialId: string): void {
  if (typeof credentialId !== 'string' || !CREDENTIAL_ID_PATTERN.test(credentialId)) {
    throw new CryptoError('INVALID_INPUT', 'Identifiant de passkey invalide.');
  }
}

/**
 * Données associées : domaine, compte, passkey.
 *
 * @param userId - Compte (UUID canonique).
 * @param credentialId - Passkey (base64url).
 * @returns La chaîne ASCII authentifiée.
 * @throws {CryptoError} `INVALID_INPUT` si un identifiant est invalide.
 */
function additionalData(userId: string, credentialId: string): string {
  assertCanonicalUuid(userId, 'Identifiant d’utilisateur');
  assertCredentialId(credentialId);
  return `${DOMAIN.passkeyBackup}|${userId}|${credentialId}`;
}

/**
 * Dérive la clé de chiffrement de la sortie PRF.
 *
 * Pourquoi BLAKE2b à clé et non Argon2id : la sortie PRF a 256 bits
 * d'entropie, un ralentissement n'apporte rien ; la dérivation la lie au
 * domaine, au compte et à la passkey.
 *
 * @param sodium - Implémentation libsodium.
 * @param prfOutput - Sortie PRF (32 octets).
 * @param context - Données associées (domaine, compte, passkey).
 * @returns La clé AEAD (32 octets), à effacer après usage.
 * @throws {CryptoError} `INVALID_INPUT` si la sortie PRF n'a pas 32 octets.
 */
function deriveKey(sodium: SodiumBackend, prfOutput: Uint8Array, context: string): Uint8Array {
  if (!(prfOutput instanceof Uint8Array) || prfOutput.length !== PASSKEY_PRF_OUTPUT_BYTES) {
    throw new CryptoError('INVALID_INPUT', 'Sortie PRF de la passkey invalide.');
  }
  // crypto_generichash (BLAKE2b) avec la sortie PRF comme clé.
  return guardSodium(
    () => sodium.genericHash(AEAD_KEY_BYTES, utf8(context), prfOutput),
    'Échec de la dérivation de la clé de passkey.',
  );
}

/** Paramètres de `createPasskeyKeyBackup`. */
export interface CreatePasskeyKeyBackupInput {
  /** Paires de clés à sauvegarder. */
  readonly keys: UserKeyPairs;
  /** Sortie PRF de la passkey (32 octets), effacée par l'appelant ensuite. */
  readonly prfOutput: Uint8Array;
  /** Compte propriétaire. */
  readonly userId: string;
  /** Identifiant de la passkey (base64url de `rawId`). */
  readonly credentialId: string;
}

/**
 * Chiffre les clés privées avec la passkey, pour les confier au serveur.
 *
 * @param sodium - Implémentation libsodium.
 * @param input - Voir `CreatePasskeyKeyBackupInput`.
 * @returns L'enveloppe chiffrée (`PASSKEY_BACKUP_ENVELOPE_BYTES` octets).
 * @throws {CryptoError} `INVALID_INPUT` (entrée invalide), ou une erreur de
 *   tirage ou de chiffrement.
 */
export function createPasskeyKeyBackup(
  sodium: SodiumBackend,
  input: CreatePasskeyKeyBackupInput,
): Uint8Array {
  assertUserKeyPairs(input.keys);
  const context = additionalData(input.userId, input.credentialId);
  const key = deriveKey(sodium, input.prfOutput, context);
  const plaintext = concatBytes(
    input.keys.encryption.publicKey,
    input.keys.encryption.privateKey,
    input.keys.signing.privateKey,
  );
  try {
    const nonce = guardRandom(() => sodium.randomBytes(AEAD_NONCE_BYTES));
    // crypto_aead_xchacha20poly1305_ietf_encrypt : chiffre et authentifie.
    const ciphertext = guardSodium(
      () => sodium.aeadEncrypt(plaintext, context, nonce, key),
      'Échec du chiffrement de la sauvegarde par passkey.',
    );
    return concatBytes(Uint8Array.of(PASSKEY_BACKUP_FORMAT_VERSION), nonce, ciphertext);
  } finally {
    // Clé dérivée et copie en clair des clés privées effacées.
    sodium.wipe(key);
    sodium.wipe(plaintext);
  }
}

/** Paramètres de `restorePasskeyKeyBackup`. */
export interface RestorePasskeyKeyBackupInput {
  /** Enveloppe remise par le serveur. */
  readonly envelope: Uint8Array;
  /** Sortie PRF de la passkey utilisée (32 octets). */
  readonly prfOutput: Uint8Array;
  /** Compte attendu (celui de la session, jamais une valeur du serveur). */
  readonly userId: string;
  /** Identifiant de la passkey réellement utilisée (rendu par WebAuthn). */
  readonly credentialId: string;
}

/**
 * Déchiffre les clés privées avec la passkey.
 *
 * @param sodium - Implémentation libsodium.
 * @param input - Voir `RestorePasskeyKeyBackupInput`.
 * @returns Les paires de clés ; l'appelant efface les clés privées après usage.
 * @throws {CryptoError} `DECRYPTION_FAILED` si l'enveloppe est invalide, d'une
 *   autre passkey ou d'un autre compte ; `UNSUPPORTED_FORMAT_VERSION` pour un
 *   format inconnu ; `INVALID_INPUT` pour une entrée invalide.
 */
export function restorePasskeyKeyBackup(
  sodium: SodiumBackend,
  input: RestorePasskeyKeyBackupInput,
): UserKeyPairs {
  const context = additionalData(input.userId, input.credentialId);
  const { envelope } = input;
  if (!(envelope instanceof Uint8Array) || envelope.length !== PASSKEY_BACKUP_ENVELOPE_BYTES) {
    throw new CryptoError('DECRYPTION_FAILED', 'Sauvegarde par passkey invalide.');
  }
  if (envelope[0] !== PASSKEY_BACKUP_FORMAT_VERSION) {
    throw new CryptoError('UNSUPPORTED_FORMAT_VERSION', 'Format de sauvegarde inconnu.');
  }
  const key = deriveKey(sodium, input.prfOutput, context);
  let plaintext: Uint8Array;
  try {
    // crypto_aead_xchacha20poly1305_ietf_decrypt : une autre passkey ou un
    // autre compte donnent une autre clé, donc une étiquette invalide.
    plaintext = sodium.aeadDecrypt(
      envelope.subarray(1 + AEAD_NONCE_BYTES),
      context,
      envelope.subarray(1, 1 + AEAD_NONCE_BYTES),
      key,
    );
  } catch {
    throw new CryptoError('DECRYPTION_FAILED', 'Passkey ou sauvegarde incorrecte.');
  } finally {
    sodium.wipe(key);
  }
  // slice : copies indépendantes, le clair est effacé ensuite.
  const signingPrivateKey = plaintext.slice(BOX_PUBLIC_KEY_BYTES + BOX_PRIVATE_KEY_BYTES);
  const keys: UserKeyPairs = {
    encryption: {
      publicKey: plaintext.slice(0, BOX_PUBLIC_KEY_BYTES),
      privateKey: plaintext.slice(
        BOX_PUBLIC_KEY_BYTES,
        BOX_PUBLIC_KEY_BYTES + BOX_PRIVATE_KEY_BYTES,
      ),
    },
    signing: {
      // La clé privée Ed25519 de libsodium se termine par la clé publique.
      publicKey: signingPrivateKey.slice(SIGN_PRIVATE_KEY_BYTES - SIGN_PUBLIC_KEY_BYTES),
      privateKey: signingPrivateKey,
    },
  };
  sodium.wipe(plaintext);
  // Clés publiques recontrôlées depuis les clés privées (relecture de
  // sécurité de l'ADR 0047, PR B, N5) ; clés privées effacées sinon.
  try {
    assertKeyPairsConsistent(sodium, keys);
  } catch (error) {
    sodium.wipe(keys.encryption.privateKey);
    sodium.wipe(keys.signing.privateKey);
    throw error;
  }
  return keys;
}
