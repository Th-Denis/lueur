/**
 * Phrase de récupération et sauvegarde chiffrée des clés privées (specs,
 * section 4 : « la clé privée est chiffrée avec une clé dérivée d'une phrase
 * de récupération (Argon2id), puis stockée sur le serveur »).
 *
 * Décisions validées (ADR 0007) :
 * - la phrase est GÉNÉRÉE par l'application : 12 mots tirés uniformément dans
 *   la liste française BIP39 de 2 048 mots, soit 132 bits d'entropie. Une
 *   phrase choisie par un humain serait trop faible face à une attaque hors
 *   ligne sur la sauvegarde stockée par le serveur ;
 * - dérivation Argon2id, 3 passes, 64 Mio, sel aléatoire de 16 octets ;
 * - chiffrement XChaCha20-Poly1305, lié à l'identifiant de l'utilisateur.
 *
 * Pourquoi pas de somme de contrôle BIP39 : elle exigerait SHA-256, absent de
 * la version mobile de libsodium. Une phrase mal saisie est de toute façon
 * détectée : un mot hors liste est refusé, et une phrase valide mais fausse
 * fait échouer l'authentification AEAD de la sauvegarde.
 *
 * Format v1 de la sauvegarde :
 *   [version (1 octet)] [nonce (24 octets)] [chiffré + étiquette]
 *   clair = clé publique X25519 (32) || clé privée X25519 (32) || clé privée Ed25519 (64)
 *   données associées = « lueur/key-backup/v1|<userId> »
 *
 * Documentation Argon2id : https://doc.libsodium.org/password_hashing/default_phf
 */
import { wordlist as FRENCH_BIP39_WORDLIST } from '@scure/bip39/wordlists/french.js';

import { assertCanonicalUuid, concatBytes, utf8 } from './bytes';
import {
  AEAD_KEY_BYTES,
  AEAD_NONCE_BYTES,
  AEAD_TAG_BYTES,
  ARGON2ID_MAX_MEM_LIMIT_BYTES,
  ARGON2ID_MAX_OPS_LIMIT,
  ARGON2ID_MEM_LIMIT_BYTES,
  ARGON2ID_OPS_LIMIT,
  BOX_PRIVATE_KEY_BYTES,
  BOX_PUBLIC_KEY_BYTES,
  DOMAIN,
  KEY_BACKUP_FORMAT_VERSION,
  PWHASH_SALT_BYTES,
  RECOVERY_PHRASE_WORD_COUNT,
  SIGN_PRIVATE_KEY_BYTES,
  SIGN_PUBLIC_KEY_BYTES,
} from './constants';
import { CryptoError, guardRandom, guardSodium } from './errors';
import { assertKeyPairsConsistent, assertUserKeyPairs, type UserKeyPairs } from './keys';
import type { SodiumBackend } from './sodium/sodium-backend';

/** Bits d'index par mot : 2 048 = 2^11 mots, donc un tirage exactement uniforme. */
const BITS_PER_WORD = 11;

/** Taille du clair d'une sauvegarde : 32 + 32 + 64 = 128 octets. */
const BACKUP_PLAINTEXT_BYTES =
  BOX_PUBLIC_KEY_BYTES + BOX_PRIVATE_KEY_BYTES + SIGN_PRIVATE_KEY_BYTES;

/** Taille exacte d'une sauvegarde v1 : version + nonce + clair + étiquette. */
const BACKUP_ENVELOPE_BYTES = 1 + AEAD_NONCE_BYTES + BACKUP_PLAINTEXT_BYTES + AEAD_TAG_BYTES;

/**
 * Normalise un mot pour la comparaison : décomposition Unicode, suppression
 * des accents, minuscules. « Élève », « eleve » et « ÉLÈVE » sont équivalents.
 *
 * @param word - Mot saisi ou issu de la liste.
 * @returns Le mot normalisé.
 */
function normalizeWord(word: string): string {
  return word.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
}

/**
 * Liste normalisée, dans l'ordre BIP39.
 * Les 2 048 mots restent distincts une fois normalisés (vérifié par test) :
 * la saisie sans accents est donc sans ambiguïté.
 */
const NORMALIZED_WORDLIST: readonly string[] = FRENCH_BIP39_WORDLIST.map(normalizeWord);

