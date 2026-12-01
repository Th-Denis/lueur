/**
 * Coffre local des clés privées sur le web (étape 3c-1, décision 1 de
 * l'étape 3 validée par Thibaut le 2026-11-28, ADR 0011).
 *
 * Rôle : garder les clés privées du compte sur l'appareil, chiffrées au repos
 * dans IndexedDB, pour signer et déchiffrer sans redemander la phrase de
 * récupération à chaque visite.
 *
 * Construction :
 * - une clé AES-GCM de 256 bits est créée par WebCrypto avec
 *   `extractable: false` : le navigateur la garde et ne la rend jamais, ni au
 *   JavaScript de la page, ni à une extension, ni à une copie de la base
 *   IndexedDB (seule une référence opaque y est stockée) ;
 * - les clés privées sont sérialisées (format v1, 161 octets), chiffrées par
 *   AES-GCM avec un nonce de 12 octets tiré par libsodium
 *   (`randombytes_buf`), et des données associées liées au compte
 *   (`lueur/local-key-vault/v1|<userId>`) : un enregistrement ne peut pas être
 *   recopié sous un autre compte ;
 * - la sérialisation en clair est effacée dès le chiffrement ;
 * - deux emplacements par compte : `active` (clés publiées) et `pending`
 *   (clés tout juste générées, pas encore publiées). Pourquoi (relecture de
 *   sécurité 3c-1, N1) : sans emplacement d'attente, une génération dans un
 *   second onglet, ou un premier jeu usurpé déjà publié, écraserait les clés
 *   actives de l'appareil avant que la publication n'échoue. Les clés en
 *   attente ne deviennent actives qu'après une publication réussie
 *   (`promotePending`) ; l'emplacement fait partie des données associées, un
 *   enregistrement ne peut donc pas être déplacé d'un emplacement à l'autre
 *   sans passer par cette promotion ;
 * - un troisième emplacement, `recovery-phrase` (ADR 0027, D2) : la phrase de
 *   récupération que l'utilisateur a choisi de noter « plus tard ». Pourquoi
 *   c'est acceptable : quiconque peut ouvrir ce coffre a déjà les clés
 *   privées, la phrase ne lui donne rien de plus. Elle est chiffrée
 *   exactement comme les clés (clé AES-GCM non extractable neuve, nonce
 *   libsodium), sous des données associées propres à cet emplacement
 *   (`…|<userId>|recovery-phrase`), et liée à la clé publique de signature du
 *   jeu qu'elle sauvegarde : une phrase restée d'une tentative abandonnée
 *   n'est jamais présentée pour un autre jeu de clés (elle n'ouvrirait pas la
 *   sauvegarde publiée). Elle est rangée sous forme de 12 index de mots, pas
 *   de texte : aucun décodage de texte à la relecture, et un index relu
 *   désigne forcément un mot de la liste.
 *
 * EXCEPTION ÉTROITE À LA RÈGLE 2 (ADR 0011) : AES-GCM vient de WebCrypto et
 * non de libsodium, parce que seul WebCrypto sait créer une clé NON
 * EXTRACTABLE gardée par le navigateur. Le code reste dans packages/crypto.
 *
 * Limite documentée : un script qui s'exécuterait dans la page (XSS actif)
 * pourrait demander au navigateur de déchiffrer le coffre et lire les clés en
 * mémoire. Le coffre protège des copies du disque et de la base IndexedDB, pas
 * d'un attaquant qui contrôle la page (d'où la CSP stricte).
 *
 * Documentation :
 * - clé non extractable : https://developer.mozilla.org/docs/Web/API/SubtleCrypto/generateKey
 * - AES-GCM : https://developer.mozilla.org/docs/Web/API/AesGcmParams
 * - aléa du nonce : https://doc.libsodium.org/generating_random_data
 * - effacement : https://doc.libsodium.org/memory_management
 */
import { assertCanonicalUuid, assertLength, concatBytes, utf8 } from '../bytes';
import {
  BOX_PRIVATE_KEY_BYTES,
  BOX_PUBLIC_KEY_BYTES,
  RECOVERY_PHRASE_WORD_COUNT,
  SIGN_PRIVATE_KEY_BYTES,
  SIGN_PUBLIC_KEY_BYTES,
} from '../constants';
import { CryptoError, guardRandom } from '../errors';
import type { UserKeyPairs } from '../keys';
import { recoveryWordIndex, wordAtIndex } from '../recovery';
import type { SodiumBackend } from '../sodium/sodium-backend';

