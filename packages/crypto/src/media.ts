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
 *   « lueur/media/v1|<itemId>|<revision>|<rôle> »
 * avec le rôle `photo`, `video` (fichier principal d'un item vidéo, ADR 0037)
 * ou `thumbnail`.
 * Pourquoi : le chiffré est lié à son item, à sa révision et à son rôle. Un
 * serveur ne peut ni échanger les fichiers de deux cases, ni présenter la
 * miniature à la place de la photo, ni l'ancienne version d'une photo
 * remplacée à la place de la nouvelle : le déchiffrement échouerait.
 *
 * Pourquoi pas `secretstream` : absent de la version mobile de libsodium ; une
 * photo redimensionnée tient largement en mémoire (décision validée, ADR 0007),
 * une vidéo courte de 50 Mio aussi (ADR 0037, D1). Un découpage maison en
 * blocs AEAD serait une construction cryptographique maison (règle 2) : il est
 * exclu ; un futur format v2 en flux utiliserait `secretstream`.
 *
 * Documentation libsodium :
 * - XChaCha20-Poly1305 :
 *   https://doc.libsodium.org/secret-key_cryptography/aead/chacha20-poly1305/xchacha20-poly1305_construction
 * - aléa (clé, nonce) : https://doc.libsodium.org/generating_random_data
 * - BLAKE2b : https://doc.libsodium.org/hashing/generic_hashing
 */
import { assertCanonicalUuid, assertLength, assertRevision, concatBytes } from './bytes';
import {
  AEAD_KEY_BYTES,
  AEAD_NONCE_BYTES,
  AEAD_TAG_BYTES,
  DOMAIN,
  HASH_BYTES,
  MAX_MEDIA_BYTES,
  MAX_VIDEO_BYTES,
  MEDIA_FORMAT_VERSION,
} from './constants';
import { CryptoError, guardRandom, guardSodium } from './errors';
import type { SodiumBackend } from './sodium/sodium-backend';

/**
 * Fichier d'un item, tel que l'application le désigne (chemin de stockage,
 * route d'envoi) : `photo` est le fichier principal, photo OU vidéo (nom
 * historique, gardé pour ne changer ni les chemins ni les routes, ADR 0037),
 * `thumbnail` sa miniature.
 */
export type MediaPart = 'photo' | 'thumbnail';

/** Fichiers acceptés, vérifiés à l'exécution (l'appelant peut être du JavaScript). */
const MEDIA_PARTS: readonly MediaPart[] = ['photo', 'thumbnail'];

/**
 * Rôle cryptographique d'un fichier, lié au chiffré par les données
 * associées : le fichier principal d'un item vidéo a le rôle `video`.
 * Pourquoi un rôle distinct : séparation de domaine, un chiffré de vidéo ne
 * se déchiffre jamais comme une photo, et inversement.
 */
export type MediaRole = 'photo' | 'video' | 'thumbnail';

/** Rôles acceptés, vérifiés à l'exécution. */
const MEDIA_ROLES: readonly MediaRole[] = ['photo', 'video', 'thumbnail'];

/** Taille de l'en-tête d'une enveloppe : version + nonce. */
const ENVELOPE_HEADER_BYTES = 1 + AEAD_NONCE_BYTES;

/**
 * Taille maximale d'une enveloppe de photo ou de miniature (y compris la
 * miniature d'une vidéo) : en-tête + 25 Mio + étiquette = 26 214 441 octets.
 * Même valeur que la borne par type de la base
 * (`private.item_media_sizes_are_valid`).
 */
export const MAX_MEDIA_ENVELOPE_BYTES = ENVELOPE_HEADER_BYTES + MAX_MEDIA_BYTES + AEAD_TAG_BYTES;

/**
 * Taille maximale d'une enveloppe de vidéo : en-tête + 50 Mio + étiquette =
 * 52 428 841 octets (ADR 0037). Même valeur que le domaine
 * `public.media_envelope_size` et la limite du compartiment `item-media`.
 */
export const MAX_VIDEO_ENVELOPE_BYTES = ENVELOPE_HEADER_BYTES + MAX_VIDEO_BYTES + AEAD_TAG_BYTES;

/**
 * Taille maximale d'un fichier en clair selon son rôle.
 *
 * @param role - Rôle validé.
 * @returns 50 Mio pour une vidéo, 25 Mio sinon.
 */
function maxPlaintextBytes(role: MediaRole): number {
  return role === 'video' ? MAX_VIDEO_BYTES : MAX_MEDIA_BYTES;
}

/**
 * Taille maximale d'une enveloppe selon son rôle.
 *
 * @param role - Rôle du fichier.
 * @returns La borne en octets.
 * @example
 * ```ts
 * maxEnvelopeBytes('video'); // 52 428 841
 * ```
 */
export function maxEnvelopeBytes(role: MediaRole): number {
  return role === 'video' ? MAX_VIDEO_ENVELOPE_BYTES : MAX_MEDIA_ENVELOPE_BYTES;
}

/**
 * Indique si une valeur désigne un rôle cryptographique connu.
 *
 * @param value - Valeur à tester.
 * @returns `true` pour `photo`, `video` ou `thumbnail`.
 */
function isMediaRole(value: unknown): value is MediaRole {
  return MEDIA_ROLES.includes(value as MediaRole);
}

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
  /** Rôle du fichier : photo, vidéo ou miniature (lié au chiffré). */
  readonly part: MediaRole;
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
  if (!isMediaRole(context.part)) {
    throw new CryptoError('INVALID_INPUT', 'Rôle de média inconnu.');
  }
  assertLength(context.contentKey, AEAD_KEY_BYTES, 'Clé de contenu');
  // Chaîne uniquement ASCII : même encodage UTF-8 sur web et mobile.
  return `${DOMAIN.media}|${context.itemId}|${String(context.revision)}|${context.part}`;
}

/**
 * Chiffre une photo, une vidéo ou une miniature.
 *
 * L'appelant a déjà retiré les métadonnées (EXIF d'une image, boîtes d'une
 * vidéo, ADR 0037) : cette fonction chiffre des octets, sans les interpréter.
 *
 * @param sodium - Implémentation libsodium de la plateforme.
 * @param plaintext - Octets du fichier : 50 Mio au plus pour une vidéo,
 *   25 Mio sinon.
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
  // Le rôle est validé (données associées) avant de servir à choisir la borne.
  const additionalData = mediaAdditionalData(context);
  if (!(plaintext instanceof Uint8Array) || plaintext.length > maxPlaintextBytes(context.part)) {
    throw new CryptoError('INVALID_INPUT', 'Média absent ou trop volumineux.');
  }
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
 * Déchiffre et authentifie une photo, une vidéo ou une miniature.
 *
 * @param sodium - Implémentation libsodium de la plateforme.
 * @param envelope - Enveloppe chiffrée (format v1).
 * @param context - Item, rôle et clé de contenu attendus.
 * @returns Les octets du média en clair (image ou vidéo).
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
    envelope.length > maxEnvelopeBytes(context.part)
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
