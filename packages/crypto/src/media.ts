/**
 * Chiffrement des photos et des miniatures (specs, section 4, « Chiffrement
 * d'une photo » ; ADR 0007).
 *
 * Construction : XChaCha20-Poly1305 (AEAD, variante IETF) en un seul bloc,
 * avec une clé aléatoire propre à chaque item (`generateContentKey`) et un
 * nonce aléatoire de 24 octets par chiffrement.
 *
 * Format v1 d'un fichier chiffré (« enveloppe ») :
 *   octet 0      : version du format (1)
 *   octets 1–24  : nonce
 *   octets 25–…  : chiffré suivi de l'étiquette Poly1305 (16 octets)
 *
 * Données associées (authentifiées, non chiffrées) :
 *   « lueur/media/v1|<itemId>|<revision>|<part> »
 * Pourquoi : le chiffré est lié à son item, à sa révision et à son rôle. Un
 * serveur ne peut ni échanger les fichiers de deux cases, ni présenter la
 * miniature à la place de la photo, ni l'ancienne version d'une photo
 * remplacée à la place de la nouvelle : le déchiffrement échouerait.
 *
 * Pourquoi pas `secretstream` : absent de la version mobile de libsodium ; une
 * photo redimensionnée tient largement en mémoire (décision validée, ADR 0007).
 */
import { assertCanonicalUuid, assertLength, assertRevision, concatBytes } from './bytes';
import {
  AEAD_KEY_BYTES,
  AEAD_NONCE_BYTES,
  AEAD_TAG_BYTES,
  DOMAIN,
  HASH_BYTES,
  MAX_MEDIA_BYTES,
  MEDIA_FORMAT_VERSION,
} from './constants';
import { CryptoError, guardRandom, guardSodium } from './errors';
import type { SodiumBackend } from './sodium/sodium-backend';

/** Rôle d'un fichier chiffré au sein d'un item. */
export type MediaPart = 'photo' | 'thumbnail';

/** Rôles acceptés, vérifiés à l'exécution (l'appelant peut être du JavaScript). */
const MEDIA_PARTS: readonly MediaPart[] = ['photo', 'thumbnail'];

/** Taille de l'en-tête d'une enveloppe : version + nonce. */
const ENVELOPE_HEADER_BYTES = 1 + AEAD_NONCE_BYTES;

/** Taille maximale d'une enveloppe : en-tête + 25 Mio + étiquette. */
export const MAX_MEDIA_ENVELOPE_BYTES = ENVELOPE_HEADER_BYTES + MAX_MEDIA_BYTES + AEAD_TAG_BYTES;

/**
 * Indique si une valeur reçue désigne un fichier connu d'un item.
 *
 * @param value - Valeur à tester (peut venir de l'application).
 * @returns `true` pour `photo` ou `thumbnail`.
 */
export function isMediaPart(value: unknown): value is MediaPart {
  return MEDIA_PARTS.includes(value as MediaPart);
}

/** Paramètres communs au chiffrement et au déchiffrement d'un média. */
export interface MediaContext {
  /** Identifiant de l'item (UUID canonique), lié au chiffré. */
  readonly itemId: string;
  /**
   * Révision de l'item (entier de 1 à 2^32 − 1), incrémentée à chaque
   * remplacement de la photo (relecture de sécurité, N3).
   */
  readonly revision: number;
  /** Rôle du fichier : photo complète ou miniature. */
  readonly part: MediaPart;
  /** Clé de contenu de l'item (32 octets), issue de `generateContentKey`. */
  readonly contentKey: Uint8Array;
}

/**
 * Génère la clé de contenu d'un item : 32 octets aléatoires.
 *
 * Une même clé chiffre la photo et sa miniature : c'est sûr, car chaque
 * chiffrement utilise un nonce aléatoire de 192 bits (aucun risque pratique de
 * réutilisation) et des données associées différentes.
 *
 * @param sodium - Implémentation libsodium de la plateforme.
 * @returns Une clé neuve, à envelopper pour chaque destinataire.
 * @throws {CryptoError} `RANDOM_SOURCE_UNAVAILABLE` si le générateur échoue.
 */
export function generateContentKey(sodium: SodiumBackend): Uint8Array {
  // randombytes_buf : générateur aléatoire sécurisé du système.
  return guardRandom(() => sodium.randomBytes(AEAD_KEY_BYTES));
}

/**
 * Construit les données associées d'un média, après validation.
 *
 * @param context - Item et rôle du fichier.
 * @returns La chaîne ASCII authentifiée par l'AEAD.
 * @throws {CryptoError} `INVALID_INPUT` si l'identifiant, le rôle ou la clé est invalide.
 */
function mediaAdditionalData(context: MediaContext): string {
  assertCanonicalUuid(context.itemId, 'Identifiant d’item');
  assertRevision(context.revision);
  if (!isMediaPart(context.part)) {
    throw new CryptoError('INVALID_INPUT', 'Rôle de média inconnu.');
  }
  assertLength(context.contentKey, AEAD_KEY_BYTES, 'Clé de contenu');
  // Chaîne uniquement ASCII : même encodage UTF-8 sur web et mobile.
  return `${DOMAIN.media}|${context.itemId}|${String(context.revision)}|${context.part}`;
}

