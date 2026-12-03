/**
 * Signature Ed25519 d'un item par son expéditeur, une par destinataire
 * (specs, section 4, étape 5 ; décisions N1, N3 et N4 de la relecture de
 * sécurité, ADR 0007).
 *
 * Ce qui est signé pour chaque destinataire (message canonique, format v1) :
 *   « lueur/item-signature/v1 », puis, chaque champ préfixé de sa longueur :
 *   itemId, révision (4 octets), calendarId, senderId, revealLocal,
 *   mediaType, BLAKE2b-256(fichier principal chiffré, photo ou vidéo),
 *   BLAKE2b-256(miniature chiffrée), recipientId, BLAKE2b-256(clé enveloppée
 *   pour ce destinataire).
 *
 * Pourquoi signer `mediaType` (ADR 0037) : le destinataire choisit le rôle de
 * déchiffrement (`photo` ou `video`) et le plafond de taille d'après ce type
 * signé ; un serveur ne peut donc pas faire passer une vidéo pour une photo,
 * ni l'inverse.
 *
 * Pourquoi une signature par destinataire (N1) : chacun vérifie l'item avec
 * sa seule clé enveloppée, sans jamais voir les autres destinataires ni leurs
 * clés. Le serveur ne peut pas pour autant substituer une clé enveloppée de
 * son choix : elle est couverte par la signature de ce destinataire.
 *
 * Pourquoi la révision (N3) : un remplacement de photo incrémente la révision.
 * Une version plus ancienne, même correctement signée, est refusée par
 * l'application qui retient la dernière révision vue (`openItemMedia`).
 *
 * Pourquoi les empreintes des fichiers (N4) : la miniature est vérifiable sans
 * télécharger la photo, et le message signé reste petit quelle que soit la
 * taille des fichiers.
 *
 * Documentation : https://doc.libsodium.org/public-key_cryptography/public-key_signatures
 */
import {
  assertCanonicalUuid,
  assertLength,
  assertRevision,
  concatBytes,
  lengthPrefixed,
  uint32,
  utf8,
} from './bytes';
import {
  DOMAIN,
  HASH_BYTES,
  SIGN_PRIVATE_KEY_BYTES,
  SIGN_PUBLIC_KEY_BYTES,
  SIGNATURE_BYTES,
} from './constants';
import { CryptoError, guardSodium } from './errors';
import type { SodiumBackend } from './sodium/sodium-backend';

/**
 * Types de média signables (colonne `media_type`) : photo, et vidéo courte
 * depuis l'ADR 0037.
 */
export type SignedMediaType = 'photo' | 'video';

/** Champs d'un item communs à tous ses destinataires (stockés dans `items`). */
export interface ItemSignatureFields {
  /** Identifiant de l'item (UUID canonique). */
  readonly itemId: string;
  /** Révision de l'item (1 à 2^32 − 1), incrémentée à chaque remplacement. */
  readonly revision: number;
  /** Identifiant du calendrier (UUID canonique). */
  readonly calendarId: string;
  /** Identifiant de l'expéditeur (UUID canonique). */
  readonly senderId: string;
  /**
   * Date de révélation « flottante », sans fuseau, au format
   * `AAAA-MM-JJTHH:MM:SS` (specs, section 5).
   */
  readonly revealLocal: string;
  /** Type de média. */
  readonly mediaType: SignedMediaType;
  /**
   * Empreinte BLAKE2b-256 du fichier principal chiffré, photo ou vidéo
   * (32 octets ; nom historique, ADR 0037).
   */
  readonly photoHash: Uint8Array;
  /** Empreinte BLAKE2b-256 de la miniature chiffrée (32 octets). */
  readonly thumbnailHash: Uint8Array;
}

/** Accès d'un destinataire à l'item (une ligne de `item_keys`). */
export interface RecipientGrant {
  /** Identifiant du destinataire (UUID canonique). */
  readonly recipientId: string;
  /** Clé de contenu enveloppée pour ce destinataire (sealed box). */
  readonly wrappedKey: Uint8Array;
}

/** Date locale canonique, sans fuseau ni fraction de seconde. */
const REVEAL_LOCAL_FORMAT =
  /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/;

/** Types de média acceptés, vérifiés à l'exécution. */
const SIGNED_MEDIA_TYPES: readonly SignedMediaType[] = ['photo', 'video'];

/**
 * Vérifie qu'une date de révélation a le format canonique ET existe au
 * calendrier (refuse le 31 février ou le 29 février d'une année non
 * bissextile, que Postgres refuserait).
 *
 * Pourquoi `Date.UTC` : simple contrôle d'existence de la date ; aucun fuseau
 * n'intervient, la date reste « flottante ».
 *
 * @param value - Valeur reçue.
 * @returns `true` si la date est canonique et réelle.
 */
