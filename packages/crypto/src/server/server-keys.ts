/**
 * Clés secrètes du serveur applicatif (actions serveur Next.js), dérivées d'un
 * secret unique.
 *
 * Rôle : à partir d'un secret de 32 octets fourni par l'environnement du
 * serveur (jamais dans le dépôt, jamais côté client), dériver une clé distincte
 * par usage :
 * - `attemptSubject` : pseudonymiser les sujets des compteurs de tentatives
 *   (email normalisé, adresse IP, jeton de cookie d'appareil, identifiant du
 *   compte pour le compteur `mfa_verify`) ;
 * - `auditIp` : pseudonymiser l'adresse IP écrite dans le journal de sécurité ;
 * - `deviceCookie` : authentifier (MAC) le cookie d'appareil connu ;
 * - `mfaRecoveryCode` : hacher les codes de secours MFA (étape 3b-2) ;
 * - `totpReplay` : hacher les codes TOTP présentés au site, pour en refuser le
 *   rejeu (étape 3b-2, relecture de sécurité N9 : une clé par usage).
 *
 * Pourquoi des clés distinctes (ADR 0008, décision « clés BLAKE2b distinctes
 * pour le journal et les tentatives ») : une empreinte d'IP du journal ne doit
 * pas pouvoir être rapprochée d'une empreinte du compteur de tentatives, et la
 * fuite d'un usage ne doit rien révéler des autres. Le journal est conservé un
 * an, les compteurs 24 h : on peut ainsi faire tourner une clé sans l'autre.
 *
 * Construction : clé = BLAKE2b-256 à clé (`crypto_generichash`), avec le secret
 * comme clé et l'étiquette « lueur/server-key/v1/<usage> » comme message.
 * BLAKE2b à clé est une fonction pseudo-aléatoire (PRF) : la clé dérivée est
 * la sortie de cette PRF sur une étiquette propre à l'usage. C'est le même
 * principe que `crypto_kdf_derive_from_key` de libsodium, qui passe toutefois
 * l'identifiant et le contexte dans les paramètres « salt » et « personal »
 * de BLAKE2b, absents de l'interface commune ; ici, l'étiquette est le
 * message. Aucune primitive maison (règle 2) : uniquement libsodium.
 *
 * Ce module est réservé au serveur : il n'est exporté que par
 * `@lueur/crypto/server`, jamais par le point d'entrée du navigateur.
 *
 * Documentation BLAKE2b : https://doc.libsodium.org/hashing/generic_hashing
 * Dérivation de clés : https://doc.libsodium.org/key_derivation
 */
import { assertLength, utf8 } from '../bytes';
import { HASH_BYTES } from '../constants';
import { CryptoError, guardSodium } from '../errors';
import type { SodiumBackend } from '../sodium/sodium-backend';

/** Taille du secret du serveur, en octets (256 bits). */
export const SERVER_SECRET_BYTES = 32;

/** Préfixe des étiquettes de dérivation, versionné pour une rotation future. */
const SERVER_KEY_LABEL_PREFIX = 'lueur/server-key/v1/';

/**
 * Usage d'une clé du serveur, un par famille de données protégées. L'étiquette
 * de dérivation est « lueur/server-key/v1/<usage> ».
 */
export type ServerKeyPurpose =
  'attempt-subject' | 'audit-ip' | 'device-cookie' | 'mfa-recovery-code' | 'totp-replay';

/** Clés dérivées du secret du serveur, une par usage (32 octets chacune). */
export interface ServerKeys {
  /** Pseudonymisation des sujets des compteurs de tentatives. */
  readonly attemptSubject: Uint8Array;
  /** Pseudonymisation des adresses IP du journal de sécurité. */
  readonly auditIp: Uint8Array;
  /** Authentification (MAC) du cookie d'appareil connu. */
  readonly deviceCookie: Uint8Array;
  /** Hachage des codes de secours MFA. */
  readonly mfaRecoveryCode: Uint8Array;
  /** Hachage des codes TOTP présentés (anti-rejeu). */
  readonly totpReplay: Uint8Array;
}

