/**
 * Ouverture d'une photo dans le navigateur (étape 7a, ADR 0019, D2 et D5).
 *
 * Fonction pure, sans coffre ni réseau : elle reçoit les champs transmis par
 * le serveur (base64url), le fichier chiffré téléchargé et les clés, puis
 * délègue TOUTES les vérifications à `openItemMedia` (`packages/crypto`,
 * règle 2) : accès bien le mien, signature de l'expéditeur, item et
 * calendrier attendus (ceux de la case affichée), révision au moins égale au
 * plancher local, empreinte du fichier, puis déchiffrement.
 *
 * Utilisée par le destinataire (son accès, la clé de signature du
 * propriétaire) et par l'expéditeur pour son aperçu (son propre accès, sa
 * propre clé de signature). Tout refus donne `null` : l'interface affiche
 * « photo illisible », sans détail.
 */
import { base64UrlToBytes, type MediaType } from '@lueur/core';
import type { LueurCrypto, UserKeyPairs } from '@lueur/crypto';

import type { EncodedItemGrant } from '../application/item-ports';

/** Item à ouvrir, tel que la page le transmet (champs signés, base64url). */
export interface OpenableItem {
  /** Identifiant de l'item (celui de la case affichée). */
  readonly id: string;
  /** Calendrier affiché. */
  readonly calendarId: string;
  /** Expéditeur à qui appartient la clé de signature fournie. */
  readonly senderId: string;
  /** Révision actuelle (signée). */
  readonly revision: number;
  /** Date d'ouverture flottante (signée). */
  readonly revealLocal: string;
  /** Type de média, signé : photo ou vidéo (ADR 0037). */
  readonly mediaType: MediaType;
  /** Empreinte de la photo chiffrée (base64url). */
  readonly photoHash: string;
  /** Empreinte de la miniature chiffrée (base64url). */
  readonly thumbnailHash: string;
  /** Accès du membre qui ouvre (base64url). */
  readonly grant: EncodedItemGrant;
}

/** Paramètres de `openMedia`. */
export interface OpenMediaInput {
  /** Item de la case affichée, contexte attendu par les vérifications. */
  readonly item: OpenableItem;
  /** Fichier voulu. */
  readonly part: 'photo' | 'thumbnail';
  /** Fichier chiffré téléchargé. */
  readonly envelope: Uint8Array;
  /** Compte qui ouvre (destinataire, ou expéditeur pour l'aperçu). */
  readonly memberId: string;
  /** Clés du compte qui ouvre, lues dans le coffre local. */
  readonly memberKeys: UserKeyPairs;
  /** Clé publique de signature de l'expéditeur, vérifiée localement. */
  readonly senderSigningPublicKey: Uint8Array;
  /** Plus haute révision déjà vue sur cet appareil (1 sinon). */
  readonly minimumRevision: number;
}

/**
 * Vérifie puis déchiffre un fichier d'un item.
 *
 * @param crypto - API cryptographique.
 * @param input - Item, fichier, clés et plancher de révision.
 * @returns Les octets de l'image (JPEG), ou `null` pour tout refus
 *   (signature, révision, empreinte, forme inattendue, déchiffrement).
 * @example
 * ```ts
 * const jpeg = openMedia(crypto, { item, part: 'photo', envelope, memberId, memberKeys,
 *   senderSigningPublicKey, minimumRevision: memory.get(memberId, item.id) });
 * ```
 */
export function openMedia(crypto: LueurCrypto, input: OpenMediaInput): Uint8Array | null {
  const { item } = input;
  const photoHash = base64UrlToBytes(item.photoHash);
  const thumbnailHash = base64UrlToBytes(item.thumbnailHash);
  const wrappedKey = base64UrlToBytes(item.grant.wrappedKey);
  const signature = base64UrlToBytes(item.grant.signature);
  if (photoHash === null || thumbnailHash === null || wrappedKey === null || signature === null) {
    return null;
  }
  try {
    return crypto.openItemMedia({
      // Le contexte attendu est celui de la CASE affichée : un item signé
      // pour une autre case, un autre calendrier ou un autre expéditeur est
      // refusé même si sa signature est valide.
      expected: { itemId: item.id, calendarId: item.calendarId, senderId: item.senderId },
      fields: {
        itemId: item.id,
        revision: item.revision,
        calendarId: item.calendarId,
        senderId: item.senderId,
        revealLocal: item.revealLocal,
        mediaType: item.mediaType,
        photoHash,
        thumbnailHash,
      },
      grant: { recipientId: input.memberId, wrappedKey, signature },
      part: input.part,
      envelope: input.envelope,
      recipientId: input.memberId,
      recipientEncryptionKeyPair: input.memberKeys.encryption,
      senderSigningPublicKey: input.senderSigningPublicKey,
      minimumRevision: input.minimumRevision,
    });
  } catch {
    // Échec fermé : aucune image partielle, aucun détail.
    return null;
  }
}