/** Index de chaque mot normalisé, pour la validation de la saisie. */
const NORMALIZED_WORD_SET: ReadonlySet<string> = new Set(NORMALIZED_WORDLIST);

/** Paramètres de dérivation stockés avec la sauvegarde (`user_key_backups.kdf_params`, ADR 0008). */
export interface KeyBackupKdfParams {
  /** Algorithme : Argon2id version 1.3. */
  readonly algorithm: 'argon2id13';
  /** Nombre de passes (`opslimit`). */
  readonly opsLimit: number;
  /** Mémoire utilisée, en octets (`memlimit`). */
  readonly memLimitBytes: number;
  /** Sel aléatoire (16 octets), propre à chaque sauvegarde. */
  readonly salt: Uint8Array;
}

/** Sauvegarde chiffrée des clés privées, telle que stockée sur le serveur. */
export interface KeyBackup {
  /** Enveloppe chiffrée (format v1). */
  readonly envelope: Uint8Array;
  /** Paramètres nécessaires pour redériver la clé. */
  readonly kdfParams: KeyBackupKdfParams;
}

/**
 * Génère une nouvelle phrase de récupération de 12 mots.
 *
 * @param sodium - Implémentation libsodium de la plateforme.
 * @returns Les 12 mots, avec leurs accents, à afficher une seule fois à
 *   l'utilisateur. Ils ne sont jamais envoyés au serveur.
 * @throws {CryptoError} `RANDOM_SOURCE_UNAVAILABLE` si le générateur échoue.
 * @example
 * ```ts
 * const words = crypto.generateRecoveryPhrase(); // ['abaisser', 'comédie', …]
 * ```
 */
export function generateRecoveryPhrase(sodium: SodiumBackend): readonly string[] {
  // 12 × 11 bits = 132 bits, tirés dans 17 octets aléatoires (136 bits ; les
  // 4 derniers bits sont ignorés). 17 octets donnent exactement 12 mots.
  const random = guardRandom(() =>
    sodium.randomBytes(Math.ceil((RECOVERY_PHRASE_WORD_COUNT * BITS_PER_WORD) / 8)),
  );
  const words: string[] = [];
  // Lecture des bits du poids fort au poids faible : chaque octet est ajouté
  // à un accumulateur, et un mot est extrait dès que 11 bits sont disponibles.
  // L'accumulateur ne dépasse jamais 18 bits (10 restants + 8 ajoutés).
  let accumulator = 0;
  let availableBits = 0;
  for (const byte of random) {
    accumulator = (accumulator << 8) | byte;
    availableBits += 8;
    while (availableBits >= BITS_PER_WORD) {
      availableBits -= BITS_PER_WORD;
      words.push(wordAtIndex((accumulator >> availableBits) & WORD_INDEX_MASK));
    }
    // Ne garde que les bits pas encore utilisés.
    accumulator &= (1 << availableBits) - 1;
  }
  // L'aléa n'est plus utile : effacé au mieux.
  sodium.wipe(random);
  return words;
}

/**
 * Nombre de mots redemandés pour confirmer la phrase (décision de Thibaut du
 * 2026-11-29, étape 3c-1, ADR 0011). Pourquoi 3 : assez pour vérifier que la
 * phrase a été notée, sans faire ressaisir les 12 mots.
 */
export const RECOVERY_PHRASE_CHECK_COUNT = 3;

/**
 * Tire les positions des mots que l'utilisateur doit ressaisir pour prouver
 * qu'il a noté sa phrase (décision de Thibaut du 2026-11-29, étape 3c).
 *
 * Tirage sans biais par rejet : un octet n'est retenu que s'il tombe dans
 * [0, 252[ (252 = 21 × 12), puis réduit modulo 12 ; positions distinctes.
 * Pourquoi pas `byte % 12` directement : 256 n'est pas un multiple de 12, et
 * les positions 0 à 3 sortiraient un peu plus souvent que les autres.
 *
 * Ces positions ne sont pas un secret (elles s'affichent à l'écran) ; seul
 * le tirage par libsodium (`randombytes_buf`,
 * https://doc.libsodium.org/generating_random_data) garantit qu'elles ne sont
 * pas prévisibles avant l'affichage de la phrase.
 *
 * @param sodium - Implémentation libsodium de la plateforme.
 * @returns 3 positions distinctes entre 0 et 11, triées.
 * @throws {CryptoError} `RANDOM_SOURCE_UNAVAILABLE` si le générateur échoue.
 * @example
 * ```ts
 * const positions = crypto.pickRecoveryPhraseCheck(); // [1, 6, 10]
 * ```
 */
