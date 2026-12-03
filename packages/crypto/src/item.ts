/**
 * Scellement et ouverture d'un item : les deux seules voies offertes aux
 * applications pour chiffrer et déchiffrer une photo ou une vidéo courte
 * (relecture de sécurité, N2 ; ADR 0007 ; vidéos : ADR 0037).
 *
 * Le rôle cryptographique du fichier principal (`photo` ou `video`) découle
 * toujours du type de média SIGNÉ, jamais d'une valeur fournie par
 * l'application ou le serveur : un serveur ne peut pas faire passer une vidéo
 * pour une photo, ni l'inverse.
 *
 * Pourquoi des fonctions composites : l'ordre des opérations est une règle de
 * sécurité. À l'ouverture, on vérifie la signature, puis la révision, puis
 * l'empreinte du fichier reçu, AVANT d'ouvrir la clé et de déchiffrer. En ne
 * laissant aux applications que `sealItem` et `openItemMedia`, il devient
 * impossible de déchiffrer un contenu non vérifié par oubli. Les fonctions
 * élémentaires (media.ts, key-wrapping.ts, signature.ts) restent internes au
 * paquet.
 */
import { assertCanonicalUuid, assertLength, assertRevision } from './bytes';
import { BOX_PUBLIC_KEY_BYTES, HASH_BYTES } from './constants';
import { CryptoError } from './errors';
import { unwrapContentKey, wrapContentKey } from './key-wrapping';
import {
  decryptMedia,
  encryptMedia,
  generateContentKey,
  hashMediaEnvelope,
  isMediaPart,
  MAX_MEDIA_ENVELOPE_BYTES,
  MAX_VIDEO_ENVELOPE_BYTES,
  type MediaPart,
  type MediaRole,
} from './media';
import {
  assertItemSignatureFields,
  signItemForRecipient,
  verifyItemForRecipient,
  type ItemSignatureFields,
  type SignedMediaType,
} from './signature';
import type { SodiumBackend, SodiumKeyPair } from './sodium/sodium-backend';

/**
 * Rôle cryptographique du fichier principal d'un item.
 *
 * @param mediaType - Type de média validé ou signé.
 * @returns `video` pour une vidéo, `photo` sinon.
 */
function mainMediaRole(mediaType: SignedMediaType): MediaRole {
  return mediaType === 'video' ? 'video' : 'photo';
}

/** Destinataire d'un item, tel que connu de l'expéditeur. */
export interface ItemRecipient {
  /** Identifiant du destinataire (UUID canonique). */
  readonly recipientId: string;
  /** Clé publique X25519 du destinataire (empreinte vérifiée à l'étape 4). */
  readonly encryptionPublicKey: Uint8Array;
}

/** Accès scellé d'un destinataire : une ligne de `item_keys`. */
export interface SealedGrant {
  /** Identifiant du destinataire. */
  readonly recipientId: string;
  /** Clé de contenu enveloppée pour lui (80 octets). */
  readonly wrappedKey: Uint8Array;
  /** Signature de l'expéditeur pour ce destinataire (64 octets). */
  readonly signature: Uint8Array;
}

/** Paramètres de `sealItem`. */
export interface SealItemInput {
  /** Identifiant de l'item (UUID canonique). */
  readonly itemId: string;
  /** Révision : 1 à la création, +1 à chaque remplacement de la photo. */
  readonly revision: number;
  /** Identifiant du calendrier. */
  readonly calendarId: string;
  /** Identifiant de l'expéditeur. */
  readonly senderId: string;
  /** Date de révélation flottante, `AAAA-MM-JJTHH:MM:SS`. */
  readonly revealLocal: string;
  /** Type de média : `photo` ou `video` (ADR 0037). */
  readonly mediaType: SignedMediaType;
  /**
   * Fichier principal traité : photo (EXIF retirées, redimensionnée,
   * 25 Mio au plus) ou vidéo (métadonnées neutralisées, 50 Mio au plus).
   * Nom historique `photo`, gardé pour l'API et le stockage (ADR 0037).
   */
  readonly photo: Uint8Array;
  /** Miniature traitée, 25 Mio au plus. */
  readonly thumbnail: Uint8Array;
  /** Destinataires, expéditeur compris (pour qu'il puisse relire sa photo). */
  readonly recipients: readonly ItemRecipient[];
  /** Clé privée Ed25519 de l'expéditeur. */
  readonly senderSigningPrivateKey: Uint8Array;
}

