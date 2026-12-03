/**
 * Réaction chiffrée d'un destinataire sur une photo reçue (ADR 0036).
 *
 * Rôle : un destinataire laisse un emoji, un mot, ou les deux, sur une photo
 * déjà ouverte pour lui. Le contenu est privé (règle 1) : le serveur ne doit
 * lire ni le mot ni l'emoji. Ce module scelle la réaction pour l'expéditeur
 * de la photo et pour son auteur, la signe, puis la vérifie et l'ouvre sur
 * l'appareil de l'un ou de l'autre.
 *
 * Construction :
 * 1. Remplissage à 2 048 octets fixes : version (1 octet), longueur de
 *    l'emoji (1 octet), emoji en UTF-8, longueur du mot (2 octets,
 *    gros-boutiste), mot en UTF-8, puis des zéros.
 *    Pourquoi : un scellé de taille variable révélerait au serveur la
 *    longueur du mot, et même la présence d'un emoji seul.
 * 2. Deux `crypto_box_seal` du même bloc : un pour la clé publique X25519 de
 *    l'expéditeur, un pour celle de l'auteur. Chacun fait 2 048 + 48 =
 *    2 096 octets.
 *    Pourquoi la copie de l'auteur : il doit pouvoir relire et modifier sa
 *    réaction depuis n'importe lequel de ses appareils.
 *    Pourquoi pas la clé de l'item : elle est partagée par tous les
 *    destinataires de la photo ; un seul défaut de la RLS rendrait la
 *    réaction lisible par les autres.
 * 3. Signature Ed25519 de l'AUTEUR sur un message canonique (champs préfixés
 *    de leur longueur) : domaine `lueur/item-reaction/v1`, item, révision de
 *    la photo (4 octets), expéditeur, auteur, révision de la réaction
 *    (4 octets), empreintes BLAKE2b-256 des deux scellés.
 *    Pourquoi une signature : une « sealed box » n'authentifie pas son
 *    auteur. Sans signature, le serveur pourrait fabriquer une réaction au
 *    nom d'un destinataire, ou déplacer une réaction d'une photo à une autre.
 *    Pourquoi la révision de la photo : une réaction commente la photo que
 *    l'auteur a vue ; si la photo est remplacée, l'ancienne réaction ne
 *    vérifie plus, même si le serveur ne l'efface pas (relecture de
 *    sécurité, N1).
 * 4. Retrait : une « tombe » signée par l'auteur (domaine
 *    `lueur/item-reaction-removal/v1`, mêmes champs sans scellés), à la
 *    révision suivante. La révision ne repart donc jamais à 1 : l'anti-rejeu
 *    reste cohérent après un retrait, et un serveur ne peut pas resservir
 *    une réaction retirée (relecture de sécurité, B1).
 * 5. Anti-rejeu : l'appelant fournit `minimumRevision`, la plus haute
 *    révision déjà vue sur l'appareil pour la clé `item@itemRevision/author`
 *    (mémoire locale de l'application, hors de ce paquet). La révision de la
 *    photo fait partie de la clé : quand la photo est remplacée, ses
 *    réactions repartent à 1 sans que l'ancien plancher les refuse.
 *
 * À l'ouverture, l'ordre est imposé (comme pour le titre) : paramètres,
 * signature, révision, ouverture du scellé, contrôle strict du remplissage.
 * Rien n'est déchiffré avant que la signature ait été vérifiée.
 *
 * Primitives : `crypto_box_seal`, `crypto_sign_detached`,
 * `crypto_generichash`, toutes présentes dans `react-native-libsodium` : le
 * mobile réutilisera ce module tel quel.
 *
 * Documentation :
 * - https://doc.libsodium.org/public-key_cryptography/sealed_boxes
 * - https://doc.libsodium.org/public-key_cryptography/public-key_signatures
 * - https://doc.libsodium.org/hashing/generic_hashing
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
  BOX_PRIVATE_KEY_BYTES,
  BOX_PUBLIC_KEY_BYTES,
  DOMAIN,
  HASH_BYTES,
  SEALED_BOX_OVERHEAD_BYTES,
  SIGN_PRIVATE_KEY_BYTES,
  SIGN_PUBLIC_KEY_BYTES,
  SIGNATURE_BYTES,
} from './constants';
import { CryptoError, guardSodium } from './errors';
import type { SodiumBackend, SodiumKeyPair } from './sodium/sodium-backend';
import { countCodePoints, decodeUtf8Strict, hasLoneSurrogate } from './text';

/** Taille de la réaction remplie, avant scellement : 2 048 octets fixes. */
export const ITEM_REACTION_PADDED_BYTES = 2048;