export function pickRecoveryPhraseCheck(sodium: SodiumBackend): readonly number[] {
  // Plus grand multiple de 12 qui tient dans un octet : 252.
  const limit = 256 - (256 % RECOVERY_PHRASE_WORD_COUNT);
  // Ensemble : une position déjà tirée est ignorée, jusqu'à en avoir 3
  // distinctes (chaque tirage reste uniforme parmi les 12).
  const positions = new Set<number>();
  while (positions.size < RECOVERY_PHRASE_CHECK_COUNT) {
    // randombytes_buf : un octet à la fois ; rejet au-delà de la limite.
    // Valeur par défaut `limit` : un tableau vide (impossible) serait rejeté,
    // jamais lu comme la position 0.
    const [byte = limit] = guardRandom(() => sodium.randomBytes(1));
    if (byte < limit) {
      positions.add(byte % RECOVERY_PHRASE_WORD_COUNT);
    }
  }
  // Triées : l'écran demande les mots dans l'ordre de la phrase.
  return [...positions].sort((left, right) => left - right);
}

/** Masque des 11 bits d'un index de mot (2 047). */
const WORD_INDEX_MASK = (1 << BITS_PER_WORD) - 1;

/**
 * Renvoie le mot de la liste à un index donné.
 *
 * Exportée pour les tests et pour le coffre local web, qui relit la phrase
 * « à noter plus tard » à partir de ses index (ADR 0027) ; non exposée par
 * l'API publique du paquet.
 *
 * @param index - Index entre 0 et 2 047.
 * @returns Le mot, avec ses accents.
 * @throws {CryptoError} `INVALID_INPUT` si l'index est hors de la liste
 *   (impossible avec un index de 11 bits ; vérification défensive).
 */
export function wordAtIndex(index: number): string {
  const word = FRENCH_BIP39_WORDLIST[index];
  if (word === undefined) {
    throw new CryptoError('INVALID_INPUT', 'Index de mot hors de la liste.');
  }
  return word;
}

/**
 * Renvoie l'index d'un mot dans la liste (ADR 0027, coffre local).
 *
 * Rôle : le coffre local garde une phrase « à noter plus tard » sous la forme
 * de 12 index de 11 bits, et non de texte. Pourquoi : la relecture n'a alors
 * aucun texte à décoder (pas de `TextDecoder`, absent des types mobiles), et
 * un index relu désigne forcément un mot de la liste.
 *
 * Tolère, comme la saisie, les accents manquants et les majuscules ; la
 * comparaison porte sur la forme normalisée, dont les 2 048 mots restent
 * distincts (vérifié par test).
 *
 * @param word - Mot (avec ou sans accents).
 * @returns L'index entre 0 et 2 047.
 * @throws {CryptoError} `INVALID_RECOVERY_PHRASE` si le mot n'appartient pas
 *   à la liste ou n'est pas une chaîne. Le message ne cite jamais le mot.
 * @example
 * ```ts
 * recoveryWordIndex('Abaisser'); // 0
 * ```
 */
export function recoveryWordIndex(word: string): number {
  // Valeur venue d'un appelant non typé : jamais de TypeError brut.
  const index = typeof word === 'string' ? NORMALIZED_WORDLIST.indexOf(normalizeWord(word)) : -1;
  if (index < 0) {
    throw new CryptoError('INVALID_RECOVERY_PHRASE', 'Mot hors de la liste.');
  }
  return index;
}

/**
 * Valide et normalise une phrase saisie par l'utilisateur.
 *
 * Tolère les accents manquants, les majuscules et les espaces multiples.
 *
 * @param phrase - Phrase saisie (mots séparés par des espaces).
 * @returns La forme canonique : 12 mots normalisés séparés par une espace.
 * @throws {CryptoError} `INVALID_RECOVERY_PHRASE` si le nombre de mots est
 *   incorrect ou si un mot n'appartient pas à la liste. Le message n'indique
 *   jamais quel mot (il ne doit pas apparaître dans un journal).
 * @example
 * ```ts
 * normalizeRecoveryPhrase('  ABAISSER   comedie …'); // 'abaisser comedie …'
 * ```
 */