/** Résultat de `sealItem` : tout ce que l'expéditeur envoie au serveur. */
export interface SealedItem {
  /** Champs communs, à stocker dans `items` (sans aucun contenu en clair). */
  readonly fields: ItemSignatureFields;
  /** Fichier principal chiffré (photo ou vidéo), à déposer dans le Storage. */
  readonly photoEnvelope: Uint8Array;
  /** Miniature chiffrée, à déposer dans le Storage. */
  readonly thumbnailEnvelope: Uint8Array;
  /** Un accès scellé par destinataire, à stocker dans `item_keys`. */
  readonly grants: readonly SealedGrant[];
}

/**
 * Chiffre le fichier principal (photo ou vidéo, rôle tiré de `mediaType`) et
 * sa miniature, enveloppe la clé pour chaque destinataire et signe l'item pour
 * chacun d'eux.
 *
 * @param sodium - Implémentation libsodium de la plateforme.
 * @param input - Item, contenus, destinataires et clé de l'expéditeur.
 * @returns L'item scellé.
 * @throws {CryptoError} `INVALID_INPUT` si un champ est invalide, si la liste
 *   des destinataires est vide ou contient un doublon, ou si le fichier
 *   principal dépasse son plafond (25 Mio pour une photo, 50 Mio pour une
 *   vidéo) ou la miniature 25 Mio ; `OPERATION_FAILED` en cas d'échec inattendu de
 *   libsodium.
 * @example
 * ```ts
 * const crypto = await loadLueurCrypto();
 * const sealed = crypto.sealItem({
 *   itemId, revision: 1, calendarId, senderId: myUserId,
 *   revealLocal: '2026-12-01T00:00:00', mediaType: 'photo',
 *   photo, thumbnail, // octets déjà nettoyés des EXIF et redimensionnés
 *   recipients: [
 *     { recipientId: myUserId, encryptionPublicKey: myKeys.encryption.publicKey },
 *     { recipientId: friendId, encryptionPublicKey: friendEncryptionPublicKey },
 *   ],
 *   senderSigningPrivateKey: myKeys.signing.privateKey,
 * });
 * // sealed.fields → `items`, sealed.grants → `item_keys`, enveloppes → Storage.
 * ```
 */
export function sealItem(sodium: SodiumBackend, input: SealItemInput): SealedItem {
  if (input.recipients.length === 0) {
    throw new CryptoError('INVALID_INPUT', 'Au moins un destinataire attendu.');
  }
  const seen = new Set<string>();
  for (const recipient of input.recipients) {
    assertCanonicalUuid(recipient.recipientId, 'Identifiant de destinataire');
    assertLength(
      recipient.encryptionPublicKey,
      BOX_PUBLIC_KEY_BYTES,
      'Clé publique du destinataire',
    );
    if (seen.has(recipient.recipientId)) {
      throw new CryptoError('INVALID_INPUT', 'Destinataire en double.');
    }
    seen.add(recipient.recipientId);
  }

  // Champs communs validés AVANT tout tirage aléatoire ou chiffrement : une
  // entrée invalide est refusée sans travail inutile. Les empreintes, encore
  // inconnues, sont validées avec des valeurs factices de la bonne taille,
  // puis l'ensemble est revalidé une fois les empreintes calculées.
  const placeholderHash = new Uint8Array(HASH_BYTES);
  assertItemSignatureFields({
    itemId: input.itemId,
    revision: input.revision,
    calendarId: input.calendarId,
    senderId: input.senderId,
    revealLocal: input.revealLocal,
    mediaType: input.mediaType,
    photoHash: placeholderHash,
    thumbnailHash: placeholderHash,
  });

  // Une clé de contenu neuve par révision : un remplacement ne réutilise
  // jamais la clé d'une version précédente (specs, section 5).
  const contentKey = generateContentKey(sodium);
  try {
    const base = { itemId: input.itemId, revision: input.revision, contentKey };
    // Rôle lié au chiffré selon le type validé ci-dessus : `video` pour le
    // fichier principal d'un item vidéo (séparation de domaine, ADR 0037).
    const photoEnvelope = encryptMedia(sodium, input.photo, {
      ...base,
      part: mainMediaRole(input.mediaType),
    });
    const thumbnailEnvelope = encryptMedia(sodium, input.thumbnail, { ...base, part: 'thumbnail' });
    const fields: ItemSignatureFields = {
      itemId: input.itemId,
      revision: input.revision,
      calendarId: input.calendarId,
      senderId: input.senderId,
      revealLocal: input.revealLocal,
      mediaType: input.mediaType,
      photoHash: hashMediaEnvelope(sodium, photoEnvelope),
      thumbnailHash: hashMediaEnvelope(sodium, thumbnailEnvelope),
    };
    assertItemSignatureFields(fields);
    const grants = input.recipients.map((recipient): SealedGrant => {
      const wrappedKey = wrapContentKey(sodium, contentKey, recipient.encryptionPublicKey);
      const grant = { recipientId: recipient.recipientId, wrappedKey };
      return {
        ...grant,
        signature: signItemForRecipient(sodium, fields, grant, input.senderSigningPrivateKey),
      };
    });
    return { fields, photoEnvelope, thumbnailEnvelope, grants };
  } finally {
    // La clé de contenu n'existe plus qu'enveloppée.
    sodium.wipe(contentKey);
  }
}

