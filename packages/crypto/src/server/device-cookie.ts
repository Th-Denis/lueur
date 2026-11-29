/**
 * Cookie d'appareil connu (OWASP, « device cookies »), pour l'exemption du
 * verrouillage par identifiant (ADR 0008, « À faire en 3b »).
 *
 * Problème traité : le verrouillage progressif par identifiant permet à un
 * tiers de bloquer la connexion d'un compte en multipliant les échecs (c'est
 * le prix de l'absence d'énumération). Un appareil qui s'est déjà connecté
 * avec succès à ce compte reçoit un cookie signé par le serveur ; tant qu'il
 * le présente, le verrou par identifiant ne s'applique pas à lui. Le titulaire
 * légitime n'est donc pas bloqué par l'attaquant.
 *
 * Garde-fous :
 * - le cookie est lié à l'empreinte de l'email du compte : il n'exempte que
 *   pour ce compte ;
 * - chaque cookie porte un identifiant aléatoire, compté séparément : un
 *   cookie volé n'ouvre pas un nombre illimité d'essais de mot de passe ;
 * - durée de validité bornée, vérifiée par le serveur (date d'émission signée) ;
 * - le verrou par IP s'applique toujours.
 *
 * Format v1 du jeton (53 octets, puis base64url sans bourrage) :
 * [version (1 octet) = 1] [identifiant (16 octets)] [émission, secondes Unix
 * (4 octets, gros-boutiste)] [MAC (32 octets)].
 * MAC = BLAKE2b-256 à clé `deviceCookie` sur : étiquette de domaine, empreinte
 * de l'email (32 octets), puis les 21 premiers octets du jeton, chaque champ
 * préfixé de sa longueur.
 *
 * Pourquoi `timingSafeEqual` de Node : la comparaison du MAC doit prendre un
 * temps indépendant des octets comparés (sinon un attaquant forgerait le MAC
 * octet par octet). L'interface commune libsodium n'expose pas `sodium_memcmp` ;
 * ce module est réservé au serveur Node, où `timingSafeEqual` est la
 * comparaison à temps constant de référence. Ce n'est pas une primitive
 * cryptographique, seulement une comparaison.
 *
 * Documentation :
 * - OWASP, Slow Down Online Guessing Attacks with Device Cookies :
 *   https://owasp.org/www-community/Slow_Down_Online_Guessing_Attacks_with_Device_Cookies
 * - BLAKE2b : https://doc.libsodium.org/hashing/generic_hashing
 * - Aléa : https://doc.libsodium.org/generating_random_data
 * - Comparaison à temps constant (`sodium_memcmp`, non exposée par
 *   l'interface commune) : https://doc.libsodium.org/helpers#constant-time-test-for-equality
 */
import { timingSafeEqual } from 'node:crypto';

import { assertLength, concatBytes, lengthPrefixed, toHex, uint32, utf8 } from '../bytes';
import { HASH_BYTES } from '../constants';
import { guardRandom, guardSodium, CryptoError } from '../errors';
import type { SodiumBackend } from '../sodium/sodium-backend';

/** Version du format du jeton. */
const DEVICE_COOKIE_VERSION = 1;
/** Taille de l'identifiant aléatoire (128 bits). */
const DEVICE_COOKIE_ID_BYTES = 16;
/** Taille de l'en-tête signé : version, identifiant, date d'émission. */
const DEVICE_COOKIE_HEADER_BYTES = 1 + DEVICE_COOKIE_ID_BYTES + 4;
/** Taille totale du jeton décodé. */
const DEVICE_COOKIE_BYTES = DEVICE_COOKIE_HEADER_BYTES + HASH_BYTES;
/** Étiquette de domaine du MAC. */
const DEVICE_COOKIE_DOMAIN = 'lueur/device-cookie/v1';
/**
 * Avance tolérée de la date d'émission sur l'horloge du serveur, en secondes.
 * Pourquoi : plusieurs instances du serveur peuvent avoir un léger décalage.
 */
const CLOCK_SKEW_SECONDS = 60;