/** Taille d'une réaction scellée : 2 048 + 48 = 2 096 octets (`CHECK` en base). */
export const SEALED_ITEM_REACTION_BYTES = ITEM_REACTION_PADDED_BYTES + SEALED_BOX_OVERHEAD_BYTES;

/** Version du contenu rempli (premier octet) : 1. */
const REACTION_FORMAT_VERSION = 1;

/** Taille maximale de l'emoji en UTF-8 : 32 octets. */
export const MAX_REACTION_EMOJI_BYTES = 32;

/**
 * Nombre maximal de points de code de l'emoji : 8.
 * Pourquoi 8 : un emoji composé (famille, drapeau, couleur de peau) assemble
 * plusieurs points de code par des jointures ; 8 couvre les formes courantes
 * sans laisser passer une phrase.
 */
export const MAX_REACTION_EMOJI_CHARACTERS = 8;

/** Nombre maximal de caractères (points de code) du mot : 500. */
export const MAX_REACTION_COMMENT_CHARACTERS = 500;

/**
 * Taille maximale du mot en UTF-8 : 2 048 − 1 − 1 − 32 − 2 = 2 012 octets.
 * Jamais atteinte par 500 points de code (4 octets au plus chacun, soit
 * 2 000) : elle borne la lecture d'un bloc ouvert, qui pourrait être forgé.
 */
export const MAX_REACTION_COMMENT_BYTES =
  ITEM_REACTION_PADDED_BYTES - 1 - 1 - MAX_REACTION_EMOJI_BYTES - 2;

/** Contenu en clair d'une réaction : au moins l'un des deux champs. */
export interface ItemReactionContent {
  /** Emoji choisi, ou `null`. */
  readonly emoji: string | null;
  /** Mot laissé, ou `null`. */
  readonly comment: string | null;
}

/** Réaction scellée et signée, telle que stockée par le serveur. */
export interface SealedItemReaction {
  /** Révision : 1 à la création, +1 à chaque modification (signée). */
  readonly revision: number;
  /** Copie scellée pour l'expéditeur de la photo (2 096 octets). */
  readonly sealedForSender: Uint8Array;
  /** Copie scellée pour l'auteur (2 096 octets). */
  readonly sealedForAuthor: Uint8Array;
  /** Signature de l'auteur (64 octets). */
  readonly signature: Uint8Array;
}

/** Item auquel se rapporte une réaction, et son auteur. */
export interface ItemReactionContext {
  /** Photo (identifiant d'item, UUID canonique). */
  readonly itemId: string;
  /**
   * Révision de la photo commentée (signée par l'expéditeur, vérifiée à
   * l'ouverture de la photo) : 1 à 2^32 − 1.
   */
  readonly itemRevision: number;
  /** Expéditeur de la photo : il lit la réaction. */
  readonly senderId: string;
  /** Auteur de la réaction : un destinataire de la photo. */
  readonly authorId: string;
}

/** Paramètres de `sealItemReaction`. */
export interface SealItemReactionInput {
  /** Item, expéditeur et auteur, liés par la signature. */
  readonly context: ItemReactionContext;
  /** Révision : 1 pour une nouvelle réaction, la précédente + 1 sinon. */
  readonly revision: number;
  /** Contenu en clair. */
  readonly content: ItemReactionContent;
  /** Clé publique X25519 de l'expéditeur (contact vérifié). */
  readonly senderEncryptionPublicKey: Uint8Array;
  /** Clé publique X25519 de l'auteur (son coffre local). */
  readonly authorEncryptionPublicKey: Uint8Array;
  /** Clé privée Ed25519 de l'auteur (64 octets). */
  readonly authorSigningPrivateKey: Uint8Array;
}