/**
 * Contexte que l'application s'attend à ouvrir : la case affichée, son
 * calendrier et l'expéditeur dont elle a vérifié la clé.
 *
 * Pourquoi obligatoire (relecture de sécurité, 2e passe, N1) : sans lui, un
 * serveur malveillant pourrait servir, pour une case, un AUTRE item valide du
 * même expéditeur (autre jour, autre calendrier), ou les champs d'un tiers qui
 * les a réellement signés. Tout se vérifierait et la mauvaise photo
 * s'afficherait au mauvais endroit.
 */
export interface ExpectedItemContext {
  /** Item demandé par l'application. */
  readonly itemId: string;
  /** Calendrier affiché. */
  readonly calendarId: string;
  /** Expéditeur à qui appartient `senderSigningPublicKey`. */
  readonly senderId: string;
}

/** Paramètres de `openItemMedia`. */
export interface OpenItemMediaInput {
  /** Contexte attendu, comparé aux champs signés. */
  readonly expected: ExpectedItemContext;
  /** Champs communs de l'item, reçus du serveur. */
  readonly fields: ItemSignatureFields;
  /** Mon accès scellé, reçu du serveur. */
  readonly grant: SealedGrant;
  /** Fichier à ouvrir : principal (`photo`, photo ou vidéo) ou miniature. */
  readonly part: MediaPart;
  /** Fichier chiffré téléchargé (via l'URL signée de l'étape 6). */
  readonly envelope: Uint8Array;
  /** Mon identifiant : l'accès reçu doit être le mien. */
  readonly recipientId: string;
  /** Ma paire de clés X25519. */
  readonly recipientEncryptionKeyPair: SodiumKeyPair;
  /** Clé publique Ed25519 de l'expéditeur (empreinte vérifiée à l'étape 4). */
  readonly senderSigningPublicKey: Uint8Array;
  /**
   * Plus haute révision déjà vue pour cet item sur cet appareil ; 1 si
   * l'appareil n'en a vu aucune. Une révision inférieure est refusée : c'est
   * un rejeu.
   *
   * Pourquoi obligatoire (relecture de sécurité, 2e passe, N2) : un champ
   * facultatif s'oublie, et l'anti-rejeu disparaît sans bruit. Limite assumée
   * (SECURITY.md) : un appareil neuf, qui passe 1, ne détecte pas le rejeu
   * d'une révision remplacée avant d'avoir vu la plus récente.
   */
  readonly minimumRevision: number;
}

/**
 * Vérifie puis déchiffre le fichier principal (photo ou vidéo) ou la
 * miniature d'un item.
 *
 * Ordre imposé : (0) paramètres bien formés, taille du fichier bornée,
 * (1) l'accès est bien le mien, (2) la signature de l'expéditeur est valide,
 * (2 bis) l'item signé est bien celui attendu (item, calendrier, expéditeur),
 * (3) la révision n'est pas plus ancienne qu'une révision déjà vue, (4) le
 * fichier reçu a l'empreinte signée, (5) ouverture de la clé,
 * (6) déchiffrement, (7) effacement de la clé.
 *
 * @param sodium - Implémentation libsodium de la plateforme.
 * @param input - Item, accès, fichier et clés.
 * @returns Les octets du fichier (image ou vidéo selon le type signé).
 * @throws {CryptoError} `INVALID_SIGNATURE` si l'accès n'est pas le mien, si la
 *   signature est invalide, si l'item signé n'est pas celui attendu ou si le
 *   fichier ne correspond pas à l'empreinte signée ; `STALE_REVISION` si la révision est plus ancienne qu'une révision
 *   déjà vue ; `DECRYPTION_FAILED` si la clé ou le fichier ne s'ouvre pas ;
 *   `UNSUPPORTED_FORMAT_VERSION` si le fichier, bien que signé, est d'un
 *   format inconnu de cette version de l'application ;
 *   `INVALID_INPUT` si un paramètre est mal formé (contexte attendu,
 *   `part`, `minimumRevision`) ; `DECRYPTION_FAILED` aussi si le fichier
 *   dépasse la taille maximale, refusé sans être haché ;
 *   `OPERATION_FAILED` en cas d'échec inattendu de libsodium.
 * @example
 * ```ts
 * const crypto = await loadLueurCrypto();
 * const photo = crypto.openItemMedia({
 *   fields,            // ligne `items` reçue du serveur
 *   grant,             // ma ligne `item_keys`
 *   part: 'photo',
 *   envelope,          // fichier téléchargé via l'URL signée
 *   recipientId: myUserId,
 *   recipientEncryptionKeyPair: myKeys.encryption,
 *   senderSigningPublicKey,
 *   expected: { itemId, calendarId, senderId }, // la case affichée
 *   minimumRevision: lastSeenRevision ?? 1, // anti-rejeu
 * });
 * ```
 */
