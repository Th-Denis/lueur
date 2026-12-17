/**
 * Transfert des clés d'un appareil vérifié vers un nouvel appareil, par QR
 * code (ADR 0047), façon Signal.
 *
 * Rôles :
 * - la CIBLE (nouvel appareil, connecté mais non vérifié) tire une paire
 *   éphémère X25519 (`crypto_kx`) et affiche dans un QR code l'identifiant du
 *   transfert et sa clé publique ;
 * - la SOURCE (appareil déjà vérifié) lit le QR code : elle obtient la clé
 *   publique de la cible SANS passer par le serveur, tire sa propre paire
 *   éphémère et publie sa clé publique par le serveur ;
 * - chaque côté calcule les clés de session `crypto_kx` (la source a le rôle
 *   « client », la cible le rôle « serveur », au sens de libsodium), puis,
 *   par BLAKE2b à clé, une clé de chiffrement et un code de confirmation à
 *   6 chiffres ;
 * - l'utilisateur compare les deux codes ; seulement s'ils sont égaux, la
 *   source chiffre les clés privées du compte (XChaCha20-Poly1305) et dépose
 *   l'enveloppe, que la cible relève et ouvre.
 *
 * Pourquoi ce code de confirmation : le QR code protège la clé de la cible
 * (lue à l'écran, jamais fournie par le serveur), mais la clé de la source
 * arrive à la cible par le serveur. Un serveur malveillant pourrait y
 * substituer la sienne. Le code est tiré du SECRET de session : avec une clé
 * substituée, la cible calcule un autre secret, donc un autre code, et le
 * serveur ne peut pas viser une collision (il ne connaît pas le secret de la
 * vraie session). Un code commun n'est donc trouvé par hasard qu'une fois sur
 * un million, et chaque essai coûte un nouveau transfert visible.
 *
 * Données authentifiées (transcription) : domaine, compte, transfert, clé
 * publique de la source puis de la cible. Une enveloppe ne peut être rejouée
 * ni pour un autre compte, ni pour un autre transfert, ni avec d'autres clés.
 *
 * Règle 1 : les clés privées éphémères, les clés de session, la clé dérivée
 * et le clair ne quittent jamais l'appareil ; tout est effacé dès que
 * possible (`sodium.wipe`), la session par `wipeDeviceTransferSession`.
 * Règle 2 : uniquement des fonctions libsodium (crypto_kx, crypto_generichash,
 * crypto_aead_xchacha20poly1305_ietf).
 *
 * Documentation libsodium :
 * - échange de clés : https://doc.libsodium.org/key_exchange
 * - BLAKE2b : https://doc.libsodium.org/hashing/generic_hashing
 * - AEAD : https://doc.libsodium.org/secret-key_cryptography/aead/chacha20-poly1305/xchacha20-poly1305_construction
 */
import { assertCanonicalUuid, assertLength, concatBytes, toHex, utf8 } from './bytes';
import {
  AEAD_KEY_BYTES,
  AEAD_NONCE_BYTES,
  AEAD_TAG_BYTES,
  BOX_PRIVATE_KEY_BYTES,
  BOX_PUBLIC_KEY_BYTES,
  DOMAIN,
  SIGN_PRIVATE_KEY_BYTES,
  SIGN_PUBLIC_KEY_BYTES,
} from './constants';
import { CryptoError, guardRandom, guardSodium } from './errors';
import { assertKeyPairsConsistent, assertUserKeyPairs, type UserKeyPairs } from './keys';
import type { SodiumBackend, SodiumKeyPair } from './sodium/sodium-backend';

/** Version du format de l'enveloppe de transfert. */
export const DEVICE_TRANSFER_FORMAT_VERSION = 1;

/** Taille d'une clé publique éphémère d'échange (X25519). */
export const DEVICE_TRANSFER_PUBLIC_KEY_BYTES = 32;

/** Taille d'une clé privée éphémère d'échange (X25519). */
const KX_PRIVATE_KEY_BYTES = 32;

