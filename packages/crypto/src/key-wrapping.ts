/**
 * Enveloppement de la clé de contenu d'un item pour chaque destinataire
 * (specs, section 4, étape 4 : « la clé de la photo est enveloppée pour chaque
 * destinataire avec sa clé publique (sealed box), ainsi que pour l'expéditeur »).
 *
 * Construction : `crypto_box_seal` (clé X25519 éphémère + XSalsa20-Poly1305).
 * Seul le détenteur de la clé privée du destinataire peut récupérer la clé.
 *
 * Limite assumée de la « sealed box » : elle n'authentifie pas l'expéditeur.
 * C'est la signature Ed25519 de l'item (`signature.ts`), qui couvre chaque
 * clé enveloppée, qui garantit qui a envoyé quoi.
 *
 * Documentation : https://doc.libsodium.org/public-key_cryptography/sealed_boxes
 */
import { assertLength } from './bytes';
import {
  AEAD_KEY_BYTES,
  BOX_PRIVATE_KEY_BYTES,
  BOX_PUBLIC_KEY_BYTES,
  SEALED_BOX_OVERHEAD_BYTES,
} from './constants';
import { CryptoError, guardSodium } from './errors';
import type { SodiumBackend, SodiumKeyPair } from './sodium/sodium-backend';

/** Taille d'une clé de contenu enveloppée : 32 + 48 = 80 octets. */
export const WRAPPED_KEY_BYTES = AEAD_KEY_BYTES + SEALED_BOX_OVERHEAD_BYTES;

/**
 * Enveloppe une clé de contenu pour un destinataire.
 *
 * @param sodium - Implémentation libsodium de la plateforme.
 * @param contentKey - Clé de contenu de l'item (32 octets).
 * @param recipientEncryptionPublicKey - Clé publique X25519 du destinataire,
 *   dont l'empreinte devrait avoir été vérifiée (étape 4).
 * @returns La clé enveloppée (80 octets), à stocker dans `item_keys`.
 * @throws {CryptoError} `INVALID_INPUT` si une clé n'a pas la bonne taille ;
 *   `OPERATION_FAILED` en cas d'échec inattendu de libsodium.
 */
export function wrapContentKey(
  sodium: SodiumBackend,
  contentKey: Uint8Array,
  recipientEncryptionPublicKey: Uint8Array,
): Uint8Array {
  assertLength(contentKey, AEAD_KEY_BYTES, 'Clé de contenu');
  assertLength(recipientEncryptionPublicKey, BOX_PUBLIC_KEY_BYTES, 'Clé publique du destinataire');
  // crypto_box_seal : une paire éphémère est générée, utilisée une seule fois
  // puis oubliée ; sa clé publique est placée en tête du résultat.
  return guardSodium(
    () => sodium.boxSeal(contentKey, recipientEncryptionPublicKey),
    'Échec de l’enveloppement de la clé.',
  );
}

/**
 * Récupère une clé de contenu enveloppée pour soi.
 *
 * @param sodium - Implémentation libsodium de la plateforme.
 * @param wrappedKey - Clé enveloppée (80 octets).
 * @param recipientEncryptionKeyPair - Paire X25519 du destinataire.
 * @returns La clé de contenu (32 octets). L'appelant l'efface après usage.
 * @throws {CryptoError} `DECRYPTION_FAILED` si la clé enveloppée est altérée ou
 *   destinée à quelqu'un d'autre ; `INVALID_INPUT` si une clé est mal formée.
 */
export function unwrapContentKey(
  sodium: SodiumBackend,
  wrappedKey: Uint8Array,
  recipientEncryptionKeyPair: SodiumKeyPair,
): Uint8Array {
  assertLength(recipientEncryptionKeyPair.publicKey, BOX_PUBLIC_KEY_BYTES, 'Clé publique');
  assertLength(recipientEncryptionKeyPair.privateKey, BOX_PRIVATE_KEY_BYTES, 'Clé privée');
  if (!(wrappedKey instanceof Uint8Array) || wrappedKey.length !== WRAPPED_KEY_BYTES) {
    throw new CryptoError('DECRYPTION_FAILED', 'Clé enveloppée invalide.');
  }
  let contentKey: Uint8Array;
  try {
    // crypto_box_seal_open : vérifie l'étiquette Poly1305 avant de rendre la clé.
    contentKey = sodium.boxSealOpen(
      wrappedKey,
      recipientEncryptionKeyPair.publicKey,
      recipientEncryptionKeyPair.privateKey,
    );
  } catch {
    throw new CryptoError('DECRYPTION_FAILED', 'Impossible d’ouvrir la clé enveloppée.');
  }
  // Défense en profondeur : une sealed box valide mais de mauvaise taille ne
  // peut pas être une clé de contenu de Lueur.
  if (contentKey.length !== AEAD_KEY_BYTES) {
    sodium.wipe(contentKey);
    throw new CryptoError('DECRYPTION_FAILED', 'Impossible d’ouvrir la clé enveloppée.');
  }
  return contentKey;
}