/**
 * Chiffre une photo ou une miniature.
 *
 * L'appelant a déjà retiré les métadonnées EXIF et redimensionné l'image
 * (étape 5) : cette fonction chiffre des octets, sans les interpréter.
 *
 * @param sodium - Implémentation libsodium de la plateforme.
 * @param plaintext - Octets de l'image, 25 Mio au plus.
 * @param context - Item, rôle et clé de contenu.
 * @returns L'enveloppe chiffrée (format v1), à envoyer dans le Storage.
 * @throws {CryptoError} `INVALID_INPUT` si une entrée est invalide ou trop grande ;
 *   `OPERATION_FAILED` en cas d'échec inattendu de libsodium pendant le
 *   chiffrement.
 */
export function encryptMedia(
  sodium: SodiumBackend,
  plaintext: Uint8Array,
  context: MediaContext,
): Uint8Array {
  if (!(plaintext instanceof Uint8Array) || plaintext.length > MAX_MEDIA_BYTES) {
    throw new CryptoError('INVALID_INPUT', 'Média absent ou supérieur à 25 Mio.');
  }
  const additionalData = mediaAdditionalData(context);
  // Nonce aléatoire de 24 octets : avec XChaCha20, le tirage aléatoire est sûr
  // sans compteur (probabilité de collision négligeable).
  const nonce = guardRandom(() => sodium.randomBytes(AEAD_NONCE_BYTES));
  // crypto_aead_xchacha20poly1305_ietf_encrypt : chiffre et authentifie le
  // média et les données associées ; renvoie chiffré || étiquette.
  const ciphertext = guardSodium(
    () => sodium.aeadEncrypt(plaintext, additionalData, nonce, context.contentKey),
    'Échec du chiffrement du média.',
  );
  // L'octet de version précède le nonce : un futur format sera reconnu avant
  // toute tentative de déchiffrement.
  return concatBytes(Uint8Array.of(MEDIA_FORMAT_VERSION), nonce, ciphertext);
}

/**
 * Déchiffre et authentifie une photo ou une miniature.
 *
 * @param sodium - Implémentation libsodium de la plateforme.
 * @param envelope - Enveloppe chiffrée (format v1).
 * @param context - Item, rôle et clé de contenu attendus.
 * @returns Les octets de l'image.
 * @throws {CryptoError} `UNSUPPORTED_FORMAT_VERSION` si le format est inconnu ;
 *   `DECRYPTION_FAILED` si le fichier est altéré, tronqué, ou appartient à un
 *   autre item ou à un autre rôle ; `INVALID_INPUT` si le contexte est invalide.
 */
export function decryptMedia(
  sodium: SodiumBackend,
  envelope: Uint8Array,
  context: MediaContext,
): Uint8Array {
  const additionalData = mediaAdditionalData(context);
  // Borne haute aussi au déchiffrement : un serveur malveillant ne doit pas
  // pouvoir saturer la mémoire de l'appareil avec un fichier démesuré.
  if (
    !(envelope instanceof Uint8Array) ||
    envelope.length < ENVELOPE_HEADER_BYTES + AEAD_TAG_BYTES ||
    envelope.length > MAX_MEDIA_ENVELOPE_BYTES
  ) {
    throw new CryptoError('DECRYPTION_FAILED', 'Média chiffré invalide.');
  }
  if (envelope[0] !== MEDIA_FORMAT_VERSION) {
    throw new CryptoError('UNSUPPORTED_FORMAT_VERSION', 'Format de média chiffré inconnu.');
  }
  // subarray : vues sans copie sur le nonce et le chiffré.
  const nonce = envelope.subarray(1, ENVELOPE_HEADER_BYTES);
  const ciphertext = envelope.subarray(ENVELOPE_HEADER_BYTES);
  try {
    // crypto_aead_xchacha20poly1305_ietf_decrypt : vérifie l'étiquette avant
    // de renvoyer quoi que ce soit ; aucun octet n'est rendu si elle est fausse.
    return sodium.aeadDecrypt(ciphertext, additionalData, nonce, context.contentKey);
  } catch {
    // Message volontairement unique : ne jamais dire si c'est la clé, le
    // contexte ou le chiffré qui est en cause.
    throw new CryptoError('DECRYPTION_FAILED', 'Impossible de déchiffrer le média.');
  }
}

/**
 * Calcule l'empreinte BLAKE2b-256 d'un fichier chiffré.
 *
 * C'est cette empreinte que l'expéditeur signe (relecture de sécurité, N4) :
 * la miniature peut ainsi être authentifiée sans télécharger la photo, et la
 * photo téléchargée est ensuite comparée à son empreinte signée.
 *
 * @param sodium - Implémentation libsodium de la plateforme.
 * @param envelope - Enveloppe chiffrée.
 * @returns L'empreinte (32 octets).
 * @throws {CryptoError} `INVALID_INPUT` si l'enveloppe n'est pas un tableau
 *   d'octets ; `OPERATION_FAILED` en cas d'échec inattendu de libsodium.
 */
export function hashMediaEnvelope(sodium: SodiumBackend, envelope: Uint8Array): Uint8Array {
  if (!(envelope instanceof Uint8Array)) {
    throw new CryptoError('INVALID_INPUT', 'Média chiffré attendu.');
  }
  // crypto_generichash (BLAKE2b-256), résistant aux collisions.
  return guardSodium(
    () => sodium.genericHash(HASH_BYTES, envelope),
    'Échec du calcul de l’empreinte du média.',
  );
}
