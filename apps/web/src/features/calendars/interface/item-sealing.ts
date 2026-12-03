/**
 * Photos et vidéos courtes d'un calendrier dans le navigateur (étape 5c-2,
 * ADR 0017 ; vidéos : ADR 0037) : scellement d'un item pour tous les membres, et accès donné après coup à
 * un destinataire ajouté. La plus haute révision vue de chaque item est
 * retenue ailleurs (`title-copies.ts`, `ITEM_REVISION_PREFIX`) et reçue ici
 * en paramètre (`minimumRevision`).
 *
 * Fonctions pures (API cryptographique et clés reçues en paramètre) : testées
 * sans navigateur. Le composant client les appelle avec `loadLueurCrypto` et
 * le coffre local.
 *
 * Règle 1 : la photo en clair, la clé de contenu et les clés privées ne
 * quittent jamais le navigateur. Partent vers le serveur : les deux fichiers
 * chiffrés (opaques), leurs empreintes et tailles, et pour chaque membre la
 * clé enveloppée et la signature de l'expéditeur, en base64url.
 */
import { base64UrlToBytes, bytesToBase64Url, type MediaType } from '@lueur/core';
import { CryptoError, type LueurCrypto, type UserKeyPairs } from '@lueur/crypto';

import type { OwnedItem } from '../application/item-ports';
import type { TitleRecipient } from './title-copies';

/** Accès d'un membre, prêt à être envoyé (base64url). */
export interface EncodedGrant {
  /** Membre (propriétaire ou destinataire). */
  readonly recipientId: string;
  /** Clé de contenu enveloppée pour ce membre (base64url). */
  readonly wrappedKey: string;
  /** Signature du propriétaire sur l'item et cet accès (base64url). */
  readonly signature: string;
}

/** Photo scellée : fichiers chiffrés à déposer et champs des actions. */
export interface SealedPhoto {
  /** Fichier chiffré de la photo, déposé par la route d'envoi. */
  readonly photoEnvelope: Uint8Array;
  /** Fichier chiffré de la miniature. */
  readonly thumbnailEnvelope: Uint8Array;
  /** Champs communs aux actions de création et de remplacement. */
  readonly media: {
    /** Type signé : photo ou vidéo (ADR 0037). */
    readonly mediaType: MediaType;
    /** Empreinte BLAKE2b-256 de la photo chiffrée (base64url). */
    readonly photoHash: string;
    /** Empreinte BLAKE2b-256 de la miniature chiffrée (base64url). */
    readonly thumbnailHash: string;
    /** Taille exacte de la photo chiffrée, contrôlée par la route d'envoi. */
    readonly photoSize: number;
    /** Taille exacte de la miniature chiffrée. */
    readonly thumbnailSize: number;
    /** Accès du propriétaire puis de chaque destinataire. */
    readonly grants: readonly EncodedGrant[];
  };
}

/** Entrée du scellement d'une photo. */
export interface SealPhotoInput {
  /** Calendrier du propriétaire. */
  readonly calendarId: string;
  /** Item : UUID v7 tiré dans le navigateur (création) ou item existant. */
  readonly itemId: string;
  /** 1 à la création, actuelle + 1 au remplacement. */
  readonly revision: number;
  /** Compte de la session, expéditeur signataire. */
  readonly ownerId: string;
  /** Date d'ouverture validée par `revealLocalSchema`. */
  readonly revealLocal: string;
  /**
   * Type du fichier principal : `photo`, ou `video` (ADR 0037). Signé, et
   * lié au chiffré par son rôle.
   */
  readonly mediaType: MediaType;
  /**
   * Fichier principal déjà traité : photo (JPEG ré-encodé, sans EXIF,
   * 2 048 px au plus) ou vidéo (`prepareVideo`, métadonnées neutralisées).
   */
  readonly photo: Uint8Array;
  /** Miniature déjà traitée. */
  readonly thumbnail: Uint8Array;
  /** Clés du propriétaire, lues dans le coffre local. */
  readonly ownerKeys: UserKeyPairs;
  /**
   * TOUS les destinataires actuels, chacun déjà jugé scellable
   * (`canSealFor`, ADR 0016, D4) : la base exige l'ensemble exact.
   */
  readonly recipients: readonly TitleRecipient[];
}