/** Version du format sérialisé des clés privées. */
const VAULT_FORMAT_VERSION = 1;

/** Étiquette de domaine des données associées. */
const VAULT_DOMAIN = 'lueur/local-key-vault/v1';

/**
 * Taille du nonce AES-GCM recommandée (96 bits, NIST SP 800-38D).
 * Pourquoi un nonce aléatoire suffit ici : chaque enregistrement a sa propre
 * clé, neuve ; une même clé ne chiffre donc qu'un seul message, et aucune
 * collision de nonce n'est possible sous une même clé.
 */
const AES_GCM_IV_BYTES = 12;

/** Taille de la sérialisation v1 : version puis les quatre clés. */
const SERIALIZED_BYTES =
  1 + BOX_PRIVATE_KEY_BYTES + BOX_PUBLIC_KEY_BYTES + SIGN_PRIVATE_KEY_BYTES + SIGN_PUBLIC_KEY_BYTES;

/** Version du format sérialisé de la phrase à noter (ADR 0027). */
const PHRASE_FORMAT_VERSION = 1;

/** Octets par index de mot : 11 bits, rangés sur 2 octets (gros-boutiste). */
const PHRASE_INDEX_BYTES = 2;

/** Plus grand index de mot valide (liste de 2 048 mots). */
const MAX_WORD_INDEX = 2047;

/**
 * Taille de la sérialisation v1 de la phrase : version, clé publique de
 * signature du jeu sauvegardé (32), puis 12 index de 2 octets, soit 57 octets.
 */
const PHRASE_SERIALIZED_BYTES =
  1 + SIGN_PUBLIC_KEY_BYTES + RECOVERY_PHRASE_WORD_COUNT * PHRASE_INDEX_BYTES;

/** Enregistrement stocké pour un compte. */
export interface KeyVaultRecord {
  /** Version du format. */
  readonly version: number;
  /** Clé AES-GCM non extractable (référence opaque gardée par le navigateur). */
  readonly wrappingKey: CryptoKey;
  /** Nonce AES-GCM (12 octets). */
  readonly iv: Uint8Array;
  /** Contenu chiffré (avec l'étiquette AES-GCM de 16 octets). */
  readonly ciphertext: Uint8Array;
}

/**
 * Stockage des enregistrements (IndexedDB sur le web, doublure en mémoire
 * dans les tests). La clé de stockage est `<userId>` pour l'emplacement actif,
 * `<userId>#pending` pour l'emplacement en attente et
 * `<userId>#recovery-phrase` pour la phrase à noter. Une erreur du stockage
 * peut être quelconque : le coffre la remplace par une `CryptoError` sans
 * détail.
 */
export interface KeyVaultStorage {
  /** Lit l'enregistrement d'une clé de stockage, ou `undefined`. */
  get(userId: string): Promise<KeyVaultRecord | undefined>;
  /** Écrit (ou remplace) l'enregistrement d'une clé de stockage. */
  put(userId: string, record: KeyVaultRecord): Promise<void>;
  /** Supprime l'enregistrement d'une clé de stockage (sans erreur s'il n'existe pas). */
  delete(userId: string): Promise<void>;
}

/** Emplacement du coffre : clés publiées, ou clés en attente de publication. */
export type KeyVaultSlot = 'active' | 'pending';

/**
 * Emplacement interne : ceux des clés, plus celui de la phrase à noter
 * (ADR 0027). Non exporté : la phrase a ses propres méthodes.
 */
type VaultSlot = KeyVaultSlot | 'recovery-phrase';

/**
 * Phrase de récupération à noter « plus tard » (ADR 0027, D2).
 *
 * Pourquoi la clé publique de signature : elle désigne le jeu de clés dont la
 * sauvegarde publiée est chiffrée par cette phrase. La relecture ne rend la
 * phrase que si ce jeu est celui de l'emplacement actif.
 */
export interface PendingRecoveryPhrase {
  /** Les 12 mots, dans l'ordre (avec leurs accents à la relecture). */
  readonly words: readonly string[];
  /** Clé publique de signature (32 octets) du jeu sauvegardé par cette phrase. */
  readonly signingPublicKey: Uint8Array;
}