/** Champs signés d'une réaction. */
interface ItemReactionSignatureFields {
  readonly context: ItemReactionContext;
  readonly revision: number;
  readonly sealedForSender: Uint8Array;
  readonly sealedForAuthor: Uint8Array;
}

/**
 * Valide un texte facultatif de la réaction et l'encode en UTF-8.
 *
 * @param value - Texte, ou `null`.
 * @param maxCharacters - Points de code au plus.
 * @param label - Nom du champ, pour le message.
 * @returns Les octets UTF-8 (vides pour `null`).
 * @throws {CryptoError} `INVALID_INPUT` si le texte est vide (il faut `null`),
 *   trop long ou contient une moitié de paire de substitution isolée (le
 *   lecteur lirait un autre texte que celui signé).
 */
function encodeOptionalText(value: unknown, maxCharacters: number, label: string): Uint8Array {
  if (value === null) {
    return new Uint8Array(0);
  }
  // Une chaîne vide est refusée : « pas d'emoji » s'écrit `null`, une seule
  // écriture possible pour un même contenu.
  if (typeof value !== 'string' || value.length === 0) {
    throw new CryptoError('INVALID_INPUT', `${label} : texte non vide ou null attendu.`);
  }
  if (countCodePoints(value) > maxCharacters || hasLoneSurrogate(value)) {
    throw new CryptoError('INVALID_INPUT', `${label} : texte trop long ou invalide.`);
  }
  // Pas de contrôle en octets : sans moitié isolée, un point de code fait
  // au plus 4 octets, donc 8 × 4 = 32 pour l'emoji et 500 × 4 = 2 000 pour
  // le mot tiennent toujours dans le format (invariant vérifié par les
  // tests : `MAX_*_CHARACTERS × 4 ≤ MAX_*_BYTES`).
  return utf8(value);
}

/**
 * Remplit une réaction à 2 048 octets.
 *
 * @param emoji - Emoji en UTF-8 (32 octets au plus, peut être vide).
 * @param comment - Mot en UTF-8 (2 012 octets au plus, peut être vide).
 * @returns Le bloc rempli (à effacer après usage).
 */
function padReaction(emoji: Uint8Array, comment: Uint8Array): Uint8Array {
  const padded = new Uint8Array(ITEM_REACTION_PADDED_BYTES);
  const view = new DataView(padded.buffer);
  padded[0] = REACTION_FORMAT_VERSION;
  padded[1] = emoji.length;
  padded.set(emoji, 2);
  // Longueur du mot gros-boutiste sur 2 octets, juste après l'emoji.
  view.setUint16(2 + emoji.length, comment.length, false);
  padded.set(comment, 4 + emoji.length);
  // Le reste du tableau est déjà à zéro (Uint8Array neuf).
  return padded;
}

/**
 * Retire le remplissage d'une réaction ouverte, avec un contrôle strict.
 *
 * Pourquoi strict (version, longueurs plausibles, zéros exacts, UTF-8
 * valide, au moins un champ) : un bloc qui passe la signature mais n'a pas la
 * forme produite par `padReaction` ne vient pas de Lueur ; il est refusé
 * plutôt qu'interprété.
 *
 * @param padded - Bloc de 2 048 octets sorti du scellé.
 * @returns Le contenu en clair.
 * @throws {CryptoError} `DECRYPTION_FAILED` si la forme est invalide (même
 *   code qu'un scellé altéré : aucun oracle).
 */
