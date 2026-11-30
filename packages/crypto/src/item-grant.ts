/**
 * Accès à un item existant pour un destinataire ajouté après coup (étape 5c-2,
 * ADR 0017 ; ADR 0015 : `public.add_item_keys`).
 *
 * Problème : quand le propriétaire ajoute un destinataire à un calendrier qui
 * a déjà des photos, ce destinataire n'a aucune clé enveloppée pour elles.
 * Rechiffrer chaque photo serait coûteux et changerait son empreinte ; il
 * suffit d'envelopper la clé de contenu EXISTANTE pour lui et de signer son
 * accès, exactement comme `sealItem` l'aurait fait.
 *
 * Pourquoi une fonction composite (même règle que `sealItem` et
 * `openItemMedia`, relecture de sécurité 2, N2) : l'ordre des opérations est
 * une règle de sécurité. Avant d'ouvrir la clé de contenu, l'expéditeur
 * vérifie SA PROPRE signature sur SON accès : un serveur malveillant ne peut
 * donc pas lui faire envelopper, pour un tiers, une clé qu'il aurait
 * substituée, ni lui faire signer des champs falsifiés (autre date, autres
 * empreintes). Les fonctions élémentaires restent internes au paquet.
 *
 * Aucune primitive nouvelle : on réutilise exactement celles de `sealItem`.
 *
 * Documentation libsodium :
 * - enveloppe anonyme (`crypto_box_seal`, `crypto_box_seal_open`) :
 *   https://doc.libsodium.org/public-key_cryptography/sealed_boxes
 * - signatures Ed25519 (`crypto_sign_detached`, `crypto_sign_verify_detached`) :
 *   https://doc.libsodium.org/public-key_cryptography/public-key_signatures
 * - effacement (`sodium_memzero`) : https://doc.libsodium.org/memory_management
 */
import { assertCanonicalUuid, assertLength, assertRevision } from './bytes';
import { BOX_PUBLIC_KEY_BYTES } from './constants';
import { CryptoError } from './errors';
import type { ExpectedItemContext, ItemRecipient, SealedGrant } from './item';
import { unwrapContentKey, wrapContentKey } from './key-wrapping';
import {
  signItemForRecipient,
  verifyItemForRecipient,
  type ItemSignatureFields,
} from './signature';
import type { SodiumBackend, SodiumKeyPair } from './sodium/sodium-backend';

/** Entrée de `extendItemGrant`. */
export interface ExtendItemGrantInput {
  /** Item que l'application s'attend à partager (item, calendrier, expéditeur = moi). */
  readonly expected: ExpectedItemContext;
  /** Champs signés de l'item, tels que reçus du serveur (ligne `items`). */
  readonly fields: ItemSignatureFields;
  /** Accès de l'expéditeur lui-même (sa ligne `item_keys`). */
  readonly senderGrant: SealedGrant;
  /** Paire X25519 de l'expéditeur, pour ouvrir sa clé enveloppée. */
  readonly senderEncryptionKeyPair: SodiumKeyPair;
  /** Paire Ed25519 de l'expéditeur : publique pour vérifier, privée pour signer. */
  readonly senderSigningKeyPair: SodiumKeyPair;
  /** Plus haute révision déjà vue de cet item (anti-rejeu, 1 au minimum). */
  readonly minimumRevision: number;
  /** Destinataire ajouté. */
  readonly recipient: ItemRecipient;
}

/**
 * Enveloppe la clé de contenu d'un item existant pour un nouveau destinataire
 * et signe son accès.
 *
 * Ordre imposé : (0) paramètres bien formés, (1) l'accès fourni est bien
 * celui de l'expéditeur, (2) SA signature sur ses champs et son accès est
 * valide, (2 bis) l'item signé est celui attendu, (3) la révision n'est pas
 * plus ancienne qu'une révision déjà vue, (4) ouverture de la clé,
 * (5) enveloppe et signature pour le destinataire, (6) effacement de la clé.
 *
 * @param sodium - Implémentation libsodium de la plateforme.
 * @param input - Item, accès de l'expéditeur, clés et destinataire.
 * @returns L'accès du destinataire (clé enveloppée et signature), à déposer
 *   par `public.add_item_keys`.
 * @throws {CryptoError} `INVALID_INPUT` si un paramètre est mal formé (contexte,
 *   révision minimale, destinataire, clé publique), si le destinataire est
 *   l'expéditeur, ou, à l'étape (2), si un champ signé de l'item ou une clé de
 *   l'expéditeur est mal formé ; `INVALID_SIGNATURE` si l'accès n'est pas celui de
 *   l'expéditeur, si la signature est invalide ou si l'item signé n'est pas
 *   celui attendu ; `STALE_REVISION` si la révision est plus ancienne qu'une
 *   révision déjà vue ; `DECRYPTION_FAILED` si la clé ne s'ouvre pas ;
 *   `OPERATION_FAILED` en cas d'échec inattendu de libsodium.
 * @example
 * ```ts
 * const grant = crypto.extendItemGrant({
 *   expected: { itemId, calendarId, senderId: myUserId },
 *   fields, senderGrant: myGrant,
 *   senderEncryptionKeyPair: myKeys.encryption,
 *   senderSigningKeyPair: myKeys.signing,
 *   minimumRevision: lastSeenRevision ?? 1,
 *   recipient: { recipientId: friendId, encryptionPublicKey },
 * });
 * ```
 */