function isValidRevealLocal(value: unknown): value is string {
  if (typeof value !== 'string' || !REVEAL_LOCAL_FORMAT.test(value)) {
    return false;
  }
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const date = new Date(Date.UTC(year, month - 1, day));
  // Une date impossible « déborde » sur le mois suivant (31/02 → 03/03).
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/**
 * Vérifie les champs communs d'un item.
 *
 * @param fields - Champs à vérifier.
 * @throws {CryptoError} `INVALID_INPUT` si un champ est mal formé.
 */
export function assertItemSignatureFields(fields: ItemSignatureFields): void {
  assertCanonicalUuid(fields.itemId, 'Identifiant d’item');
  assertRevision(fields.revision);
  assertCanonicalUuid(fields.calendarId, 'Identifiant de calendrier');
  assertCanonicalUuid(fields.senderId, 'Identifiant d’expéditeur');
  if (!isValidRevealLocal(fields.revealLocal)) {
    throw new CryptoError('INVALID_INPUT', 'Date de révélation : AAAA-MM-JJTHH:MM:SS attendu.');
  }
  if (!SIGNED_MEDIA_TYPES.includes(fields.mediaType)) {
    throw new CryptoError('INVALID_INPUT', 'Type de média inconnu.');
  }
  assertLength(fields.photoHash, HASH_BYTES, 'Empreinte de la photo');
  assertLength(fields.thumbnailHash, HASH_BYTES, 'Empreinte de la miniature');
}

/**
 * Construit le message canonique signé pour un item et un destinataire.
 *
 * Exportée pour les tests et pour un éventuel audit indépendant du format.
 *
 * @param sodium - Implémentation libsodium de la plateforme.
 * @param fields - Champs communs de l'item.
 * @param grant - Accès du destinataire concerné.
 * @returns Les octets exacts signés par l'expéditeur.
 * @throws {CryptoError} `INVALID_INPUT` si un champ est mal formé ;
 *   `OPERATION_FAILED` si le calcul de l'empreinte de la clé enveloppée échoue
 *   de façon inattendue dans libsodium.
 */
export function encodeItemForSignature(
  sodium: SodiumBackend,
  fields: ItemSignatureFields,
  grant: RecipientGrant,
): Uint8Array {
  assertItemSignatureFields(fields);
  assertCanonicalUuid(grant.recipientId, 'Identifiant de destinataire');
  if (!(grant.wrappedKey instanceof Uint8Array)) {
    throw new CryptoError('INVALID_INPUT', 'Clé enveloppée attendue.');
  }
  return concatBytes(
    lengthPrefixed(utf8(DOMAIN.itemSignature)),
    lengthPrefixed(utf8(fields.itemId)),
    // Révision sur 4 octets fixes : taille constante, pas d'ambiguïté.
    uint32(fields.revision),
    lengthPrefixed(utf8(fields.calendarId)),
    lengthPrefixed(utf8(fields.senderId)),
    lengthPrefixed(utf8(fields.revealLocal)),
    lengthPrefixed(utf8(fields.mediaType)),
    lengthPrefixed(fields.photoHash),
    lengthPrefixed(fields.thumbnailHash),
    lengthPrefixed(utf8(grant.recipientId)),
    // crypto_generichash (BLAKE2b-256) de la clé enveloppée de ce destinataire.
    lengthPrefixed(
      guardSodium(
        () => sodium.genericHash(HASH_BYTES, grant.wrappedKey),
        'Échec du calcul de l’empreinte de la clé enveloppée.',
      ),
    ),
  );
}

/**
 * Signe un item pour un destinataire avec la clé Ed25519 de l'expéditeur.
 *
 * @param sodium - Implémentation libsodium de la plateforme.
 * @param fields - Champs communs de l'item.
 * @param grant - Accès du destinataire.
 * @param signingPrivateKey - Clé privée Ed25519 de l'expéditeur (64 octets).
 * @returns La signature détachée (64 octets), stockée avec la clé enveloppée.
 * @throws {CryptoError} `INVALID_INPUT` si un champ ou la clé est mal formé ;
 *   `OPERATION_FAILED` en cas d'échec inattendu de libsodium.
 */
export function signItemForRecipient(
  sodium: SodiumBackend,
  fields: ItemSignatureFields,
  grant: RecipientGrant,
  signingPrivateKey: Uint8Array,
): Uint8Array {
  assertLength(signingPrivateKey, SIGN_PRIVATE_KEY_BYTES, 'Clé privée de signature');
  const message = encodeItemForSignature(sodium, fields, grant);
  // crypto_sign_detached : signature Ed25519 déterministe du message canonique.
  return guardSodium(
    () => sodium.signDetached(message, signingPrivateKey),
    'Échec de la signature de l’item.',
  );
}

/**
 * Vérifie la signature d'un item pour un destinataire, avant tout usage de son
 * contenu.
 *
 * @param sodium - Implémentation libsodium de la plateforme.
 * @param fields - Champs communs de l'item, tels que reçus du serveur.
 * @param grant - Accès du destinataire, tel que reçu du serveur.
 * @param signature - Signature détachée stockée avec la clé enveloppée.
 * @param signingPublicKey - Clé publique Ed25519 de l'expéditeur, dont
 *   l'empreinte devrait avoir été vérifiée (étape 4).
 * @throws {CryptoError} `INVALID_SIGNATURE` si la signature est absente,
 *   altérée, ou si un seul champ a changé ; `INVALID_INPUT` si un champ ou la
 *   clé est mal formé ; `OPERATION_FAILED` en cas d'échec inattendu de
 *   libsodium.
 */
export function verifyItemForRecipient(
  sodium: SodiumBackend,
  fields: ItemSignatureFields,
  grant: RecipientGrant,
  signature: Uint8Array,
  signingPublicKey: Uint8Array,
): void {
  assertLength(signingPublicKey, SIGN_PUBLIC_KEY_BYTES, 'Clé publique de signature');
  if (!(signature instanceof Uint8Array) || signature.length !== SIGNATURE_BYTES) {
    throw new CryptoError('INVALID_SIGNATURE', 'Signature d’item invalide.');
  }
  const message = encodeItemForSignature(sodium, fields, grant);
  // crypto_sign_verify_detached : vérification Ed25519 stricte. Une erreur
  // inattendue du backend devient OPERATION_FAILED : on échoue fermé, sans
  // jamais considérer la signature comme valide.
  const valid = guardSodium(
    () => sodium.verifyDetached(signature, message, signingPublicKey),
    'Échec de la vérification de la signature.',
  );
  if (!valid) {
    throw new CryptoError('INVALID_SIGNATURE', 'Signature d’item invalide.');
  }
}