function unpadReaction(padded: Uint8Array): ItemReactionContent {
  const invalid = new CryptoError('DECRYPTION_FAILED', 'Réaction chiffrée invalide.');
  if (padded.length !== ITEM_REACTION_PADDED_BYTES || padded[0] !== REACTION_FORMAT_VERSION) {
    throw invalid;
  }
  const view = new DataView(padded.buffer, padded.byteOffset, padded.byteLength);
  const emojiLength = view.getUint8(1);
  if (emojiLength > MAX_REACTION_EMOJI_BYTES) {
    throw invalid;
  }
  const commentLength = view.getUint16(2 + emojiLength, false);
  if (commentLength > MAX_REACTION_COMMENT_BYTES || (emojiLength === 0 && commentLength === 0)) {
    throw invalid;
  }
  const commentStart = 4 + emojiLength;
  const end = commentStart + commentLength;
  // Le remplissage doit être exactement des zéros.
  if (!padded.subarray(end).every((byte) => byte === 0)) {
    throw invalid;
  }
  const emoji = emojiLength === 0 ? null : decodeUtf8Strict(padded.subarray(2, 2 + emojiLength));
  const comment = commentLength === 0 ? null : decodeUtf8Strict(padded.subarray(commentStart, end));
  // `undefined` : UTF-8 invalide.
  if (emoji === undefined || comment === undefined) {
    throw invalid;
  }
  // Mêmes limites qu'au scellement : un auteur honnête ne les dépasse jamais.
  if (
    (emoji !== null && countCodePoints(emoji) > MAX_REACTION_EMOJI_CHARACTERS) ||
    (comment !== null && countCodePoints(comment) > MAX_REACTION_COMMENT_CHARACTERS)
  ) {
    throw invalid;
  }
  return { emoji, comment };
}

/**
 * Valide les identifiants du contexte d'une réaction.
 *
 * @param context - Item, expéditeur et auteur.
 * @throws {CryptoError} `INVALID_INPUT` si un identifiant n'est pas un UUID
 *   canonique, ou si l'auteur est l'expéditeur (on ne réagit pas à ses
 *   propres photos, ADR 0036).
 */
function assertContext(context: ItemReactionContext): void {
  assertCanonicalUuid(context.itemId, 'Identifiant d’item');
  assertRevision(context.itemRevision);
  assertCanonicalUuid(context.senderId, 'Identifiant de l’expéditeur');
  assertCanonicalUuid(context.authorId, 'Identifiant de l’auteur');
  if (context.senderId === context.authorId) {
    throw new CryptoError('INVALID_INPUT', 'L’auteur ne peut pas être l’expéditeur.');
  }
}

/**
 * Construit le message canonique signé par l'auteur d'une réaction.
 *
 * Exportée pour les tests (vecteurs du message canonique) ; les applications
 * passent par `sealItemReaction` et `openItemReaction`.
 *
 * @param sodium - Implémentation libsodium (empreintes des scellés).
 * @param fields - Contexte, révision et scellés.
 * @returns Les octets exacts signés.
 * @throws {CryptoError} `INVALID_INPUT` si un identifiant, la révision ou la
 *   taille d'un scellé est invalide ; `OPERATION_FAILED` si libsodium échoue.
 * @example
 * ```ts
 * const message = encodeItemReactionForSignature(sodium, {
 *   context: { itemId, itemRevision, senderId, authorId }, revision: 1, sealedForSender, sealedForAuthor,
 * });
 * ```
 */
export function encodeItemReactionForSignature(
  sodium: SodiumBackend,
  fields: ItemReactionSignatureFields,
): Uint8Array {
  assertContext(fields.context);
  // Révision sur 4 octets : même borne que les items et les titres.
  assertRevision(fields.revision);
  assertLength(fields.sealedForSender, SEALED_ITEM_REACTION_BYTES, 'Réaction scellée (expéditeur)');
  assertLength(fields.sealedForAuthor, SEALED_ITEM_REACTION_BYTES, 'Réaction scellée (auteur)');
  // crypto_generichash (BLAKE2b-256) de chaque scellé : la signature couvre
  // exactement ces octets.
  const hash = (sealed: Uint8Array): Uint8Array =>
    guardSodium(
      () => sodium.genericHash(HASH_BYTES, sealed),
      'Échec du calcul de l’empreinte de la réaction.',
    );
  return concatBytes(
    lengthPrefixed(utf8(DOMAIN.itemReaction)),
    lengthPrefixed(utf8(fields.context.itemId)),
    // Révision de la photo sur 4 octets fixes.
    uint32(fields.context.itemRevision),
    lengthPrefixed(utf8(fields.context.senderId)),
    lengthPrefixed(utf8(fields.context.authorId)),
    // Révision sur 4 octets fixes : taille constante, pas d'ambiguïté.
    uint32(fields.revision),
    lengthPrefixed(hash(fields.sealedForSender)),
    lengthPrefixed(hash(fields.sealedForAuthor)),
  );
}