/**
 * Résultat de la relecture de la phrase à noter (relecture de sécurité
 * ADR 0027, N2) : discriminé, pour que l'appelant n'efface l'emplacement que
 * lorsque la phrase est réellement périmée.
 *
 * - `absent` : aucun emplacement ;
 * - `no_active_keys` : une phrase existe, mais cet appareil n'a pas (ou plus)
 *   de clés actives pour la comparer ; elle n'est pas montrée, et ne doit
 *   PAS être effacée (elle peut encore valoir pour un jeu en cours de
 *   publication) ;
 * - `stale` : clés actives présentes, mais d'un autre jeu que celui que la
 *   phrase sauvegarde (tentative abandonnée) : la phrase n'ouvrirait pas la
 *   sauvegarde publiée ;
 * - `ok` : la phrase sauvegarde le jeu actif.
 */
export type PendingRecoveryPhraseLookup =
  | { readonly status: 'absent' }
  | { readonly status: 'no_active_keys' }
  | { readonly status: 'stale' }
  | { readonly status: 'ok'; readonly phrase: PendingRecoveryPhrase };

/**
 * Coffre local des clés d'un appareil.
 *
 * Toutes les méthodes rejettent avec une `CryptoError` :
 * `INVALID_INPUT` si `userId` n'est pas un UUID canonique (ou si une clé ou
 * la phrase est mal formée, à l'écriture) ; `OPERATION_FAILED` si le stockage
 * ou WebCrypto échoue ; `RANDOM_SOURCE_UNAVAILABLE` si l'aléa du nonce manque
 * (écriture) ; `DECRYPTION_FAILED` si un enregistrement relu est altéré,
 * recopié d'un autre compte ou d'un autre emplacement (lecture).
 *
 * @example
 * ```ts
 * await vault.savePending(userId, keys);      // avant la publication
 * if (published) await vault.promotePending(userId);
 * else await vault.discardPending(userId);
 * ```
 */
export interface KeyVault {
  /**
   * Chiffre et enregistre les clés ACTIVES d'un compte (remplace l'existant).
   *
   * @throws {CryptoError} `INVALID_INPUT`, `OPERATION_FAILED`,
   *   `RANDOM_SOURCE_UNAVAILABLE`.
   */
  save(userId: string, keys: UserKeyPairs): Promise<void>;
  /**
   * Relit les clés actives d'un compte, ou `null` si l'appareil n'en a pas.
   * L'appelant efface (`wipe`) les clés privées renvoyées après usage.
   *
   * @throws {CryptoError} `DECRYPTION_FAILED` si l'enregistrement est altéré ;
   *   `OPERATION_FAILED` si le stockage échoue ; `INVALID_INPUT`.
   */
  load(userId: string): Promise<UserKeyPairs | null>;
  /**
   * Indique seulement si des clés ACTIVES existent pour ce compte, sans les
   * déchiffrer (ADR 0032 ; relecture 0031, N2) : détection d'une application
   * installée au coffre vide, sans mettre de clé privée en mémoire.
   *
   * @throws {CryptoError} `OPERATION_FAILED`, `INVALID_INPUT`.
   */
  hasActiveKeys(userId: string): Promise<boolean>;
  /**
   * Enregistre des clés EN ATTENTE de publication (les clés actives restent
   * intactes). Mêmes erreurs que `save`.
   */
  savePending(userId: string, keys: UserKeyPairs): Promise<void>;
  /** Relit les clés en attente, ou `null`. Mêmes erreurs que `load`. */
  loadPending(userId: string): Promise<UserKeyPairs | null>;
  /**
   * Après une publication réussie : les clés en attente deviennent actives
   * (rechiffrées sous les données associées de l'emplacement actif).
   *
   * @returns `false` s'il n'y avait aucune clé en attente.
   * @throws {CryptoError} erreurs de `load` et de `save`.
   */
  promotePending(userId: string): Promise<boolean>;
  /**
   * Oublie les clés en attente (publication refusée).
   *
   * @throws {CryptoError} `OPERATION_FAILED`, `INVALID_INPUT`.
   */
  discardPending(userId: string): Promise<void>;
  /**
   * Oublie toutes les clés d'un compte (appareil partagé, révocation), et la
   * phrase à noter : sur un appareil partagé, elle ouvrirait la sauvegarde.
   *
   * @throws {CryptoError} `OPERATION_FAILED`, `INVALID_INPUT`.
   */
  remove(userId: string): Promise<void>;
  /**
   * Garde la phrase de récupération à noter plus tard (ADR 0027, D2),
   * chiffrée dans son emplacement (remplace l'existant).
   *
   * @throws {CryptoError} `INVALID_INPUT` (compte, phrase qui ne compte pas
   *   12 mots de la liste, clé publique qui n'a pas 32 octets) ;
   *   `OPERATION_FAILED` ; `RANDOM_SOURCE_UNAVAILABLE`.
   */
  savePendingRecoveryPhrase(userId: string, phrase: PendingRecoveryPhrase): Promise<void>;
  /**
   * Relit la phrase à noter (voir `PendingRecoveryPhraseLookup`) : la phrase
   * n'est rendue (`ok`) que si elle sauvegarde le jeu de clés actif.
   *
   * @throws {CryptoError} `DECRYPTION_FAILED` si l'enregistrement (phrase ou
   *   clés actives) est altéré ou illisible ; `OPERATION_FAILED` ;
   *   `INVALID_INPUT`.
   */
  loadPendingRecoveryPhrase(userId: string): Promise<PendingRecoveryPhraseLookup>;
  /**
   * Indique seulement si l'emplacement de la phrase existe, sans le
   * déchiffrer (bandeau « Notez votre phrase de récupération »).
   *
   * @throws {CryptoError} `OPERATION_FAILED`, `INVALID_INPUT`.
   */
  hasPendingRecoveryPhrase(userId: string): Promise<boolean>;
  /**
   * Efface la phrase à noter (ressaisie réussie, phrase périmée ou illisible).
   *
   * @throws {CryptoError} `OPERATION_FAILED`, `INVALID_INPUT`.
   */
  clearPendingRecoveryPhrase(userId: string): Promise<void>;
}