export function extendItemGrant(sodium: SodiumBackend, input: ExtendItemGrantInput): SealedGrant {
  const { expected, fields, senderGrant, recipient } = input;
  // (0) Paramètres de l'application, validés avant toute opération.
  assertCanonicalUuid(expected.itemId, 'Identifiant d’item attendu');
  assertCanonicalUuid(expected.calendarId, 'Identifiant de calendrier attendu');
  assertCanonicalUuid(expected.senderId, 'Identifiant d’expéditeur attendu');
  assertCanonicalUuid(recipient.recipientId, 'Identifiant du destinataire');
  assertLength(recipient.encryptionPublicKey, BOX_PUBLIC_KEY_BYTES, 'Clé publique du destinataire');
  // Révision minimale mal persistée : refusée plutôt qu'ignorée (même règle
  // qu'`openItemMedia`).
  assertRevision(input.minimumRevision);
  // L'expéditeur a déjà son accès : un « nouvel » accès pour lui-même serait
  // une erreur de l'application.
  if (recipient.recipientId === expected.senderId) {
    throw new CryptoError('INVALID_INPUT', 'Le destinataire est l’expéditeur.');
  }
  // (1) Seul l'accès de l'expéditeur peut servir de source.
  if (senderGrant.recipientId !== expected.senderId) {
    throw new CryptoError('INVALID_SIGNATURE', 'Accès qui n’est pas celui de l’expéditeur.');
  }
  // (2) Ma propre signature sur les champs et sur MA clé enveloppée : le
  // serveur ne peut ni substituer la clé ni modifier les champs.
  // crypto_sign_verify_detached avec MA clé publique Ed25519 : la seule
  // signature qui fasse foi ici est celle que j'ai produite à l'envoi.
  verifyItemForRecipient(
    sodium,
    fields,
    senderGrant,
    senderGrant.signature,
    input.senderSigningKeyPair.publicKey,
  );
  // (2 bis) Champs authentiques : reste à vérifier qu'ils sont les bons.
  if (
    fields.itemId !== expected.itemId ||
    fields.calendarId !== expected.calendarId ||
    fields.senderId !== expected.senderId
  ) {
    throw new CryptoError('INVALID_SIGNATURE', 'Item différent de celui attendu.');
  }
  // (3) Une révision remplacée ne doit pas être repartagée. Après un retrait,
  // l'application web pose ce plancher à la plus grande révision possible en
  // base : tout item retiré que le serveur resservirait est alors refusé ici
  // (ADR 0017, N3).
  if (fields.revision < input.minimumRevision) {
    throw new CryptoError('STALE_REVISION', 'Version de l’item plus ancienne que la dernière vue.');
  }
  // (4) crypto_box_seal_open : ouverture de MA clé enveloppée, désormais
  // authentifiée par ma signature ; l'étiquette Poly1305 est vérifiée par
  // libsodium avant que la clé ne soit rendue.
  const contentKey = unwrapContentKey(
    sodium,
    senderGrant.wrappedKey,
    input.senderEncryptionKeyPair,
  );
  try {
    // (5) crypto_box_seal : enveloppe anonyme pour la clé publique du
    // destinataire (paire éphémère X25519, utilisée une seule fois).
    const wrappedKey = wrapContentKey(sodium, contentKey, recipient.encryptionPublicKey);
    const grant = { recipientId: recipient.recipientId, wrappedKey };
    // (5) crypto_sign_detached : même message signé que `sealItem`, les champs
    // de l'item restent ceux que j'ai déjà signés ; le destinataire ne
    // distingue pas un accès donné à l'envoi d'un accès donné après coup.
    return {
      ...grant,
      signature: signItemForRecipient(sodium, fields, grant, input.senderSigningKeyPair.privateKey),
    };
  } finally {
    // (6) sodium_memzero : la clé de contenu n'existe plus qu'enveloppée, même
    // si l'enveloppe ou la signature a échoué.
    sodium.wipe(contentKey);
  }
}