/**
 * Scelle et signe une réaction pour l'expéditeur de la photo et pour son
 * auteur.
 *
 * @param sodium - Implémentation libsodium de la plateforme.
 * @param input - Contexte, révision, contenu et clés.
 * @returns La réaction scellée et signée, à envoyer au serveur.
 * @throws {CryptoError} `INVALID_INPUT` si un champ est invalide (contenu
 *   vide, texte trop long, identifiant non canonique, auteur égal à
 *   l'expéditeur, clé mal formée) ; `OPERATION_FAILED` en cas d'échec
 *   inattendu de libsodium.
 * @example
 * ```ts
 * const sealed = crypto.sealItemReaction({
 *   context: { itemId, itemRevision: item.revision, senderId: item.senderId, authorId: myUserId },
 *   revision: previous === null ? 1 : previous.revision + 1,
 *   content: { emoji: '❤️', comment: 'Magnifique !' },
 *   senderEncryptionPublicKey,
 *   authorEncryptionPublicKey: myKeys.encryption.publicKey,
 *   authorSigningPrivateKey: myKeys.signing.privateKey,
 * });
 * ```
 */
export function sealItemReaction(
  sodium: SodiumBackend,
  input: SealItemReactionInput,
): SealedItemReaction {
  // Tout est validé AVANT le moindre scellement.
  assertContext(input.context);
  assertRevision(input.revision);
  assertLength(
    input.senderEncryptionPublicKey,
    BOX_PUBLIC_KEY_BYTES,
    'Clé publique de l’expéditeur',
  );
  assertLength(input.authorEncryptionPublicKey, BOX_PUBLIC_KEY_BYTES, 'Clé publique de l’auteur');
  assertLength(input.authorSigningPrivateKey, SIGN_PRIVATE_KEY_BYTES, 'Clé privée de signature');
  const emoji = encodeOptionalText(input.content.emoji, MAX_REACTION_EMOJI_CHARACTERS, 'Emoji');
  const comment = encodeOptionalText(input.content.comment, MAX_REACTION_COMMENT_CHARACTERS, 'Mot');
  if (emoji.length === 0 && comment.length === 0) {
    throw new CryptoError('INVALID_INPUT', 'Réaction vide : emoji ou mot attendu.');
  }
  const padded = padReaction(emoji, comment);
  try {
    // crypto_box_seal : paire éphémère neuve pour chaque scellé ; seul le
    // détenteur de la clé privée correspondante l'ouvrira.
    const sealedForSender = guardSodium(
      () => sodium.boxSeal(padded, input.senderEncryptionPublicKey),
      'Échec du scellement de la réaction.',
    );
    const sealedForAuthor = guardSodium(
      () => sodium.boxSeal(padded, input.authorEncryptionPublicKey),
      'Échec du scellement de la réaction.',
    );
    const message = encodeItemReactionForSignature(sodium, {
      context: input.context,
      revision: input.revision,
      sealedForSender,
      sealedForAuthor,
    });
    // crypto_sign_detached : signature Ed25519 déterministe du message.
    const signature = guardSodium(
      () => sodium.signDetached(message, input.authorSigningPrivateKey),
      'Échec de la signature de la réaction.',
    );
    return { revision: input.revision, sealedForSender, sealedForAuthor, signature };
  } finally {
    // Le contenu en clair n'existe plus qu'en scellés (au mieux : voir `wipe`).
    sodium.wipe(padded);
    sodium.wipe(emoji);
    sodium.wipe(comment);
  }
}