/** Jeton base64url : seuls ces caractères sont acceptés. */
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** Résultat de la vérification d'un cookie d'appareil. */
export type DeviceCookieVerification =
  | {
      /** Cookie authentique, lié à ce compte et non expiré. */
      readonly valid: true;
      /** Identifiant du cookie (hexadécimal), sujet de son propre compteur. */
      readonly cookieId: string;
    }
  | { readonly valid: false };

/**
 * Encode des octets en base64url sans bourrage (RFC 4648, section 5).
 *
 * @param bytes - Octets à encoder.
 * @returns La chaîne base64url.
 */
function toBase64Url(bytes: Uint8Array): string {
  // base64 standard, puis alphabet « URL » et sans « = » (valeur de cookie
  // sans caractère à échapper).
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}

/**
 * Décode une chaîne base64url sans bourrage, ou renvoie `undefined` si elle
 * est mal formée (jamais d'exception : un cookie est une entrée hostile).
 *
 * @param text - Chaîne à décoder.
 * @returns Les octets, ou `undefined`.
 */
function fromBase64Url(text: string): Uint8Array | undefined {
  // Alphabet vérifié avant le décodage : atob accepterait des espaces.
  if (!BASE64URL.test(text)) {
    return undefined;
  }
  // Retour à l'alphabet standard attendu par atob (le bourrage est facultatif).
  const base64 = text.replaceAll('-', '+').replaceAll('_', '/');
  try {
    const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
    // Aller-retour exact : refuse les encodages non canoniques.
    return toBase64Url(bytes) === text ? bytes : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Calcule le MAC d'un en-tête de jeton pour un compte.
 *
 * @param sodium - Implémentation libsodium.
 * @param key - Clé `deviceCookie` du serveur.
 * @param emailSubjectHash - Empreinte de l'email du compte (32 octets).
 * @param header - Version, identifiant et date d'émission (21 octets).
 * @returns Le MAC, 32 octets.
 */
function computeMac(
  sodium: SodiumBackend,
  key: Uint8Array,
  emailSubjectHash: Uint8Array,
  header: Uint8Array,
): Uint8Array {
  // Champs préfixés de leur longueur : aucune ambiguïté de découpage, et
  // l'étiquette de domaine sépare ce MAC de tout autre usage de la clé.
  const message = concatBytes(
    lengthPrefixed(utf8(DEVICE_COOKIE_DOMAIN)),
    lengthPrefixed(emailSubjectHash),
    lengthPrefixed(header),
  );
  // crypto_generichash(32, message, clé) : BLAKE2b-256 à clé, utilisé comme MAC.
  return guardSodium(
    () => sodium.genericHash(HASH_BYTES, message, key),
    'Échec du calcul du cookie d’appareil.',
  );
}

/**
 * Émet un cookie d'appareil connu, après une connexion réussie.
 *
 * @param sodium - Implémentation libsodium.
 * @param key - Clé `deviceCookie` du serveur (32 octets).
 * @param emailSubjectHash - Empreinte `email` du compte (`hashAttemptSubject`).
 * @param nowSeconds - Heure du serveur, en secondes Unix.
 * @returns Le jeton, en base64url (71 caractères), à poser dans un cookie
 *   httpOnly, Secure, SameSite=Strict.
 * @throws {CryptoError} `INVALID_INPUT` si une entrée est invalide ;
 *   `RANDOM_SOURCE_UNAVAILABLE` si l'aléa manque.
 * @example
 * ```ts
 * const token = issueDeviceCookie(sodium, keys.deviceCookie, emailHash, Math.floor(Date.now() / 1000));
 * ```
 */
export function issueDeviceCookie(
  sodium: SodiumBackend,
  key: Uint8Array,
  emailSubjectHash: Uint8Array,
  nowSeconds: number,
): string {
  // Entrées fournies par le serveur : une taille inattendue est une erreur de
  // programmation, signalée plutôt que tolérée.
  assertLength(key, HASH_BYTES, 'Clé du cookie d’appareil');
  assertLength(emailSubjectHash, HASH_BYTES, 'Empreinte de l’email');
  // La date tient sur 32 bits non signés (jusqu'en 2106).
  if (!Number.isInteger(nowSeconds) || nowSeconds < 0 || nowSeconds > 0xffffffff) {
    throw new CryptoError('INVALID_INPUT', 'Date d’émission invalide.');
  }
  // Identifiant aléatoire (randombytes_buf) : rend chaque cookie unique et
  // compté à part.
  const cookieId = guardRandom(() => sodium.randomBytes(DEVICE_COOKIE_ID_BYTES));
  // En-tête signé : version, identifiant, date d'émission gros-boutiste.
  const header = concatBytes(Uint8Array.of(DEVICE_COOKIE_VERSION), cookieId, uint32(nowSeconds));
  // MAC lié à l'empreinte de l'email : le cookie n'exempte que pour ce compte.
  const mac = computeMac(sodium, key, emailSubjectHash, header);
  // Jeton = en-tête puis MAC, encodé pour une valeur de cookie.
  return toBase64Url(concatBytes(header, mac));
}

/**
 * Vérifie un cookie d'appareil présenté lors d'une tentative de connexion.
 *
 * Ne lève jamais d'exception pour un jeton invalide : un cookie vient du
 * client, donc d'une source hostile ; le résultat est simplement « non valide »
 * (le verrou par identifiant s'applique alors normalement).
 *
 * @param sodium - Implémentation libsodium.
 * @param key - Clé `deviceCookie` du serveur (32 octets).
 * @param token - Valeur du cookie, telle que reçue.
 * @param emailSubjectHash - Empreinte `email` du compte visé par la tentative.
 * @param nowSeconds - Heure du serveur, en secondes Unix.
 * @param maxAgeSeconds - Durée de validité maximale du cookie.
 * @returns `{ valid: true, cookieId }` si le cookie est authentique, lié à ce
 *   compte et non expiré ; `{ valid: false }` sinon.
 * @throws {CryptoError} `INVALID_INPUT` si la clé ou l'empreinte (fournies par
 *   le serveur, pas par le client) sont mal formées.
 * @example
 * ```ts
 * const result = verifyDeviceCookie(sodium, keys.deviceCookie, cookie, emailHash, now, 90 * 86_400);
 * ```
 */
export function verifyDeviceCookie(
  sodium: SodiumBackend,
  key: Uint8Array,
  token: string,
  emailSubjectHash: Uint8Array,
  nowSeconds: number,
  maxAgeSeconds: number,
): DeviceCookieVerification {
  // Clé et empreinte viennent du serveur : erreur levée si elles sont fausses.
  assertLength(key, HASH_BYTES, 'Clé du cookie d’appareil');
  assertLength(emailSubjectHash, HASH_BYTES, 'Empreinte de l’email');
  // Un seul résultat négatif, sans motif : rien n'aide à forger un jeton.
  const invalid = { valid: false } as const;

  if (typeof token !== 'string') {
    return invalid;
  }
  // Taille exacte et version connue, avant tout calcul.
  const bytes = fromBase64Url(token);
  if (bytes?.length !== DEVICE_COOKIE_BYTES || bytes[0] !== DEVICE_COOKIE_VERSION) {
    return invalid;
  }

  // Découpage : en-tête signé (21 octets), puis MAC reçu (32 octets).
  const header = bytes.subarray(0, DEVICE_COOKIE_HEADER_BYTES);
  const receivedMac = bytes.subarray(DEVICE_COOKIE_HEADER_BYTES);
  // MAC recalculé pour le compte visé par la tentative : un cookie d'un autre
  // compte ne correspond pas.
  const expectedMac = computeMac(sodium, key, emailSubjectHash, header);
  // Comparaison à temps constant : aucune fuite sur le nombre d'octets corrects.
  if (!timingSafeEqual(receivedMac, expectedMac)) {
    return invalid;
  }

  // La date n'est lue qu'après le MAC : elle est alors authentique.
  const issuedAt = new DataView(header.buffer, header.byteOffset, header.length).getUint32(
    1 + DEVICE_COOKIE_ID_BYTES,
    false,
  );
  // Refus d'un jeton daté du futur (au-delà du décalage toléré) ou expiré.
  if (issuedAt > nowSeconds + CLOCK_SKEW_SECONDS || nowSeconds - issuedAt > maxAgeSeconds) {
    return invalid;
  }

  // L'identifiant, en hexadécimal, sert de sujet au compteur propre au cookie.
  return { valid: true, cookieId: toHex(header.subarray(1, 1 + DEVICE_COOKIE_ID_BYTES)) };
}