/** Nombre de chiffres du code de confirmation. */
export const DEVICE_TRANSFER_CODE_DIGITS = 6;

/** Taille du clair : clé publique et privée de chiffrement, privée de signature. */
const PLAINTEXT_BYTES = BOX_PUBLIC_KEY_BYTES + BOX_PRIVATE_KEY_BYTES + SIGN_PRIVATE_KEY_BYTES;

/** Taille exacte d'une enveloppe v1 : version + nonce + clair + étiquette. */
export const DEVICE_TRANSFER_ENVELOPE_BYTES =
  1 + AEAD_NONCE_BYTES + PLAINTEXT_BYTES + AEAD_TAG_BYTES;

/**
 * Taille de l'empreinte tirée pour le code (minimum de BLAKE2b : 16 octets) ;
 * seuls les 4 premiers servent.
 */
const CODE_HASH_BYTES = 16;

/** Modulo du code : 10^6. */
const CODE_MODULUS = 10 ** DEVICE_TRANSFER_CODE_DIGITS;

/** Côté du transfert. */
export type DeviceTransferRole = 'source' | 'target';

/**
 * Session de transfert établie d'un côté. Contient un SECRET (`key`) : à
 * effacer par `wipeDeviceTransferSession` dès la fin du transfert (réussi,
 * annulé ou expiré).
 */
export interface DeviceTransferSession {
  /** Côté de cet appareil. */
  readonly role: DeviceTransferRole;
  /** Compte (celui de la session, jamais une valeur lue chez le serveur). */
  readonly userId: string;
  /** Transfert (UUID donné par le serveur à la cible, lu dans le QR par la source). */
  readonly transferId: string;
  /** Clé publique éphémère de la source (à publier par la source). */
  readonly sourcePublicKey: Uint8Array;
  /** Clé publique éphémère de la cible. */
  readonly targetPublicKey: Uint8Array;
  /** Code de confirmation à afficher, 6 chiffres, zéros de tête compris. */
  readonly confirmationCode: string;
  /** Clé de chiffrement de l'enveloppe (32 octets), SECRÈTE. */
  readonly key: Uint8Array;
}

/**
 * Vérifie une clé publique éphémère.
 *
 * @param value - Valeur à vérifier.
 * @param label - Nom lisible, pour le message d'erreur.
 * @throws {CryptoError} `INVALID_INPUT` si ce n'est pas un tableau de 32 octets.
 */
function assertPublicKey(value: unknown, label: string): asserts value is Uint8Array {
  assertLength(value, DEVICE_TRANSFER_PUBLIC_KEY_BYTES, label);
}

/**
 * Transcription authentifiée du transfert (données associées de l'AEAD et
 * contexte des dérivations).
 *
 * Pourquoi en hexadécimal : les données associées doivent être une chaîne
 * sur mobile (react-native-libsodium) ; l'hexadécimal est sans ambiguïté et
 * de longueur fixe.
 *
 * @param userId - Compte (UUID canonique).
 * @param transferId - Transfert (UUID canonique).
 * @param sourcePublicKey - Clé publique de la source.
 * @param targetPublicKey - Clé publique de la cible.
 * @returns La transcription ASCII.
 * @throws {CryptoError} `INVALID_INPUT` si un identifiant ou une clé est
 *   invalide, ou si les deux clés sont identiques.
 */
function transcript(
  userId: string,
  transferId: string,
  sourcePublicKey: Uint8Array,
  targetPublicKey: Uint8Array,
): string {
  assertCanonicalUuid(userId, 'Identifiant d’utilisateur');
  assertCanonicalUuid(transferId, 'Identifiant de transfert');
  assertPublicKey(sourcePublicKey, 'Clé publique de la source');
  assertPublicKey(targetPublicKey, 'Clé publique de la cible');
  const source = toHex(sourcePublicKey);
  const target = toHex(targetPublicKey);
  // Une clé renvoyée en miroir (même clé des deux côtés) trahit une erreur
  // ou une manipulation : refusée.
  if (source === target) {
    throw new CryptoError('INVALID_INPUT', 'Clés de transfert identiques.');
  }
  return `${DOMAIN.deviceTransfer}|${userId}|${transferId}|${source}|${target}`;
}