/** Paramètres de `openItemReaction`. */
export interface OpenItemReactionInput {
  /** Contexte attendu (item affiché, son expéditeur, l'auteur annoncé). */
  readonly expected: ItemReactionContext;
  /** Réaction reçue du serveur. */
  readonly reaction: SealedItemReaction;
  /** Qui lit : l'expéditeur ouvre sa copie, l'auteur la sienne. */
  readonly reader: 'sender' | 'author';
  /** Paire de clés X25519 du lecteur. */
  readonly readerEncryptionKeyPair: SodiumKeyPair;
  /**
   * Clé publique Ed25519 de l'auteur : celle du coffre local si je suis
   * l'auteur, celle du contact (empreinte vérifiée à l'étape 4) sinon.
   */
  readonly authorSigningPublicKey: Uint8Array;
  /**
   * Plus haute révision déjà vue sur cet appareil pour cette réaction (clé
   * `item@itemRevision/author`, réactions et tombes confondues) ; 1 si
   * aucune. Une révision inférieure est un rejeu. Obligatoire, comme pour
   * les titres : un champ facultatif s'oublie.
   */
  readonly minimumRevision: number;
}

/**
 * Vérifie puis ouvre une réaction.
 *
 * Ordre imposé : (0) paramètres de l'application bien formés, (1) signature
 * de l'auteur valide pour cet item, cet expéditeur, cet auteur, cette
 * révision et ces deux scellés, (2) révision pas plus ancienne qu'une
 * révision déjà vue, (3) ouverture de la copie du lecteur, (4) contrôle
 * strict du remplissage, (5) effacement du bloc ouvert.
 *
 * @param sodium - Implémentation libsodium de la plateforme.
 * @param input - Réaction reçue, contexte attendu et clés.
 * @returns Le contenu en clair.
 * @throws {CryptoError} `INVALID_SIGNATURE` si la signature est invalide
 *   (autre item, autre expéditeur, autre auteur, autre révision, scellé
 *   altéré) ; `STALE_REVISION` si la révision est plus ancienne qu'une
 *   révision déjà vue ; `DECRYPTION_FAILED` si la copie ne s'ouvre pas ou si
 *   son contenu n'a pas la forme attendue ; `INVALID_INPUT` si un paramètre
 *   de l'application est mal formé ; `OPERATION_FAILED` en cas d'échec
 *   inattendu de libsodium.
 * @example
 * ```ts
 * const content = crypto.openItemReaction({
 *   expected: { itemId, itemRevision: item.revision, senderId: myUserId, authorId: row.authorId },
 *   reaction,
 *   reader: 'sender',
 *   readerEncryptionKeyPair: myKeys.encryption,
 *   authorSigningPublicKey: contactSigningKey,
 *   minimumRevision: 1,
 * });
 * ```
 */