/** Alphabet base64 standard, avec bourrage : seul format accepté pour le secret. */
const STRICT_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Décode le secret du serveur depuis sa forme base64 (variable d'environnement).
 *
 * Pourquoi un décodage strict (alphabet, bourrage, aller-retour exact) : un
 * secret tronqué ou mal copié doit être refusé au démarrage, et non accepté
 * silencieusement avec moins d'entropie.
 *
 * @param base64 - Secret encodé en base64 standard (44 caractères pour 32 octets).
 * @returns Le secret, 32 octets.
 * @throws {CryptoError} `INVALID_INPUT` si la valeur n'est pas un base64 strict
 *   de 32 octets (le message ne contient jamais la valeur).
 * @example
 * ```ts
 * const secret = parseServerSecret(process.env['LUEUR_SERVER_SECRET'] ?? '');
 * ```
 */
export function parseServerSecret(base64: string): Uint8Array {
  // Alphabet et bourrage vérifiés avant tout décodage (atob est permissif).
  if (typeof base64 !== 'string' || !STRICT_BASE64.test(base64)) {
    throw new CryptoError('INVALID_INPUT', 'Secret du serveur : base64 attendu.');
  }
  // Décodage en octets bruts (une « chaîne binaire » par caractère).
  const decoded = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
  // L'aller-retour exclut les encodages non canoniques (bits de bourrage non nuls).
  if (btoa(String.fromCharCode(...decoded)) !== base64) {
    throw new CryptoError('INVALID_INPUT', 'Secret du serveur : base64 non canonique.');
  }
  // Exactement 256 bits : ni secret tronqué, ni valeur plus longue mal copiée.
  assertLength(decoded, SERVER_SECRET_BYTES, 'Secret du serveur');
  return decoded;
}

/**
 * Dérive la clé d'un usage à partir du secret du serveur.
 *
 * @param sodium - Implémentation libsodium.
 * @param secret - Secret du serveur, 32 octets.
 * @param purpose - Usage de la clé.
 * @returns La clé de l'usage, 32 octets.
 */
function deriveKey(
  sodium: SodiumBackend,
  secret: Uint8Array,
  purpose: ServerKeyPurpose,
): Uint8Array {
  // crypto_generichash(32, message, clé) : BLAKE2b-256 à clé, utilisé comme
  // PRF. Message = étiquette versionnée de l'usage ; clé = secret du serveur.
  // guardSodium traduit toute erreur de libsodium en CryptoError neutre.
  return guardSodium(
    () => sodium.genericHash(HASH_BYTES, utf8(`${SERVER_KEY_LABEL_PREFIX}${purpose}`), secret),
    'Échec de la dérivation d’une clé du serveur.',
  );
}

/**
 * Dérive toutes les clés du serveur à partir de son secret.
 *
 * @param sodium - Implémentation libsodium.
 * @param secret - Secret du serveur, 32 octets (voir `parseServerSecret`).
 * @returns Une clé distincte par usage, gelée.
 * @throws {CryptoError} `INVALID_INPUT` si le secret n'a pas 32 octets ;
 *   `OPERATION_FAILED` si libsodium échoue.
 * @example
 * ```ts
 * const keys = deriveServerKeys(sodium, parseServerSecret(rawSecret));
 * ```
 */
export function deriveServerKeys(sodium: SodiumBackend, secret: Uint8Array): ServerKeys {
  assertLength(secret, SERVER_SECRET_BYTES, 'Secret du serveur');
  // Une dérivation par usage ; objet gelé pour qu'aucun appelant ne remplace
  // une clé par une autre.
  return Object.freeze({
    attemptSubject: deriveKey(sodium, secret, 'attempt-subject'),
    auditIp: deriveKey(sodium, secret, 'audit-ip'),
    deviceCookie: deriveKey(sodium, secret, 'device-cookie'),
    mfaRecoveryCode: deriveKey(sodium, secret, 'mfa-recovery-code'),
    totpReplay: deriveKey(sodium, secret, 'totp-replay'),
  });
}