/**
 * Refuse le transfert là où `crypto_kx` manque (mobile, ADR 0047).
 *
 * @param sodium - Implémentation libsodium.
 * @throws {CryptoError} `OPERATION_FAILED` si `crypto_kx` est indisponible.
 */
function assertKeyExchangeAvailable(sodium: SodiumBackend): void {
  if (!sodium.keyExchangeAvailable) {
    throw new CryptoError(
      'OPERATION_FAILED',
      'Transfert entre appareils indisponible sur cette plateforme.',
    );
  }
}

/**
 * Dérive la clé de l'enveloppe et le code de confirmation du secret de
 * session, puis efface ce secret.
 *
 * Pourquoi deux dérivations BLAKE2b distinctes (suffixes `|key` et `|code`) :
 * le code est affiché, il ne doit rien révéler de la clé.
 *
 * @param sodium - Implémentation libsodium.
 * @param sessionSecret - Clé de session commune (émission de la source =
 *   réception de la cible), EFFACÉE ici.
 * @param context - Transcription du transfert.
 * @returns La clé (32 octets, secrète) et le code à 6 chiffres.
 */
function deriveFromSecret(
  sodium: SodiumBackend,
  sessionSecret: Uint8Array,
  context: string,
): { key: Uint8Array; confirmationCode: string } {
  let key: Uint8Array | null = null;
  let codeHash: Uint8Array | null = null;
  try {
    // crypto_generichash (BLAKE2b) avec la clé de session comme clé.
    key = guardSodium(
      () => sodium.genericHash(AEAD_KEY_BYTES, utf8(`${context}|key`), sessionSecret),
      'Échec de la dérivation de la clé de transfert.',
    );
    codeHash = guardSodium(
      () => sodium.genericHash(CODE_HASH_BYTES, utf8(`${context}|code`), sessionSecret),
      'Échec de la dérivation du code de transfert.',
    );
    // 4 premiers octets lus en entier non signé gros-boutiste, puis modulo
    // 10^6 : biais de l'ordre de 10^6 / 2^32 (0,02 %), sans effet sur la
    // probabilité de deviner le code (environ une chance sur un million).
    let value = 0;
    for (const byte of codeHash.subarray(0, 4)) {
      value = value * 256 + byte;
    }
    value %= CODE_MODULUS;
    const derived = {
      key,
      confirmationCode: String(value).padStart(DEVICE_TRANSFER_CODE_DIGITS, '0'),
    };
    // Réussite : la clé est rendue à l'appelant, plus effacée ici.
    key = null;
    return derived;
  } finally {
    // Secret de session et empreinte du code toujours effacés ; la clé
    // dérivée aussi si la seconde dérivation a échoué.
    sodium.wipe(sessionSecret);
    if (codeHash !== null) {
      sodium.wipe(codeHash);
    }
    if (key !== null) {
      sodium.wipe(key);
    }
  }
}

/**
 * Tire la paire éphémère de la cible (nouvel appareil).
 *
 * @param sodium - Implémentation libsodium.
 * @returns La paire ; la clé publique va dans le QR code et chez le serveur,
 *   la clé privée reste en mémoire et doit être effacée (`sodium.wipe`) dès la
 *   session établie ou le transfert abandonné.
 * @throws {CryptoError} `OPERATION_FAILED` si la génération échoue ou si
 *   `crypto_kx` est indisponible (mobile, ADR 0047).
 * @example
 * ```ts
 * const pair = createDeviceTransferKeyPair(sodium);
 * const { transferId } = await startTransfer(bytesToBase64Url(pair.publicKey));
 * ```
 */