export function openItemReaction(
  sodium: SodiumBackend,
  input: OpenItemReactionInput,
): ItemReactionContent {
  const { expected, reaction } = input;
  // (0) Paramètres de l'application : une forme inattendue est une erreur de
  // programmation, signalée comme telle.
  assertContext(expected);
  assertRevision(input.minimumRevision);
  // Relu comme inconnu : l'appelant JavaScript (mobile, tests) n'est pas
  // tenu par le type.
  const reader: unknown = input.reader;
  if (reader !== 'sender' && reader !== 'author') {
    throw new CryptoError('INVALID_INPUT', 'Lecteur inconnu.');
  }
  assertLength(input.authorSigningPublicKey, SIGN_PUBLIC_KEY_BYTES, 'Clé publique de signature');
  assertLength(input.readerEncryptionKeyPair.publicKey, BOX_PUBLIC_KEY_BYTES, 'Clé publique');
  assertLength(input.readerEncryptionKeyPair.privateKey, BOX_PRIVATE_KEY_BYTES, 'Clé privée');

  // (1) Signature : la révision, les scellés et la signature viennent du
  // serveur ; toute forme inattendue vaut « signature invalide ».
  const invalidSignature = new CryptoError(
    'INVALID_SIGNATURE',
    'Signature de la réaction invalide.',
  );
  if (
    !(reaction.signature instanceof Uint8Array) ||
    reaction.signature.length !== SIGNATURE_BYTES
  ) {
    throw invalidSignature;
  }
  let message: Uint8Array;
  try {
    message = encodeItemReactionForSignature(sodium, {
      context: expected,
      revision: reaction.revision,
      sealedForSender: reaction.sealedForSender,
      sealedForAuthor: reaction.sealedForAuthor,
    });
  } catch (error) {
    // Une panne de libsodium reste une panne ; une donnée mal formée du
    // serveur est une signature invalide.
    if (error instanceof CryptoError && error.code === 'OPERATION_FAILED') {
      throw error;
    }
    throw invalidSignature;
  }
  // crypto_sign_verify_detached : vérification Ed25519 stricte.
  const valid = guardSodium(
    () => sodium.verifyDetached(reaction.signature, message, input.authorSigningPublicKey),
    'Échec de la vérification de la réaction.',
  );
  if (!valid) {
    throw invalidSignature;
  }
  // (2) Rejeu d'une ancienne réaction (révision désormais authentique).
  if (reaction.revision < input.minimumRevision) {
    throw new CryptoError('STALE_REVISION', 'Réaction plus ancienne que la dernière vue.');
  }
  // (3) crypto_box_seal_open : vérifie l'étiquette avant de rendre le bloc.
  const sealed = input.reader === 'sender' ? reaction.sealedForSender : reaction.sealedForAuthor;
  let padded: Uint8Array;
  try {
    padded = sodium.boxSealOpen(
      sealed,
      input.readerEncryptionKeyPair.publicKey,
      input.readerEncryptionKeyPair.privateKey,
    );
  } catch {
    throw new CryptoError('DECRYPTION_FAILED', 'Réaction chiffrée invalide.');
  }
  // (4) et (5)
  try {
    return unpadReaction(padded);
  } finally {
    sodium.wipe(padded);
  }
}

/** Champs signés du retrait d'une réaction. */
interface ItemReactionRemovalFields {
  readonly context: ItemReactionContext;
  readonly revision: number;
}

/**
 * Construit le message canonique signé par l'auteur qui retire sa réaction.
 *
 * Exportée pour les tests ; les applications passent par
 * `signItemReactionRemoval` et `verifyItemReactionRemoval`.
 *
 * @param fields - Contexte et révision de la tombe.
 * @returns Les octets exacts signés.
 * @throws {CryptoError} `INVALID_INPUT` si un identifiant ou une révision est
 *   invalide.
 * @example
 * ```ts
 * const message = encodeItemReactionRemovalForSignature({ context, revision: 3 });
 * ```
 */
export function encodeItemReactionRemovalForSignature(
  fields: ItemReactionRemovalFields,
): Uint8Array {
  assertContext(fields.context);
  assertRevision(fields.revision);
  // Domaine distinct de `itemReaction` : une tombe ne peut jamais passer pour
  // une réaction, ni l'inverse.
  return concatBytes(
    lengthPrefixed(utf8(DOMAIN.itemReactionRemoval)),
    lengthPrefixed(utf8(fields.context.itemId)),
    uint32(fields.context.itemRevision),
    lengthPrefixed(utf8(fields.context.senderId)),
    lengthPrefixed(utf8(fields.context.authorId)),
    uint32(fields.revision),
  );
}

/** Paramètres de `signItemReactionRemoval`. */
export interface SignItemReactionRemovalInput {
  /** Item, expéditeur et auteur. */
  readonly context: ItemReactionContext;
  /** Révision de la tombe : celle de la réaction retirée + 1. */
  readonly revision: number;
  /** Clé privée Ed25519 de l'auteur (64 octets). */
  readonly authorSigningPrivateKey: Uint8Array;
}

