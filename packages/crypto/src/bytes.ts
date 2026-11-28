/**
 * Utilitaires d'octets internes à `@lueur/crypto` (aucune cryptographie).
 *
 * Rôle : encodages canoniques et vérifications de taille partagés par les
 * modules du paquet. Pourquoi les écrire ici plutôt qu'utiliser libsodium :
 * la version mobile de libsodium n'expose pas `to_hex`, `from_base64` ni
 * `compare` de façon identique au web ; ces fonctions ne manipulent aucun
 * secret de façon sensible au temps.
 */
import { CryptoError } from './errors';

/**
 * Type minimal de `TextEncoder`, présent à l'exécution dans Node, les
 * navigateurs et Hermes (React Native), mais absent des types de React Native.
 * Pourquoi une déclaration locale : éviter d'importer tous les types DOM
 * dans l'app mobile pour une seule classe.
 */
declare const TextEncoder: new () => { encode(input: string): Uint8Array };

/** Encodeur UTF-8 partagé. */
const UTF8_ENCODER = new TextEncoder();

/**
 * Encode une chaîne en UTF-8.
 *
 * @param text - Texte à encoder.
 * @returns Les octets UTF-8.
 */
export function utf8(text: string): Uint8Array {
  return UTF8_ENCODER.encode(text);
}

/**
 * Concatène plusieurs tableaux d'octets.
 *
 * @param parts - Morceaux, dans l'ordre.
 * @returns Un nouveau tableau contenant tous les octets.
 */
export function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((length, part) => length + part.length, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

/**
 * Encode un champ avec sa longueur sur 4 octets (gros-boutiste), puis ses octets.
 *
 * Pourquoi : une suite de champs ainsi encodés est canonique et non ambiguë —
 * on ne peut pas déplacer d'octets d'un champ à l'autre (« ab|c » ≠ « a|bc »),
 * ce qui est indispensable pour un message signé.
 *
 * @param field - Octets du champ.
 * @returns Longueur suivie des octets.
 * @throws {CryptoError} `INVALID_INPUT` si le champ dépasse 4 Gio.
 */
export function lengthPrefixed(field: Uint8Array): Uint8Array {
  if (field.length > 0xffffffff) {
    throw new CryptoError('INVALID_INPUT', 'Champ trop long pour être encodé.');
  }
  const prefix = new Uint8Array(4);
  new DataView(prefix.buffer).setUint32(0, field.length, false);
  return concatBytes(prefix, field);
}

/**
 * Vérifie qu'un tableau d'octets a exactement la taille attendue.
 *
 * @param value - Valeur à vérifier.
 * @param expectedLength - Taille attendue, en octets.
 * @param label - Nom du paramètre, pour le message d'erreur (jamais sa valeur).
 * @throws {CryptoError} `INVALID_INPUT` si la valeur n'est pas un `Uint8Array`
 *   de la bonne taille.
 */
export function assertLength(value: unknown, expectedLength: number, label: string): void {
  if (!(value instanceof Uint8Array) || value.length !== expectedLength) {
    throw new CryptoError('INVALID_INPUT', `${label} : ${String(expectedLength)} octets attendus.`);
  }
}

/**
 * Encode des octets en hexadécimal minuscule (vecteurs de test, empreintes).
 *
 * @param bytes - Octets à encoder.
 * @returns La chaîne hexadécimale.
 */
export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Décode une chaîne hexadécimale.
 *
 * @param hex - Chaîne de longueur paire, chiffres hexadécimaux uniquement.
 * @returns Les octets décodés.
 * @throws {CryptoError} `INVALID_INPUT` si la chaîne n'est pas hexadécimale.
 */
export function fromHex(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(hex)) {
    throw new CryptoError('INVALID_INPUT', 'Chaîne hexadécimale invalide.');
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

/**
 * Format canonique d'un identifiant UUID (minuscules, avec tirets).
 * Pourquoi l'imposer : ces identifiants entrent dans les données associées et
 * les messages signés ; une seule écriture possible évite qu'un même item ait
 * deux représentations (« A1… » et « a1… »).
 */
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Vérifie qu'une chaîne est un UUID au format canonique.
 *
 * @param value - Identifiant à vérifier.
 * @param label - Nom du paramètre, pour le message d'erreur.
 * @throws {CryptoError} `INVALID_INPUT` si le format est incorrect.
 */
export function assertCanonicalUuid(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !CANONICAL_UUID.test(value)) {
    throw new CryptoError('INVALID_INPUT', `${label} : UUID en minuscules attendu.`);
  }
}

/** Plus grande révision représentable sur 4 octets. */
export const MAX_REVISION = 0xffffffff;

/**
 * Vérifie qu'une révision d'item est un entier de 1 à 2^32 − 1.
 *
 * @param value - Révision à vérifier.
 * @throws {CryptoError} `INVALID_INPUT` si la valeur n'est pas valide.
 */
export function assertRevision(value: unknown): asserts value is number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_REVISION) {
    throw new CryptoError('INVALID_INPUT', 'Révision : entier de 1 à 4 294 967 295 attendu.');
  }
}

/**
 * Encode un entier non signé sur 4 octets, gros-boutiste.
 *
 * @param value - Entier de 0 à 2^32 − 1 (déjà validé par l'appelant).
 * @returns Les 4 octets.
 */
export function uint32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, false);
  return bytes;
}
