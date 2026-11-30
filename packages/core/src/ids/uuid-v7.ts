/**
 * Identifiants UUID v7 générés par le client (étape 5c-1, ADR 0016, D2).
 *
 * Pourquoi côté client : l'identifiant d'un calendrier (et, en 5c-2, d'un
 * item) est signé avec son contenu chiffré ; il doit donc être connu AVANT
 * l'appel à la base. La base vérifie qu'il s'agit bien d'un UUID v7
 * (`private.is_uuid_v7`) et refuse un identifiant déjà pris.
 *
 * Pourquoi une fonction pure qui reçoit l'heure et l'aléa : `@lueur/core`
 * tourne à l'identique dans le navigateur, Node et React Native, sans API
 * propre à une plateforme. L'appelant fournit l'aléa de libsodium
 * (`LueurCrypto.randomBytes`) : la règle 2 réserve tout aléa à
 * `packages/crypto`, et le lint interdit l'objet global `crypto` ailleurs.
 * Un identifiant n'est pas un secret.
 *
 * Format (RFC 9562, section 5.7) : 48 bits d'horodatage Unix en
 * millisecondes, 4 bits de version (7), 12 bits aléatoires, 2 bits de
 * variante (10), 62 bits aléatoires.
 */

/** Source d'aléa : remplit le tableau reçu d'octets aléatoires. */
export type RandomFill = (bytes: Uint8Array) => void;

/** Forme d'un UUID v7 en minuscules (version 7, variante RFC 9562). */
export const UUID_V7_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Plus grand horodatage représentable sur 48 bits. */
const MAX_TIMESTAMP_MS = 2 ** 48 - 1;

/**
 * Génère un UUID v7.
 *
 * @param randomFill - Source d'aléa (par exemple
 *   `(bytes) => bytes.set(lueurCrypto.randomBytes(bytes.length))`).
 * @param nowMs - Heure Unix en millisecondes (par défaut `Date.now()`).
 *   L'heure de l'appareil ne décide ici de rien : elle ne sert qu'à ordonner
 *   les identifiants.
 * @returns L'identifiant, en minuscules.
 * @throws {RangeError} si l'heure n'est pas un entier entre 0 et 2^48 − 1.
 * @example
 * ```ts
 * const calendarId = generateUuidV7((bytes) => bytes.set(lueurCrypto.randomBytes(bytes.length)));
 * ```
 */
export function generateUuidV7(randomFill: RandomFill, nowMs: number = Date.now()): string {
  if (!Number.isInteger(nowMs) || nowMs < 0 || nowMs > MAX_TIMESTAMP_MS) {
    throw new RangeError('Horodatage invalide.');
  }
  const bytes = new Uint8Array(16);
  randomFill(bytes);
  // Octets 0 à 5 : horodatage en gros-boutiste. Division plutôt que décalage
  // de bits : les opérateurs binaires de JavaScript tronquent à 32 bits.
  let timestamp = nowMs;
  for (let index = 5; index >= 0; index -= 1) {
    bytes[index] = timestamp % 256;
    timestamp = Math.floor(timestamp / 256);
  }
  // Octet 6 : version 7 dans les 4 bits de poids fort.
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
  // Octet 8 : variante « 10 » dans les 2 bits de poids fort.
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  let hex = '';
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Dit si une valeur est un UUID v7 en minuscules.
 *
 * @param value - Valeur à tester.
 * @returns `true` pour un UUID v7 canonique.
 * @example
 * ```ts
 * isUuidV7('0192f0c1-8a3b-7c4d-9e5f-0123456789ab'); // true
 * ```
 */
export function isUuidV7(value: unknown): value is string {
  return typeof value === 'string' && UUID_V7_PATTERN.test(value);
}