/**
 * Signe le retrait d'une réaction (tombe).
 *
 * @param sodium - Implémentation libsodium de la plateforme.
 * @param input - Contexte, révision et clé de l'auteur.
 * @returns La signature (64 octets).
 * @throws {CryptoError} `INVALID_INPUT` si un champ est invalide ;
 *   `OPERATION_FAILED` si libsodium échoue.
 * @example
 * ```ts
 * const signature = crypto.signItemReactionRemoval({ context, revision: previous.revision + 1, authorSigningPrivateKey });
 * ```
 */
export function signItemReactionRemoval(
  sodium: SodiumBackend,
  input: SignItemReactionRemovalInput,
): Uint8Array {
  assertLength(input.authorSigningPrivateKey, SIGN_PRIVATE_KEY_BYTES, 'Clé privée de signature');
  const message = encodeItemReactionRemovalForSignature(input);
  // crypto_sign_detached : signature Ed25519 déterministe du message.
  return guardSodium(
    () => sodium.signDetached(message, input.authorSigningPrivateKey),
    'Échec de la signature du retrait.',
  );
}

/** Paramètres de `verifyItemReactionRemoval`. */
export interface VerifyItemReactionRemovalInput {
  /** Contexte attendu. */
  readonly expected: ItemReactionContext;
  /** Révision de la tombe reçue du serveur. */
  readonly revision: number;
  /** Signature reçue du serveur. */
  readonly signature: Uint8Array;
  /** Clé publique Ed25519 de l'auteur (coffre local ou contact vérifié). */
  readonly authorSigningPublicKey: Uint8Array;
  /**
   * Plus haute révision déjà vue sur cet appareil (même clé
   * `item@itemRevision/author` que pour `openItemReaction`) ; 1 si aucune.
   */
  readonly minimumRevision: number;
}

/**
 * Vérifie le retrait signé d'une réaction (tombe).
 *
 * Ordre : paramètres de l'application, signature, puis révision (comme
 * `openItemReaction`).
 *
 * @param sodium - Implémentation libsodium de la plateforme.
 * @param input - Tombe reçue, contexte attendu et clé de l'auteur.
 * @throws {CryptoError} `INVALID_SIGNATURE` si la signature ou une donnée du
 *   serveur est invalide ; `STALE_REVISION` si la révision est plus ancienne
 *   qu'une révision déjà vue ; `INVALID_INPUT` si un paramètre de
 *   l'application est mal formé ; `OPERATION_FAILED` si libsodium échoue.
 * @example
 * ```ts
 * crypto.verifyItemReactionRemoval({ expected, revision, signature, authorSigningPublicKey, minimumRevision: 1 });
 * ```
 */
export function verifyItemReactionRemoval(
  sodium: SodiumBackend,
  input: VerifyItemReactionRemovalInput,
): void {
  assertContext(input.expected);
  assertRevision(input.minimumRevision);
  assertLength(input.authorSigningPublicKey, SIGN_PUBLIC_KEY_BYTES, 'Clé publique de signature');
  const invalidSignature = new CryptoError('INVALID_SIGNATURE', 'Signature du retrait invalide.');
  if (!(input.signature instanceof Uint8Array) || input.signature.length !== SIGNATURE_BYTES) {
    throw invalidSignature;
  }
  let message: Uint8Array;
  try {
    message = encodeItemReactionRemovalForSignature({
      context: input.expected,
      revision: input.revision,
    });
  } catch {
    // Révision du serveur mal formée : signature invalide.
    throw invalidSignature;
  }
  // crypto_sign_verify_detached : vérification Ed25519 stricte.
  const valid = guardSodium(
    () => sodium.verifyDetached(input.signature, message, input.authorSigningPublicKey),
    'Échec de la vérification du retrait.',
  );
  if (!valid) {
    throw invalidSignature;
  }
  if (input.revision < input.minimumRevision) {
    throw new CryptoError('STALE_REVISION', 'Retrait plus ancien que la dernière révision vue.');
  }
}