/** Dépendances du coffre (injectées pour les tests). */
export interface KeyVaultDependencies {
  /** libsodium : aléa du nonce et effacement des tampons. */
  readonly sodium: SodiumBackend;
  /** WebCrypto (`crypto.subtle`). */
  readonly subtle: SubtleCrypto;
  /** Stockage des enregistrements. */
  readonly storage: KeyVaultStorage;
}

/**
 * Sérialise les clés (format v1).
 *
 * @param keys - Paires de clés du compte.
 * @returns 161 octets, à effacer après usage.
 */
function serializeKeys(keys: UserKeyPairs): Uint8Array {
  assertLength(keys.encryption.privateKey, BOX_PRIVATE_KEY_BYTES, 'Clé privée de chiffrement');
  assertLength(keys.encryption.publicKey, BOX_PUBLIC_KEY_BYTES, 'Clé publique de chiffrement');
  assertLength(keys.signing.privateKey, SIGN_PRIVATE_KEY_BYTES, 'Clé privée de signature');
  assertLength(keys.signing.publicKey, SIGN_PUBLIC_KEY_BYTES, 'Clé publique de signature');
  return concatBytes(
    Uint8Array.of(VAULT_FORMAT_VERSION),
    keys.encryption.privateKey,
    keys.encryption.publicKey,
    keys.signing.privateKey,
    keys.signing.publicKey,
  );
}

/**
 * Relit une sérialisation v1.
 *
 * @param bytes - Octets déchiffrés.
 * @returns Les paires de clés (copies indépendantes de `bytes`).
 * @throws {CryptoError} `DECRYPTION_FAILED` si la taille ou la version ne
 *   correspondent pas.
 */
function deserializeKeys(bytes: Uint8Array): UserKeyPairs {
  if (bytes.length !== SERIALIZED_BYTES || bytes[0] !== VAULT_FORMAT_VERSION) {
    throw new CryptoError('DECRYPTION_FAILED', 'Coffre local illisible.');
  }
  let offset = 1;
  /**
   * Copie le champ suivant.
   *
   * @param length - Taille du champ.
   * @returns Une copie du champ.
   */
  const take = (length: number): Uint8Array => {
    const field = bytes.slice(offset, offset + length);
    offset += length;
    return field;
  };
  const encryptionPrivate = take(BOX_PRIVATE_KEY_BYTES);
  const encryptionPublic = take(BOX_PUBLIC_KEY_BYTES);
  const signingPrivate = take(SIGN_PRIVATE_KEY_BYTES);
  const signingPublic = take(SIGN_PUBLIC_KEY_BYTES);
  return {
    encryption: { privateKey: encryptionPrivate, publicKey: encryptionPublic },
    signing: { privateKey: signingPrivate, publicKey: signingPublic },
  };
}

