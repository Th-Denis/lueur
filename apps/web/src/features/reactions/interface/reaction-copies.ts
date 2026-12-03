/**
 * Réactions dans le navigateur (ADR 0036) : scellement par l'auteur, retrait
 * signé (« tombe »), ouverture par l'auteur ou par l'expéditeur, mémoire des
 * révisions vues.
 *
 * Fonctions pures (API cryptographique, clés et stockage reçus en
 * paramètre) : testées sans navigateur. Les composants client les appellent
 * avec `loadLueurCrypto` et le coffre local (`withOwnerKeys`).
 *
 * Règle 1 : l'emoji, le mot et les clés privées ne quittent jamais le
 * navigateur ; seuls les scellés et la signature partent vers une action
 * serveur, en base64url. Rien n'est journalisé.
 */
import {
  base64UrlToBytes,
  bytesToBase64Url,
  type ItemReactionDeletionInput,
  type ItemReactionInput,
} from '@lueur/core';
import type {
  ItemReactionContent,
  ItemReactionContext,
  LueurCrypto,
  UserKeyPairs,
} from '@lueur/crypto';

import {
  createTitleRevisionMemory,
  type KeyValueStorage,
  type TitleRevisionMemory,
} from '../../calendars/interface/title-copies';
import type { StoredReaction } from '../application/ports';

/** Remplace les octets d'une entrée d'action par leur base64url. */
type Encoded<T> = { readonly [K in keyof T]: T[K] extends Uint8Array ? string : T[K] };

/** Réaction prête pour l'action serveur (base64url), avant revalidation Zod. */
export type EncodedReactionInput = Encoded<ItemReactionInput>;

/** Tombe prête pour l'action serveur (base64url), avant revalidation Zod. */
export type EncodedReactionRemovalInput = Encoded<ItemReactionDeletionInput>;

/** Entrée du scellement d'une réaction. */
export interface SealReactionInput {
  /** Photo, sa révision, son expéditeur et l'auteur (le compte de la session). */
  readonly context: ItemReactionContext;
  /** Révision : 1, ou la précédente (réaction ou tombe) + 1. */
  readonly revision: number;
  /** Contenu validé par `reactionContentSchema`. */
  readonly content: ItemReactionContent;
  /** Clé de chiffrement de l'expéditeur, retenue par le contrôle local. */
  readonly senderEncryptionPublicKey: Uint8Array;
  /** Clés de l'auteur, lues dans le coffre local. */
  readonly authorKeys: UserKeyPairs;
}

/**
 * Scelle et signe une réaction, puis l'encode pour l'action serveur.
 *
 * @param crypto - API cryptographique.
 * @param input - Contexte, révision, contenu et clés.
 * @returns L'entrée de `reactToItemAction`.
 * @throws {CryptoError} si le contenu ou une clé est refusé par le format.
 * @example
 * ```ts
 * const input = sealReaction(crypto, { context, revision: 1, content, senderEncryptionPublicKey, authorKeys });
 * ```
 */
export function sealReaction(crypto: LueurCrypto, input: SealReactionInput): EncodedReactionInput {
  const sealed = crypto.sealItemReaction({
    context: input.context,
    revision: input.revision,
    content: input.content,
    senderEncryptionPublicKey: input.senderEncryptionPublicKey,
    authorEncryptionPublicKey: input.authorKeys.encryption.publicKey,
    authorSigningPrivateKey: input.authorKeys.signing.privateKey,
  });
  return {
    itemId: input.context.itemId,
    revision: sealed.revision,
    sealedForSender: bytesToBase64Url(sealed.sealedForSender),
    sealedForAuthor: bytesToBase64Url(sealed.sealedForAuthor),
    signature: bytesToBase64Url(sealed.signature),
  };
}

/**
 * Signe le retrait d'une réaction (tombe), puis l'encode pour l'action
 * serveur.
 *
 * @param crypto - API cryptographique.
 * @param context - Photo, sa révision, son expéditeur et l'auteur.
 * @param revision - Révision de la tombe : celle de la réaction + 1.
 * @param authorKeys - Clés de l'auteur, lues dans le coffre local.
 * @returns L'entrée de `removeItemReactionAction`.
 * @throws {CryptoError} si un paramètre est refusé par le format.
 * @example
 * ```ts
 * const input = signReactionRemoval(crypto, context, mine.revision + 1, keys);
 * ```
 */
export function signReactionRemoval(
  crypto: LueurCrypto,
  context: ItemReactionContext,
  revision: number,
  authorKeys: UserKeyPairs,
): EncodedReactionRemovalInput {
  const signature = crypto.signItemReactionRemoval({
    context,
    revision,
    authorSigningPrivateKey: authorKeys.signing.privateKey,
  });
  return { itemId: context.itemId, revision, signature: bytesToBase64Url(signature) };
}