export function createDeviceTransferKeyPair(sodium: SodiumBackend): SodiumKeyPair {
  assertKeyExchangeAvailable(sodium);
  // crypto_kx_keypair : paire X25519 aléatoire.
  return guardSodium(() => sodium.kxKeyPair(), 'Échec de la génération de la paire de transfert.');
}

/** Paramètres de `joinDeviceTransferAsSource`. */
export interface JoinDeviceTransferInput {
  /** Compte de la session (jamais une valeur lue chez le serveur). */
  readonly userId: string;
  /** Transfert, lu dans le QR code. */
  readonly transferId: string;
  /** Clé publique de la cible, lue dans le QR code. */
  readonly targetPublicKey: Uint8Array;
}

/**
 * Établit la session du côté de la SOURCE (appareil vérifié) après lecture du
 * QR code : tire la paire éphémère de la source (sa clé privée est effacée
 * aussitôt), calcule la clé et le code.
 *
 * @param sodium - Implémentation libsodium.
 * @param input - Voir `JoinDeviceTransferInput`.
 * @returns La session : `sourcePublicKey` est à publier, `confirmationCode` à
 *   afficher ; `key` est secrète.
 * @throws {CryptoError} `INVALID_INPUT` pour une entrée ou une clé de la cible
 *   invalide, ou `OPERATION_FAILED` si une dérivation échoue.
 * @example
 * ```ts
 * const session = joinDeviceTransferAsSource(sodium, { userId, transferId, targetPublicKey });
 * showCode(session.confirmationCode);
 * ```
 */
export function joinDeviceTransferAsSource(
  sodium: SodiumBackend,
  input: JoinDeviceTransferInput,
): DeviceTransferSession {
  assertPublicKey(input.targetPublicKey, 'Clé publique de la cible');
  // Copie : l'appelant peut réutiliser ou effacer son tableau.
  const targetPublicKey = input.targetPublicKey.slice();
  const pair = createDeviceTransferKeyPair(sodium);
  try {
    const context = transcript(input.userId, input.transferId, pair.publicKey, targetPublicKey);
    let sharedRx: Uint8Array;
    let sharedTx: Uint8Array;
    try {
      // crypto_kx_client_session_keys : la source a le rôle « client ».
      ({ sharedRx, sharedTx } = sodium.kxClientSessionKeys(
        pair.publicKey,
        pair.privateKey,
        targetPublicKey,
      ));
    } catch {
      // Clé de la cible invalide (point faible de la courbe, par exemple).
      throw new CryptoError('INVALID_INPUT', 'Clé publique de la cible invalide.');
    }
    // Seule la clé d'émission de la source (= réception de la cible) sert.
    sodium.wipe(sharedRx);
    const { key, confirmationCode } = deriveFromSecret(sodium, sharedTx, context);
    return {
      role: 'source',
      userId: input.userId,
      transferId: input.transferId,
      sourcePublicKey: pair.publicKey,
      targetPublicKey,
      confirmationCode,
      key,
    };
  } finally {
    // La clé privée éphémère de la source ne sert qu'à ce calcul.
    sodium.wipe(pair.privateKey);
  }
}

/** Paramètres de `deviceTransferSessionForTarget`. */
export interface TargetDeviceTransferInput {
  /** Compte de la session. */
  readonly userId: string;
  /** Transfert ouvert par cette cible. */
  readonly transferId: string;
  /** Paire éphémère de la cible (`createDeviceTransferKeyPair`). */
  readonly targetKeyPair: SodiumKeyPair;
  /** Clé publique de la source, relayée par le serveur. */
  readonly sourcePublicKey: Uint8Array;
}