/**
 * Sérialise la phrase à noter (format v1, ADR 0027).
 *
 * Format : version (1 octet), clé publique de signature (32 octets), puis
 * l'index de chacun des 12 mots sur 2 octets, poids fort d'abord.
 *
 * @param phrase - Mots et clé publique de signature.
 * @returns 57 octets, à effacer après usage.
 * @throws {CryptoError} `INVALID_INPUT` si la phrase ne compte pas 12 mots de
 *   la liste, ou si la clé publique n'a pas 32 octets. Le message ne cite
 *   jamais un mot.
 */
function serializePhrase(phrase: PendingRecoveryPhrase): Uint8Array {
  assertLength(phrase.signingPublicKey, SIGN_PUBLIC_KEY_BYTES, 'Clé publique de signature');
  // Référence typée gardée avant le contrôle : `Array.isArray` ferait de
  // `phrase.words` un `any[]`.
  const words: readonly string[] = phrase.words;
  // Valeur venue d'un appelant non typé : jamais de TypeError brut.
  if (!Array.isArray(phrase.words) || words.length !== RECOVERY_PHRASE_WORD_COUNT) {
    throw new CryptoError('INVALID_INPUT', 'Phrase de récupération invalide.');
  }
  const bytes = new Uint8Array(PHRASE_SERIALIZED_BYTES);
  // Octet 0 : version du format.
  bytes[0] = PHRASE_FORMAT_VERSION;
  // Octets 1 à 32 : clé publique de signature du jeu sauvegardé.
  bytes.set(phrase.signingPublicKey, 1);
  let offset = 1 + SIGN_PUBLIC_KEY_BYTES;
  for (const word of words) {
    let index: number;
    try {
      // Index du mot dans la liste (11 bits) ; un mot inconnu est refusé.
      index = recoveryWordIndex(word);
    } catch {
      // Effacement des index déjà écrits, puis erreur d'entrée sans détail.
      bytes.fill(0);
      throw new CryptoError('INVALID_INPUT', 'Phrase de récupération invalide.');
    }
    // Poids fort de l'index (3 bits utiles), puis poids faible.
    bytes[offset] = index >> 8;
    bytes[offset + 1] = index & 0xff;
    offset += PHRASE_INDEX_BYTES;
  }
  return bytes;
}

/**
 * Relit une sérialisation v1 de la phrase à noter.
 *
 * @param bytes - Octets déchiffrés.
 * @returns Les mots (avec leurs accents) et une copie de la clé publique.
 * @throws {CryptoError} `DECRYPTION_FAILED` si la taille, la version ou un
 *   index ne correspondent pas (12 mots de la liste exigés).
 */
function deserializePhrase(bytes: Uint8Array): PendingRecoveryPhrase {
  if (bytes.length !== PHRASE_SERIALIZED_BYTES || bytes[0] !== PHRASE_FORMAT_VERSION) {
    throw new CryptoError('DECRYPTION_FAILED', 'Coffre local illisible.');
  }
  // Copie indépendante : le clair est effacé par l'appelant.
  const signingPublicKey = bytes.slice(1, 1 + SIGN_PUBLIC_KEY_BYTES);
  // Vue sur les mêmes octets (aucune copie) pour lire les index de 16 bits.
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const words: string[] = [];
  for (let position = 0; position < RECOVERY_PHRASE_WORD_COUNT; position += 1) {
    const offset = 1 + SIGN_PUBLIC_KEY_BYTES + position * PHRASE_INDEX_BYTES;
    // Index sur 2 octets, poids fort d'abord (`getUint16` est gros-boutiste
    // par défaut ; taille déjà vérifiée, donc jamais hors limites).
    const index = view.getUint16(offset);
    // Un index au-delà de la liste : enregistrement non conforme.
    if (index > MAX_WORD_INDEX) {
      throw new CryptoError('DECRYPTION_FAILED', 'Coffre local illisible.');
    }
    words.push(wordAtIndex(index));
  }
  return { words, signingPublicKey };
}

/**
 * Compare deux clés publiques (pas un secret : comparaison ordinaire).
 *
 * @param left - Première clé.
 * @param right - Seconde clé.
 * @returns `true` si les octets sont identiques.
 */
function samePublicKey(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

/**
 * Copie des octets dans un `ArrayBuffer` propre, seul type accepté par
 * WebCrypto (pas de `SharedArrayBuffer`).
 *
 * @param bytes - Octets à transmettre à WebCrypto.
 * @returns Une copie indépendante.
 */
function toBufferSource(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(bytes.length));
  copy.set(bytes);
  return copy;
}