/**
 * Chiffre le fichier principal (photo ou vidéo, selon `mediaType`) et sa
 * miniature, enveloppe la clé pour le propriétaire et chaque destinataire, et
 * signe chaque accès (`sealItem`). Nom historique `sealPhoto`, gardé depuis
 * les vidéos (ADR 0037).
 *
 * Pourquoi le propriétaire a son propre accès : la base l'exige (ensemble
 * exact = expéditeur et destinataires), et c'est lui qui permet de donner
 * l'accès plus tard à un destinataire ajouté (`extendGrants`).
 *
 * @param crypto - API cryptographique.
 * @param input - Item, photo, clés et destinataires.
 * @returns Les fichiers chiffrés et les champs à envoyer.
 * @throws {CryptoError} `INVALID_INPUT` si un champ est refusé par le format
 *   (photo ou miniature de plus de 25 Mio, vidéo de plus de 50 Mio, date
 *   mal formée…), `OPERATION_FAILED` si
 *   libsodium échoue.
 * @example
 * ```ts
 * const sealed = sealPhoto(crypto, { calendarId, itemId, revision: 1, ownerId, revealLocal, mediaType: 'photo', photo, thumbnail, ownerKeys, recipients });
 * ```
 */
export function sealPhoto(crypto: LueurCrypto, input: SealPhotoInput): SealedPhoto {
  const sealed = crypto.sealItem({
    itemId: input.itemId,
    revision: input.revision,
    calendarId: input.calendarId,
    senderId: input.ownerId,
    revealLocal: input.revealLocal,
    mediaType: input.mediaType,
    photo: input.photo,
    thumbnail: input.thumbnail,
    recipients: [
      { recipientId: input.ownerId, encryptionPublicKey: input.ownerKeys.encryption.publicKey },
      ...input.recipients.map((recipient) => ({
        recipientId: recipient.userId,
        encryptionPublicKey: recipient.publicKeys.encryptionPublicKey,
      })),
    ],
    senderSigningPrivateKey: input.ownerKeys.signing.privateKey,
  });
  return {
    photoEnvelope: sealed.photoEnvelope,
    thumbnailEnvelope: sealed.thumbnailEnvelope,
    media: {
      mediaType: sealed.fields.mediaType,
      photoHash: bytesToBase64Url(sealed.fields.photoHash),
      thumbnailHash: bytesToBase64Url(sealed.fields.thumbnailHash),
      photoSize: sealed.photoEnvelope.length,
      thumbnailSize: sealed.thumbnailEnvelope.length,
      grants: sealed.grants.map((grant) => ({
        recipientId: grant.recipientId,
        wrappedKey: bytesToBase64Url(grant.wrappedKey),
        signature: bytesToBase64Url(grant.signature),
      })),
    },
  };
}

/** Accès donné après coup à un item, prêt à être envoyé (base64url). */
export interface EncodedItemKey {
  /** Item concerné. */
  readonly itemId: string;
  /** Révision signée ; la base refuse le dépôt si l'item a changé depuis. */
  readonly revision: number;
  /** Clé de contenu enveloppée pour le destinataire ajouté (base64url). */
  readonly wrappedKey: string;
  /** Signature du propriétaire sur l'item et cet accès (base64url). */
  readonly signature: string;
}

/** Entrée de `extendGrants`. */
export interface ExtendGrantsInput {
  /** Calendrier attendu : tout item signé pour un autre est refusé. */
  readonly calendarId: string;
  /** Compte de la session : seul expéditeur accepté. */
  readonly ownerId: string;
  /** Clés du propriétaire, lues dans le coffre local. */
  readonly ownerKeys: UserKeyPairs;
  /** Items du calendrier, tels que la page les a reçus. */
  readonly items: readonly OwnedItem[];
  /** Destinataire ajouté, déjà jugé scellable (`canSealFor`). */
  readonly recipient: TitleRecipient;
  /**
   * Plus haute révision déjà vue d'un item (1 par défaut) ; pour un item
   * retiré depuis cet appareil, le plancher maximal, qui le fait refuser.
   */
  readonly minimumRevision: (itemId: string) => number;
}