/** Entrée de l'ouverture d'une réaction. */
export interface OpenReactionInput {
  /** Réaction (ou tombe) reçue du serveur. */
  readonly stored: StoredReaction;
  /**
   * Contexte attendu : la photo affichée et sa révision, son expéditeur, et
   * l'auteur (moi si je relis la mienne, le destinataire sinon).
   */
  readonly expected: ItemReactionContext;
  /** Qui lit. */
  readonly reader: 'sender' | 'author';
  /** Clés du lecteur, lues dans le coffre local. */
  readonly readerKeys: UserKeyPairs;
  /**
   * Clé de signature de l'auteur : la mienne (coffre local) ou celle d'un
   * contact retenue par le contrôle local, JAMAIS une valeur du serveur.
   */
  readonly authorSigningPublicKey: Uint8Array;
  /**
   * Plus haute révision déjà vue pour `reactionMemoryKey(expected)` ; 1 si
   * aucune.
   */
  readonly minimumRevision: number;
}

/**
 * Vérifie puis ouvre une réaction ; vérifie une tombe.
 *
 * @param crypto - API cryptographique.
 * @param input - Réaction reçue, contexte attendu et clés.
 * @returns Le contenu en clair, ou `null` pour une tombe authentique
 *   (réaction retirée).
 * @throws {CryptoError} si la réaction ou la tombe est refusée
 *   (`INVALID_SIGNATURE`, `STALE_REVISION`, `DECRYPTION_FAILED`) ; une valeur
 *   base64url mal formée donne `INVALID_SIGNATURE` (échec fermé).
 * @example
 * ```ts
 * const content = openReaction(crypto, { stored, expected, reader: 'sender', readerKeys, authorSigningPublicKey, minimumRevision: 1 });
 * ```
 */
export function openReaction(
  crypto: LueurCrypto,
  input: OpenReactionInput,
): ItemReactionContent | null {
  // Une valeur illisible devient un tableau vide : la vérification de la
  // signature échoue alors, sans rien ouvrir.
  const decode = (value: string): Uint8Array => base64UrlToBytes(value) ?? new Uint8Array(0);
  const { stored } = input;
  if (stored.sealedForSender === null || stored.sealedForAuthor === null) {
    // Tombe : seule la signature de retrait est vérifiée.
    crypto.verifyItemReactionRemoval({
      expected: input.expected,
      revision: stored.revision,
      signature: decode(stored.signature),
      authorSigningPublicKey: input.authorSigningPublicKey,
      minimumRevision: input.minimumRevision,
    });
    return null;
  }
  return crypto.openItemReaction({
    expected: input.expected,
    reaction: {
      revision: stored.revision,
      sealedForSender: decode(stored.sealedForSender),
      sealedForAuthor: decode(stored.sealedForAuthor),
      signature: decode(stored.signature),
    },
    reader: input.reader,
    readerEncryptionKeyPair: input.readerKeys.encryption,
    authorSigningPublicKey: input.authorSigningPublicKey,
    minimumRevision: input.minimumRevision,
  });
}

/**
 * Préfixe des révisions de réaction vues : clé
 * `<préfixe>:<compte>:<item>@<révision de la photo>/<auteur>`.
 */
export const REACTION_REVISION_PREFIX = 'lueur:item-reaction-revision:v1';

/**
 * Clé de la mémoire d'une réaction : la photo, sa révision et l'auteur.
 * Pourquoi la révision de la photo : une photo remplacée repart sans
 * réaction (révision 1) ; le plancher de l'ancienne photo ne doit pas
 * rejeter les réactions sur la nouvelle.
 *
 * @param context - Photo, sa révision et l'auteur.
 * @returns La clé.
 */
export function reactionMemoryKey(
  context: Pick<ItemReactionContext, 'itemId' | 'itemRevision' | 'authorId'>,
): string {
  return `${context.itemId}@${String(context.itemRevision)}/${context.authorId}`;
}

/**
 * Mémoire des plus hautes révisions de réaction vues (anti-rejeu, même
 * mécanisme que les titres, ADR 0016, D5).
 *
 * @param storage - Stockage, ou `null` s'il n'est pas disponible.
 * @returns La mémoire.
 * @example
 * ```ts
 * const memory = createReactionRevisionMemory(window.localStorage);
 * ```
 */
export function createReactionRevisionMemory(storage: KeyValueStorage | null): TitleRevisionMemory {
  return createTitleRevisionMemory(storage, REACTION_REVISION_PREFIX);
}