/**
 * Données associées AES-GCM d'un compte et d'un emplacement.
 *
 * Pourquoi l'emplacement `active` n'est pas écrit : les enregistrements actifs
 * gardent le format d'origine (`lueur/local-key-vault/v1|<userId>`). Les
 * autres finissent par `|pending` ou `|recovery-phrase` ; l'identifiant est un
 * UUID canonique de longueur fixe, aucune confusion n'est donc possible.
 *
 * @param userId - Compte (UUID canonique).
 * @param slot - Emplacement.
 * @returns Les données associées, en UTF-8.
 */
function associatedData(userId: string, slot: VaultSlot): Uint8Array<ArrayBuffer> {
  const suffix = slot === 'active' ? '' : `|${slot}`;
  return toBufferSource(utf8(`${VAULT_DOMAIN}|${userId}${suffix}`));
}

/**
 * Clé de stockage d'un emplacement.
 *
 * @param userId - Compte.
 * @param slot - Emplacement.
 * @returns `<userId>`, `<userId>#pending` ou `<userId>#recovery-phrase`.
 */
function storageKey(userId: string, slot: VaultSlot): string {
  return slot === 'active' ? userId : `${userId}#${slot}`;
}

/**
 * Vérifie la forme d'un enregistrement relu (la base locale peut avoir été
 * altérée, par une extension par exemple) : jamais de `TypeError`, toujours
 * une `CryptoError` (relecture de sécurité 3c-1, N5).
 *
 * @param value - Valeur relue.
 * @returns L'enregistrement, typé.
 * @throws {CryptoError} `DECRYPTION_FAILED` si la forme est inattendue.
 */
function assertRecord(value: unknown): KeyVaultRecord {
  const record = value as Partial<KeyVaultRecord> | null;
  if (
    typeof record !== 'object' ||
    record?.version !== VAULT_FORMAT_VERSION ||
    typeof record.wrappingKey !== 'object' ||
    !(record.iv instanceof Uint8Array) ||
    record.iv.length !== AES_GCM_IV_BYTES ||
    !(record.ciphertext instanceof Uint8Array)
  ) {
    throw new CryptoError('DECRYPTION_FAILED', 'Coffre local illisible.');
  }
  return record as KeyVaultRecord;
}

/**
 * Crée le coffre local.
 *
 * Pourquoi des dépendances injectées : les tests Node fournissent le
 * WebCrypto de Node et un stockage en mémoire ; seul IndexedDB exige un vrai
 * navigateur (indexeddb-storage.ts).
 *
 * @param dependencies - libsodium, WebCrypto et stockage.
 * @returns Le coffre (aucune erreur à la création ; voir `KeyVault`).
 * @example
 * ```ts
 * const vault = createKeyVault({ sodium, subtle: crypto.subtle, storage });
 * await vault.save(userId, keys);
 * ```
 */