export function openItemMedia(sodium: SodiumBackend, input: OpenItemMediaInput): Uint8Array {
  const { fields, grant, expected } = input;
  // (0) Paramètres de l'application validés avant toute opération.
  assertCanonicalUuid(input.recipientId, 'Identifiant du destinataire');
  assertCanonicalUuid(expected.itemId, 'Identifiant d’item attendu');
  assertCanonicalUuid(expected.calendarId, 'Identifiant de calendrier attendu');
  assertCanonicalUuid(expected.senderId, 'Identifiant d’expéditeur attendu');
  // Une révision minimale mal persistée (NaN, chaîne…) désactiverait sans bruit
  // l'anti-rejeu : on la refuse au lieu de l'ignorer.
  assertRevision(input.minimumRevision);
  // Une valeur inconnue retomberait sinon sur l'empreinte de la miniature.
  if (!isMediaPart(input.part)) {
    throw new CryptoError('INVALID_INPUT', 'Fichier d’item inconnu.');
  }
  // Un fichier démesuré est refusé avant d'être haché (déni de service).
  // Même code que decryptMedia : aucun oracle. Le type n'est pas encore
  // vérifié ici : le fichier principal est donc borné par le plus grand
  // plafond (vidéo), puis decryptMedia applique la borne du type signé.
  const maxEnvelope = input.part === 'photo' ? MAX_VIDEO_ENVELOPE_BYTES : MAX_MEDIA_ENVELOPE_BYTES;
  if (!(input.envelope instanceof Uint8Array) || input.envelope.length > maxEnvelope) {
    throw new CryptoError('DECRYPTION_FAILED', 'Média chiffré invalide.');
  }
  // (1) Un serveur ne peut pas me servir l'accès d'un autre destinataire.
  if (grant.recipientId !== input.recipientId) {
    throw new CryptoError('INVALID_SIGNATURE', 'Accès destiné à un autre utilisateur.');
  }
  // (2) Signature de l'expéditeur sur l'item et sur MA clé enveloppée.
  verifyItemForRecipient(sodium, fields, grant, grant.signature, input.senderSigningPublicKey);
  // (2 bis) L'item signé est celui de la case affichée, du calendrier affiché,
  // et de l'expéditeur dont on a utilisé la clé publique. Comparaison après la
  // signature : les champs sont alors authentiques, il reste à vérifier qu'ils
  // sont les bons.
  if (
    fields.itemId !== expected.itemId ||
    fields.calendarId !== expected.calendarId ||
    fields.senderId !== expected.senderId
  ) {
    throw new CryptoError('INVALID_SIGNATURE', 'Item différent de celui attendu.');
  }
  // (3) Rejeu d'une version remplacée.
  if (fields.revision < input.minimumRevision) {
    throw new CryptoError('STALE_REVISION', 'Version de l’item plus ancienne que la dernière vue.');
  }
  // (4) Le fichier reçu est exactement celui que l'expéditeur a signé.
  // Comparaison non constante en temps (`every`) : volontaire, les deux
  // empreintes portent sur le chiffré, public, et ne révèlent rien ; de plus
  // sodium_memcmp n'existe pas dans react-native-libsodium (ADR 0007).
  const expectedHash = input.part === 'photo' ? fields.photoHash : fields.thumbnailHash;
  const receivedHash = hashMediaEnvelope(sodium, input.envelope);
  if (!receivedHash.every((byte, index) => byte === expectedHash[index])) {
    throw new CryptoError(
      'INVALID_SIGNATURE',
      'Fichier différent de celui signé par l’expéditeur.',
    );
  }
  // (5) à (7)
  const contentKey = unwrapContentKey(sodium, grant.wrappedKey, input.recipientEncryptionKeyPair);
  try {
    return decryptMedia(sodium, input.envelope, {
      itemId: fields.itemId,
      revision: fields.revision,
      // Rôle tiré du type SIGNÉ (vérifié en (2)) : jamais d'une valeur de
      // l'application ni du serveur.
      part: input.part === 'photo' ? mainMediaRole(fields.mediaType) : 'thumbnail',
      contentKey,
    });
  } finally {
    sodium.wipe(contentKey);
  }
}