export function normalizeRecoveryPhrase(phrase: string): string {
  if (typeof phrase !== 'string') {
    throw new CryptoError('INVALID_RECOVERY_PHRASE', 'Phrase de récupération invalide.');
  }
  const words = phrase
    .trim()
    .split(/\s+/u)
    .filter((word) => word.length > 0)
    .map(normalizeWord);
  if (
    words.length !== RECOVERY_PHRASE_WORD_COUNT ||
    !words.every((word) => NORMALIZED_WORD_SET.has(word))
  ) {
    throw new CryptoError(
      'INVALID_RECOVERY_PHRASE',
      `Phrase de récupération invalide : ${String(RECOVERY_PHRASE_WORD_COUNT)} mots de la liste attendus.`,
    );
  }
  return words.join(' ');
}

/**
 * Vérifie que des paramètres Argon2id sont acceptables.
 *
 * @param params - Paramètres à vérifier.
 * @throws {CryptoError} `WEAK_KDF_PARAMETERS` sous les minimums de Lueur ou
 *   au-delà des plafonds ; `INVALID_INPUT` si le sel ou l'algorithme est invalide.
 */
function assertKdfParams(params: KeyBackupKdfParams): void {
  // Paramètres absents (`null` venant du serveur) : erreur typée, jamais un
  // TypeError brut.
  if (typeof params !== 'object' || (params as unknown) === null) {
    throw new CryptoError('INVALID_INPUT', 'Paramètres de dérivation absents.');
  }
  // Conversion en `string` : les paramètres viennent du serveur et peuvent
  // contenir autre chose que ce que le type promet.
  if ((params.algorithm as string) !== 'argon2id13') {
    throw new CryptoError('INVALID_INPUT', 'Algorithme de dérivation inconnu.');
  }
  if (!(params.salt instanceof Uint8Array) || params.salt.length !== PWHASH_SALT_BYTES) {
    throw new CryptoError('INVALID_INPUT', 'Sel de dérivation invalide.');
  }
  const withinBounds =
    Number.isSafeInteger(params.opsLimit) &&
    Number.isSafeInteger(params.memLimitBytes) &&
    params.opsLimit >= ARGON2ID_OPS_LIMIT &&
    params.opsLimit <= ARGON2ID_MAX_OPS_LIMIT &&
    params.memLimitBytes >= ARGON2ID_MEM_LIMIT_BYTES &&
    params.memLimitBytes <= ARGON2ID_MAX_MEM_LIMIT_BYTES;
  if (!withinBounds) {
    throw new CryptoError('WEAK_KDF_PARAMETERS', 'Paramètres de dérivation refusés.');
  }
}

/**
 * Dérive la clé de sauvegarde à partir de la phrase.
 *
 * @param sodium - Implémentation libsodium de la plateforme.
 * @param normalizedPhrase - Phrase canonique (`normalizeRecoveryPhrase`).
 * @param params - Paramètres Argon2id validés.
 * @returns La clé de 32 octets. L'appelant l'efface après usage.
 * @throws {CryptoError} `OPERATION_FAILED` si libsodium échoue (mémoire
 *   insuffisante, par exemple).
 */
function deriveBackupKey(
  sodium: SodiumBackend,
  normalizedPhrase: string,
  params: KeyBackupKdfParams,
): Uint8Array {
  const password = utf8(normalizedPhrase);
  try {
    // crypto_pwhash avec crypto_pwhash_ALG_ARGON2ID13 : fonction volontairement
    // coûteuse en calcul et en mémoire, pour rendre l'essai de phrases lent.
    // guardSodium : une mémoire insuffisante sur un téléphone modeste, par
    // exemple, devient une erreur typée.
    return guardSodium(
      () =>
        sodium.pwhashArgon2id(
          AEAD_KEY_BYTES,
          password,
          params.salt,
          params.opsLimit,
          params.memLimitBytes,
        ),
      'Échec de la dérivation de la clé de sauvegarde.',
    );
  } finally {
    sodium.wipe(password);
  }
}

/**
 * Données associées d'une sauvegarde : liée au compte de l'utilisateur.
 *
 * @param userId - Identifiant de l'utilisateur (UUID canonique).
 * @returns La chaîne ASCII authentifiée.
 * @throws {CryptoError} `INVALID_INPUT` si l'identifiant n'est pas un UUID
 *   canonique.
 */