/**
 * Établit la session du côté de la CIBLE (nouvel appareil) une fois la clé de
 * la source relayée par le serveur. La clé privée de la cible n'est PAS
 * effacée ici (l'appelant la garde jusqu'à la fin du transfert, puis l'efface).
 *
 * @param sodium - Implémentation libsodium.
 * @param input - Voir `TargetDeviceTransferInput`.
 * @returns La session : `confirmationCode` à afficher ; `key` est secrète.
 * @throws {CryptoError} `INVALID_INPUT` pour une entrée ou une clé de la
 *   source invalide, ou `OPERATION_FAILED` si une dérivation échoue.
 * @example
 * ```ts
 * const session = deviceTransferSessionForTarget(sodium, { userId, transferId, targetKeyPair, sourcePublicKey });
 * showCode(session.confirmationCode);
 * ```
 */
export function deviceTransferSessionForTarget(
  sodium: SodiumBackend,
  input: TargetDeviceTransferInput,
): DeviceTransferSession {
  assertKeyExchangeAvailable(sodium);
  const { targetKeyPair } = input;
  assertPublicKey(targetKeyPair.publicKey, 'Clé publique de la cible');
  assertLength(targetKeyPair.privateKey, KX_PRIVATE_KEY_BYTES, 'Clé privée de la cible');
  assertPublicKey(input.sourcePublicKey, 'Clé publique de la source');
  const sourcePublicKey = input.sourcePublicKey.slice();
  const targetPublicKey = targetKeyPair.publicKey.slice();
  const context = transcript(input.userId, input.transferId, sourcePublicKey, targetPublicKey);
  let sharedRx: Uint8Array;
  let sharedTx: Uint8Array;
  try {
    // crypto_kx_server_session_keys : la cible a le rôle « serveur ».
    ({ sharedRx, sharedTx } = sodium.kxServerSessionKeys(
      targetPublicKey,
      targetKeyPair.privateKey,
      sourcePublicKey,
    ));
  } catch {
    throw new CryptoError('INVALID_INPUT', 'Clé publique de la source invalide.');
  }
  // La réception de la cible égale l'émission de la source.
  sodium.wipe(sharedTx);
  const { key, confirmationCode } = deriveFromSecret(sodium, sharedRx, context);
  return {
    role: 'target',
    userId: input.userId,
    transferId: input.transferId,
    sourcePublicKey,
    targetPublicKey,
    confirmationCode,
    key,
  };
}

/**
 * Vérifie qu'une session a la forme attendue et le rôle voulu.
 *
 * @param session - Session à vérifier.
 * @param role - Rôle exigé.
 * @returns La transcription de la session.
 * @throws {CryptoError} `INVALID_INPUT` si la session est invalide ou d'un
 *   autre rôle (ou déjà effacée : clé nulle).
 */
function assertSession(session: DeviceTransferSession, role: DeviceTransferRole): string {
  if (session.role !== role) {
    throw new CryptoError('INVALID_INPUT', 'Session de transfert du mauvais côté.');
  }
  assertLength(session.key, AEAD_KEY_BYTES, 'Clé de transfert');
  // Une session effacée (clé entièrement nulle) ne doit plus rien chiffrer.
  if (session.key.every((byte) => byte === 0)) {
    throw new CryptoError('INVALID_INPUT', 'Session de transfert effacée.');
  }
  return transcript(
    session.userId,
    session.transferId,
    session.sourcePublicKey,
    session.targetPublicKey,
  );
}

/**
 * Chiffre les clés privées du compte pour la cible (côté SOURCE), une fois
 * les codes de confirmation comparés par l'utilisateur.
 *
 * @param sodium - Implémentation libsodium.
 * @param session - Session de la source (`joinDeviceTransferAsSource`).
 * @param keys - Paires de clés actives du compte.
 * @returns L'enveloppe (`DEVICE_TRANSFER_ENVELOPE_BYTES` octets) à déposer.
 * @throws {CryptoError} `INVALID_INPUT` (session ou clés invalides),
 *   `RANDOM_SOURCE_UNAVAILABLE` (tirage du nonce) ou `OPERATION_FAILED`
 *   (chiffrement).
 * @example
 * ```ts
 * if (userConfirmedSameCode) await seal(sealDeviceTransfer(sodium, session, keys));
 * ```
 */