/** Accès produits, et nombre d'items refusés à la vérification. */
export interface ExtendedGrants {
  /** Accès à déposer par `addItemKeysAction`. */
  readonly keys: readonly EncodedItemKey[];
  /**
   * Items prêts dont l'accès du propriétaire a été refusé (signature fausse,
   * révision rejouée, clé illisible) : aucun accès n'est donné pour eux.
   */
  readonly refused: number;
}

/**
 * Donne au destinataire ajouté l'accès aux photos PRÊTES du calendrier, à
 * partir de l'accès du propriétaire, vérifié avant chaque ouverture de clé
 * (`extendItemGrant`).
 *
 * Pourquoi seulement les items prêts : un item en attente n'a pas encore ses
 * fichiers, et la RLS ne montre l'accès du propriétaire qu'une fois l'item
 * prêt (limite documentée dans l'ADR 0017).
 *
 * @param crypto - API cryptographique.
 * @param input - Calendrier, clés, items et destinataire.
 * @returns Les accès à déposer et le nombre d'items refusés.
 * @throws {CryptoError} erreurs autres que celles d'un item refusé
 *   (`OPERATION_FAILED` de libsodium, par exemple).
 * @example
 * ```ts
 * const { keys, refused } = extendGrants(crypto, { calendarId, ownerId, ownerKeys, items, recipient, minimumRevision });
 * ```
 */
export function extendGrants(crypto: LueurCrypto, input: ExtendGrantsInput): ExtendedGrants {
  const keys: EncodedItemKey[] = [];
  let refused = 0;
  for (const item of input.items) {
    if (item.status !== 'ready') {
      continue;
    }
    const grant = item.ownerGrant;
    const photoHash = base64UrlToBytes(item.photoHash);
    const thumbnailHash = base64UrlToBytes(item.thumbnailHash);
    const wrappedKey = grant === null ? null : base64UrlToBytes(grant.wrappedKey);
    const signature = grant === null ? null : base64UrlToBytes(grant.signature);
    if (photoHash === null || thumbnailHash === null || wrappedKey === null || signature === null) {
      refused += 1;
      continue;
    }
    try {
      const extended = crypto.extendItemGrant({
        expected: { itemId: item.id, calendarId: input.calendarId, senderId: input.ownerId },
        fields: {
          itemId: item.id,
          revision: item.revision,
          calendarId: input.calendarId,
          senderId: input.ownerId,
          revealLocal: item.revealLocal,
          mediaType: item.mediaType,
          photoHash,
          thumbnailHash,
        },
        senderGrant: { recipientId: input.ownerId, wrappedKey, signature },
        senderEncryptionKeyPair: input.ownerKeys.encryption,
        senderSigningKeyPair: input.ownerKeys.signing,
        minimumRevision: input.minimumRevision(item.id),
        recipient: {
          recipientId: input.recipient.userId,
          encryptionPublicKey: input.recipient.publicKeys.encryptionPublicKey,
        },
      });
      keys.push({
        itemId: item.id,
        revision: item.revision,
        wrappedKey: bytesToBase64Url(extended.wrappedKey),
        signature: bytesToBase64Url(extended.signature),
      });
    } catch (error) {
      // Un item dont l'accès ne se vérifie pas n'est pas partagé ; une panne
      // de libsodium, elle, interrompt tout.
      if (
        error instanceof CryptoError &&
        (error.code === 'INVALID_SIGNATURE' ||
          error.code === 'STALE_REVISION' ||
          error.code === 'DECRYPTION_FAILED' ||
          error.code === 'INVALID_INPUT')
      ) {
        refused += 1;
        continue;
      }
      throw error;
    }
  }
  return { keys, refused };
}