function backupAdditionalData(userId: string): string {
  assertCanonicalUuid(userId, 'Identifiant d’utilisateur');
  return `${DOMAIN.keyBackup}|${userId}`;
}

/** Paramètres de `createKeyBackup`. */
export interface CreateKeyBackupInput {
  /** Paires de clés à sauvegarder. */
  readonly keys: UserKeyPairs;
  /** Phrase de récupération, telle que saisie ou générée. */
  readonly recoveryPhrase: string;
  /** Identifiant de l'utilisateur propriétaire. */
  readonly userId: string;
  /**
   * Paramètres Argon2id plus forts que les valeurs par défaut (facultatif).
   * Des valeurs plus faibles sont refusées.
   */
  readonly kdf?: { readonly opsLimit: number; readonly memLimitBytes: number };
}

/**
 * Chiffre les clés privées de l'utilisateur pour les stocker sur le serveur.
 *
 * @param sodium - Implémentation libsodium de la plateforme.
 * @param input - Clés, phrase, utilisateur et paramètres éventuels.
 * @returns La sauvegarde chiffrée et ses paramètres de dérivation.
 * @throws {CryptoError} `INVALID_RECOVERY_PHRASE` si la phrase est mal
 *   formée ; `WEAK_KDF_PARAMETERS` si les paramètres Argon2id demandés sont
 *   sous les minimums ou au-delà des plafonds ; `INVALID_INPUT` si une clé ou
 *   l'identifiant est mal formé ; `OPERATION_FAILED` si la dérivation ou le
 *   chiffrement échoue de façon inattendue dans libsodium (mémoire
 *   insuffisante, par exemple).
 * @example
 * ```ts
 * const crypto = await loadLueurCrypto();
 * const words = crypto.generateRecoveryPhrase(); // affichés une seule fois
 * const backup = crypto.createKeyBackup({
 *   keys,
 *   recoveryPhrase: words.join(' '),
 *   userId: myUserId,
 * });
 * // backup.envelope et backup.kdfParams → `user_key_backups`.
 * ```
 */
export function createKeyBackup(sodium: SodiumBackend, input: CreateKeyBackupInput): KeyBackup {
  assertUserKeyPairs(input.keys);
  const normalizedPhrase = normalizeRecoveryPhrase(input.recoveryPhrase);
  const additionalData = backupAdditionalData(input.userId);
  const kdfParams: KeyBackupKdfParams = {
    algorithm: 'argon2id13',
    opsLimit: input.kdf?.opsLimit ?? ARGON2ID_OPS_LIMIT,
    memLimitBytes: input.kdf?.memLimitBytes ?? ARGON2ID_MEM_LIMIT_BYTES,
    // Sel aléatoire : deux sauvegardes avec la même phrase donnent deux clés
    // différentes, et aucun précalcul n'est possible.
    salt: guardRandom(() => sodium.randomBytes(PWHASH_SALT_BYTES)),
  };
  assertKdfParams(kdfParams);

  const key = deriveBackupKey(sodium, normalizedPhrase, kdfParams);
  const plaintext = concatBytes(
    input.keys.encryption.publicKey,
    input.keys.encryption.privateKey,
    input.keys.signing.privateKey,
  );
  try {
    const nonce = guardRandom(() => sodium.randomBytes(AEAD_NONCE_BYTES));
    // crypto_aead_xchacha20poly1305_ietf_encrypt : chiffre et authentifie les clés.
    const ciphertext = guardSodium(
      () => sodium.aeadEncrypt(plaintext, additionalData, nonce, key),
      'Échec du chiffrement de la sauvegarde.',
    );
    return {
      envelope: concatBytes(Uint8Array.of(KEY_BACKUP_FORMAT_VERSION), nonce, ciphertext),
      kdfParams,
    };
  } finally {
    // La clé dérivée et la copie en clair des clés privées sont effacées.
    sodium.wipe(key);
    sodium.wipe(plaintext);
  }
}

/** Paramètres de `restoreKeyBackup`. */
export interface RestoreKeyBackupInput {
  /** Sauvegarde reçue du serveur. */
  readonly backup: KeyBackup;
  /** Phrase saisie par l'utilisateur. */
  readonly recoveryPhrase: string;
  /** Identifiant de l'utilisateur connecté. */
  readonly userId: string;
}