export function createKeyVault(dependencies: KeyVaultDependencies): KeyVault {
  const { sodium, subtle, storage } = dependencies;

  /**
   * Chiffre un clair et l'enregistre dans un emplacement. Le clair est
   * TOUJOURS effacé au retour, réussi ou non.
   *
   * @param userId - Compte (déjà vérifié par l'appelant).
   * @param slot - Emplacement.
   * @param plaintext - Clair, dans un `ArrayBuffer` propre (effacé ici).
   * @throws {CryptoError} `RANDOM_SOURCE_UNAVAILABLE`, `OPERATION_FAILED`.
   */
  async function seal(
    userId: string,
    slot: VaultSlot,
    plaintext: Uint8Array<ArrayBuffer>,
  ): Promise<void> {
    try {
      // Clé AES-GCM 256 bits NON extractable (`false`), limitée au chiffrement
      // et au déchiffrement : ni `exportKey` ni `wrapKey` ne peuvent en sortir
      // les octets. Une clé neuve à chaque écriture (voir AES_GCM_IV_BYTES).
      const wrappingKey = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
        'encrypt',
        'decrypt',
      ]);
      // Nonce unique : une nouvelle clé par enregistrement, nonce aléatoire
      // tiré par libsodium (randombytes_buf), pas par WebCrypto : l'exception
      // à la règle 2 reste limitée au seul chiffrement AES-GCM.
      const iv = toBufferSource(guardRandom(() => sodium.randomBytes(AES_GCM_IV_BYTES)));
      // AES-GCM : chiffre et authentifie (étiquette de 128 bits ajoutée en
      // fin de chiffré) le clair ET les données associées (compte, emplacement).
      const ciphertext = new Uint8Array(
        await subtle.encrypt(
          { name: 'AES-GCM', iv, additionalData: associatedData(userId, slot) },
          wrappingKey,
          plaintext,
        ),
      );
      // La CryptoKey est stockée telle quelle (clonage structuré d'IndexedDB) :
      // la base ne contient qu'une référence opaque, jamais ses octets.
      await storage.put(storageKey(userId, slot), {
        version: VAULT_FORMAT_VERSION,
        wrappingKey,
        iv,
        ciphertext,
      });
    } catch (error) {
      if (error instanceof CryptoError) {
        throw error;
      }
      // Aucune erreur brute du navigateur relayée (règle 5).
      throw new CryptoError('OPERATION_FAILED', 'Enregistrement du coffre local impossible.');
    } finally {
      // Le clair ne survit pas au chiffrement.
      sodium.wipe(plaintext);
    }
  }

  /**
   * Relit et déchiffre un emplacement.
   *
   * @param userId - Compte (déjà vérifié par l'appelant).
   * @param slot - Emplacement.
   * @returns Le clair (à effacer par l'appelant), ou `null` si l'emplacement
   *   est vide.
   * @throws {CryptoError} `OPERATION_FAILED`, `DECRYPTION_FAILED`.
   */
  async function unseal(userId: string, slot: VaultSlot): Promise<Uint8Array | null> {
    let stored: KeyVaultRecord | undefined;
    try {
      stored = await storage.get(storageKey(userId, slot));
    } catch {
      // Erreur brute du navigateur jamais relayée (règle 5).
      throw new CryptoError('OPERATION_FAILED', 'Lecture du coffre local impossible.');
    }
    // Emplacement vide : rien à relire (nouvel appareil, coffre effacé).
    if (stored === undefined) {
      return null;
    }
    // Forme vérifiée avant tout usage : la base locale n'est pas de confiance.
    const record = assertRecord(stored);
    try {
      // AES-GCM vérifie l'étiquette et les données associées : un
      // enregistrement altéré, recopié d'un autre compte ou d'un autre
      // emplacement est refusé.
      return new Uint8Array(
        await subtle.decrypt(
          {
            name: 'AES-GCM',
            iv: toBufferSource(record.iv),
            additionalData: associatedData(userId, slot),
          },
          record.wrappingKey,
          toBufferSource(record.ciphertext),
        ),
      );
    } catch {
      // Échec indistinct (étiquette, données associées, clé) : pas d'oracle.
      throw new CryptoError('DECRYPTION_FAILED', 'Coffre local illisible.');
    }
  }

  /**
   * Chiffre et enregistre des clés dans un emplacement.
   *
   * @param userId - Compte.
   * @param slot - Emplacement des clés.
   * @param keys - Clés à enregistrer (non effacées : elles restent à l'appelant).
   * @throws {CryptoError} `INVALID_INPUT`, `RANDOM_SOURCE_UNAVAILABLE`,
   *   `OPERATION_FAILED` (voir `KeyVault`).
   */
  async function write(userId: string, slot: KeyVaultSlot, keys: UserKeyPairs): Promise<void> {
    assertCanonicalUuid(userId, 'Identifiant du compte');
    // Copie dans un ArrayBuffer propre (exigé par WebCrypto), puis
    // effacement immédiat de la sérialisation d'origine.
    const serialized = serializeKeys(keys);
    const plaintext = toBufferSource(serialized);
    sodium.wipe(serialized);
    // `seal` efface la copie, réussi ou non.
    await seal(userId, slot, plaintext);
  }

  /**
   * Relit les clés d'un emplacement.
   *
   * @param userId - Compte.
   * @param slot - Emplacement des clés.
   * @returns Les clés, ou `null` si l'emplacement est vide.
   * @throws {CryptoError} `INVALID_INPUT`, `OPERATION_FAILED`,
   *   `DECRYPTION_FAILED` (voir `KeyVault`).
   */
  async function read(userId: string, slot: KeyVaultSlot): Promise<UserKeyPairs | null> {
    assertCanonicalUuid(userId, 'Identifiant du compte');
    const plaintext = await unseal(userId, slot);
    if (plaintext === null) {
      return null;
    }
    try {
      // Les clés renvoyées sont des copies indépendantes du clair…
      return deserializeKeys(plaintext);
    } finally {
      // … qui est effacé (sodium_memzero) dès la relecture, réussie ou non.
      sodium.wipe(plaintext);
    }
  }

  /**
   * Supprime un emplacement.
   *
   * @param userId - Compte.
   * @param slot - Emplacement.
   * @throws {CryptoError} `INVALID_INPUT`, `OPERATION_FAILED`.
   */
  async function erase(userId: string, slot: VaultSlot): Promise<void> {
    assertCanonicalUuid(userId, 'Identifiant du compte');
    try {
      await storage.delete(storageKey(userId, slot));
    } catch {
      throw new CryptoError('OPERATION_FAILED', 'Effacement du coffre local impossible.');
    }
  }

  return {
    save: (userId, keys) => write(userId, 'active', keys),
    load: (userId) => read(userId, 'active'),
    async hasActiveKeys(userId) {
      assertCanonicalUuid(userId, 'Identifiant du compte');
      try {
        // Existence seule : rien n'est déchiffré.
        return (await storage.get(storageKey(userId, 'active'))) !== undefined;
      } catch {
        throw new CryptoError('OPERATION_FAILED', 'Lecture du coffre local impossible.');
      }
    },
    savePending: (userId, keys) => write(userId, 'pending', keys),
    loadPending: (userId) => read(userId, 'pending'),
    async promotePending(userId) {
      const pending = await read(userId, 'pending');
      if (pending === null) {
        return false;
      }
      // Rechiffrées pour l'emplacement actif (données associées propres),
      // puis l'attente est vidée.
      // Ordre voulu : écrire l'actif AVANT d'effacer l'attente. Une
      // interruption entre les deux laisse des clés en double, jamais aucune.
      await write(userId, 'active', pending);
      await erase(userId, 'pending');
      return true;
    },
    discardPending: (userId) => erase(userId, 'pending'),
    async remove(userId) {
      // Tous les emplacements : sur un appareil partagé, des clés en attente
      // ou une phrase à noter oubliées seraient aussi exploitables que les
      // clés actives (la phrase ouvre la sauvegarde publiée).
      await erase(userId, 'pending');
      await erase(userId, 'recovery-phrase');
      await erase(userId, 'active');
    },
    async savePendingRecoveryPhrase(userId, phrase) {
      assertCanonicalUuid(userId, 'Identifiant du compte');
      // Même schéma que les clés : sérialisation, copie dans un ArrayBuffer
      // propre, effacement immédiat de l'original, puis `seal` (qui efface
      // la copie).
      const serialized = serializePhrase(phrase);
      const plaintext = toBufferSource(serialized);
      sodium.wipe(serialized);
      await seal(userId, 'recovery-phrase', plaintext);
    },
    async loadPendingRecoveryPhrase(userId) {
      assertCanonicalUuid(userId, 'Identifiant du compte');
      const plaintext = await unseal(userId, 'recovery-phrase');
      if (plaintext === null) {
        return { status: 'absent' };
      }
      let phrase: PendingRecoveryPhrase;
      try {
        // Mots validés à la relecture : 12 index de la liste, sinon refus.
        phrase = deserializePhrase(plaintext);
      } finally {
        // Le clair (index des mots) est effacé, réussi ou non.
        sodium.wipe(plaintext);
      }
      // La phrase ne vaut que pour le jeu actif : elle chiffre la sauvegarde
      // publiée de CE jeu. Sinon (tentative abandonnée, autres clés
      // restaurées), la montrer ferait noter une phrase inutile.
      const active = await read(userId, 'active');
      if (active === null) {
        // Rien à comparer : ni montrée, ni déclarée périmée.
        return { status: 'no_active_keys' };
      }
      // Seule la clé publique sert : les clés privées relues sont effacées.
      sodium.wipe(active.signing.privateKey);
      sodium.wipe(active.encryption.privateKey);
      return samePublicKey(active.signing.publicKey, phrase.signingPublicKey)
        ? { status: 'ok', phrase }
        : { status: 'stale' };
    },
    async hasPendingRecoveryPhrase(userId) {
      assertCanonicalUuid(userId, 'Identifiant du compte');
      try {
        // Existence seule : rien n'est déchiffré pour afficher le bandeau.
        return (await storage.get(storageKey(userId, 'recovery-phrase'))) !== undefined;
      } catch {
        throw new CryptoError('OPERATION_FAILED', 'Lecture du coffre local impossible.');
      }
    },
    clearPendingRecoveryPhrase: (userId) => erase(userId, 'recovery-phrase'),
  };
}