export function sealDeviceTransfer(
  sodium: SodiumBackend,
  session: DeviceTransferSession,
  keys: UserKeyPairs,
): Uint8Array {
  const context = assertSession(session, 'source');
  assertUserKeyPairs(keys);
  const plaintext = concatBytes(
    keys.encryption.publicKey,
    keys.encryption.privateKey,
    keys.signing.privateKey,
  );
  try {
    // randombytes_buf : nonce aléatoire de 24 octets (XChaCha20 : aucun
    // risque de collision ; la clé ne sert de toute façon qu'une fois).
    const nonce = guardRandom(() => sodium.randomBytes(AEAD_NONCE_BYTES));
    // crypto_aead_xchacha20poly1305_ietf_encrypt : chiffre et authentifie,
    // transcription en données associées.
    const ciphertext = guardSodium(
      () => sodium.aeadEncrypt(plaintext, context, nonce, session.key),
      'Échec du chiffrement du transfert.',
    );
    // Enveloppe : version (1 octet), nonce (24), chiffré et étiquette (144).
    return concatBytes(Uint8Array.of(DEVICE_TRANSFER_FORMAT_VERSION), nonce, ciphertext);
  } finally {
    // Copie en clair des clés privées effacée.
    sodium.wipe(plaintext);
  }
}

/**
 * Déchiffre les clés privées reçues (côté CIBLE).
 *
 * @param sodium - Implémentation libsodium.
 * @param session - Session de la cible (`deviceTransferSessionForTarget`).
 * @param envelope - Enveloppe relevée chez le serveur.
 * @returns Les paires de clés ; l'appelant efface les clés privées après
 *   usage (après les avoir rangées dans le coffre).
 * @throws {CryptoError} `DECRYPTION_FAILED` si l'enveloppe est altérée, d'un
 *   autre transfert, d'un autre compte ou d'autres clés ;
 *   `UNSUPPORTED_FORMAT_VERSION` pour un format inconnu ; `INVALID_INPUT`
 *   pour une session invalide.
 * @example
 * ```ts
 * const keys = openDeviceTransfer(sodium, session, envelope);
 * ```
 */
export function openDeviceTransfer(
  sodium: SodiumBackend,
  session: DeviceTransferSession,
  envelope: Uint8Array,
): UserKeyPairs {
  const context = assertSession(session, 'target');
  if (!(envelope instanceof Uint8Array) || envelope.length !== DEVICE_TRANSFER_ENVELOPE_BYTES) {
    throw new CryptoError('DECRYPTION_FAILED', 'Enveloppe de transfert invalide.');
  }
  if (envelope[0] !== DEVICE_TRANSFER_FORMAT_VERSION) {
    throw new CryptoError('UNSUPPORTED_FORMAT_VERSION', 'Format de transfert inconnu.');
  }
  let plaintext: Uint8Array;
  try {
    // crypto_aead_xchacha20poly1305_ietf_decrypt : une autre session ou une
    // autre transcription donnent une étiquette invalide.
    plaintext = sodium.aeadDecrypt(
      envelope.subarray(1 + AEAD_NONCE_BYTES),
      context,
      envelope.subarray(1, 1 + AEAD_NONCE_BYTES),
      session.key,
    );
  } catch {
    throw new CryptoError('DECRYPTION_FAILED', 'Transfert illisible.');
  }
  // slice : copies indépendantes, le clair est effacé ensuite.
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

/**
 * Efface le secret d'une session (fin du transfert, réussi ou non). La
 * session ne peut plus ni chiffrer ni déchiffrer ensuite.
 *
 * @param sodium - Implémentation libsodium.
 * @param session - Session à effacer.
 * @example
 * ```ts
 * try { ... } finally { wipeDeviceTransferSession(sodium, session); }
 * ```
 */
export function wipeDeviceTransferSession(
  sodium: SodiumBackend,
  session: DeviceTransferSession,
): void {
  sodium.wipe(session.key);
}