/**
 * Restaure les clés privées à partir de la sauvegarde et de la phrase.
 *
 * @param sodium - Implémentation libsodium de la plateforme.
 * @param input - Sauvegarde, phrase et utilisateur.
 * @returns Les paires de clés de l'utilisateur.
 * @throws {CryptoError} `INVALID_RECOVERY_PHRASE` si la phrase est mal formée ;
 *   `WEAK_KDF_PARAMETERS` si le serveur fournit des paramètres hors bornes ;
 *   `UNSUPPORTED_FORMAT_VERSION` si le format est inconnu ;
 *   `DECRYPTION_FAILED` si la phrase est fausse, la sauvegarde altérée, de
 *   taille inattendue ou destinée à un autre compte ; `INVALID_INPUT` si
 *   l'identifiant, le sel ou l'algorithme de dérivation est mal formé ;
 *   `OPERATION_FAILED` si la dérivation échoue de façon inattendue dans
 *   libsodium (mémoire insuffisante, par exemple).
 * @example
 * ```ts
 * const keys = crypto.restoreKeyBackup({
 *   backup,                   // remis par le serveur (`user_key_backups`)
 *   recoveryPhrase: typedPhrase, // accents et majuscules tolérés
 *   userId: myUserId,
 * });
 * ```
 */
export function restoreKeyBackup(
  sodium: SodiumBackend,
  input: RestoreKeyBackupInput,
): UserKeyPairs {
  const normalizedPhrase = normalizeRecoveryPhrase(input.recoveryPhrase);
  const additionalData = backupAdditionalData(input.userId);
  if (typeof input.backup !== 'object' || (input.backup as unknown) === null) {
    throw new CryptoError('INVALID_INPUT', 'Sauvegarde de clés absente.');
  }
  assertKdfParams(input.backup.kdfParams);
  const { envelope } = input.backup;
  if (!(envelope instanceof Uint8Array) || envelope.length !== BACKUP_ENVELOPE_BYTES) {
    throw new CryptoError('DECRYPTION_FAILED', 'Sauvegarde de clés invalide.');
  }
  if (envelope[0] !== KEY_BACKUP_FORMAT_VERSION) {
    throw new CryptoError('UNSUPPORTED_FORMAT_VERSION', 'Format de sauvegarde inconnu.');
  }

  const key = deriveBackupKey(sodium, normalizedPhrase, input.backup.kdfParams);
  let plaintext: Uint8Array;
  try {
    // crypto_aead_xchacha20poly1305_ietf_decrypt : une phrase fausse donne une
    // autre clé, donc une étiquette invalide, donc une exception.
    plaintext = sodium.aeadDecrypt(
      envelope.subarray(1 + AEAD_NONCE_BYTES),
      additionalData,
      envelope.subarray(1, 1 + AEAD_NONCE_BYTES),
      key,
    );
  } catch {
    throw new CryptoError('DECRYPTION_FAILED', 'Phrase de récupération ou sauvegarde incorrecte.');
  } finally {
    sodium.wipe(key);
  }

  // slice : copies indépendantes, pour pouvoir effacer le clair ensuite.
  const signingPrivateKey = plaintext.slice(BOX_PUBLIC_KEY_BYTES + BOX_PRIVATE_KEY_BYTES);
  const keys: UserKeyPairs = {
    encryption: {
      publicKey: plaintext.slice(0, BOX_PUBLIC_KEY_BYTES),
      privateKey: plaintext.slice(
        BOX_PUBLIC_KEY_BYTES,
        BOX_PUBLIC_KEY_BYTES + BOX_PRIVATE_KEY_BYTES,
      ),
    },
    signing: {
      // La clé privée Ed25519 de libsodium se termine par la clé publique.
      publicKey: signingPrivateKey.slice(SIGN_PRIVATE_KEY_BYTES - SIGN_PUBLIC_KEY_BYTES),
      privateKey: signingPrivateKey,
    },
  };
  sodium.wipe(plaintext);
  // Clés publiques recontrôlées depuis les clés privées (relecture de
  // sécurité de l'ADR 0047, PR B, N5) ; clés privées effacées sinon.
  try {
    assertKeyPairsConsistent(sodium, keys);
  } catch (error) {
    sodium.wipe(keys.encryption.privateKey);
    sodium.wipe(keys.signing.privateKey);
    throw error;
  }
  return keys;
}
