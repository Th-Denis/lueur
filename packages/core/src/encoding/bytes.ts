/**
 * Encodage des octets pour le transport (étape 3c-1) : base64url sans
 * bourrage, et hexadécimal minuscule.
 *
 * Rôle : faire passer des clés publiques, une sauvegarde chiffrée, un défi ou
 * une signature entre le navigateur et les actions serveur, qui n'échangent
 * que des valeurs sérialisables. Ce n'est PAS de la cryptographie : un simple
 * changement de représentation, sans secret ni aléa (règle 2 respectée).
 *
 * Pourquoi un décodage strict (alphabet, longueur, aller-retour exact) : la
 * valeur vient du client ; une écriture non canonique doit être refusée, et
 * jamais acceptée avec des bits arbitraires.
 *
 * Pourquoi une implémentation propre plutôt que `atob`, `Buffer` ou
 * `Uint8Array.fromBase64` : `@lueur/core` doit tourner à l'identique dans le
 * navigateur, dans Node et dans React Native, sans API propre à une
 * plateforme, et aucune de ces API n'est à la fois disponible partout et
 * stricte sur le bourrage.
 *
 * Pourquoi base64url et non base64 : aucun caractère `+`, `/` ni `=`, donc
 * aucune ambiguïté dans une URL, un formulaire ou un JSON.
 */

/** Alphabet base64url (RFC 4648, section 5). */
const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** Valeur base64url canonique (sans bourrage). */
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]*$/;

/**
 * Encode des octets en base64url sans bourrage.
 *
 * @param bytes - Octets à encoder.
 * @returns La chaîne encodée.
 * @example
 * ```ts
 * bytesToBase64Url(Uint8Array.of(255)); // '_w'
 * ```
 */
export function bytesToBase64Url(bytes: Uint8Array): string {
  let output = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const a = bytes[index] ?? 0;
    const b = bytes[index + 1] ?? 0;
    const c = bytes[index + 2] ?? 0;
    const triple = (a << 16) | (b << 8) | c;
    const remaining = bytes.length - index;
    output += BASE64URL_ALPHABET.charAt((triple >> 18) & 63);
    output += BASE64URL_ALPHABET.charAt((triple >> 12) & 63);
    if (remaining > 1) {
      output += BASE64URL_ALPHABET.charAt((triple >> 6) & 63);
    }
    if (remaining > 2) {
      output += BASE64URL_ALPHABET.charAt(triple & 63);
    }
  }
  return output;
}

/**
 * Décode une chaîne base64url canonique sans bourrage.
 *
 * @param text - Chaîne reçue.
 * @returns Les octets, ou `null` si la chaîne n'est pas canonique.
 * @example
 * ```ts
 * base64UrlToBytes('_w'); // Uint8Array [255]
 * ```
 */
export function base64UrlToBytes(text: unknown): Uint8Array | null {
  // Une longueur ≡ 1 (mod 4) ne correspond à aucun nombre d'octets : 6 bits
  // seuls ne forment pas un octet.
  if (typeof text !== 'string' || !BASE64URL_PATTERN.test(text) || text.length % 4 === 1) {
    return null;
  }
  const bytes = new Uint8Array(Math.floor((text.length * 3) / 4));
  let byteIndex = 0;
  for (let index = 0; index < text.length; index += 4) {
    const values = [0, 1, 2, 3].map((offset) => {
      const character = text.charAt(index + offset);
      return character === '' ? 0 : BASE64URL_ALPHABET.indexOf(character);
    });
    const [v0 = 0, v1 = 0, v2 = 0, v3 = 0] = values;
    const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    for (const shift of [16, 8, 0]) {
      if (byteIndex < bytes.length) {
        bytes[byteIndex] = (triple >> shift) & 255;
        byteIndex += 1;
      }
    }
  }
  // Aller-retour exact : refuse les bits de bourrage non nuls.
  return bytesToBase64Url(bytes) === text ? bytes : null;
}

/**
 * Encode des octets en hexadécimal minuscule.
 *
 * Sert au sel Argon2id, que le domaine SQL `public.argon2id_kdf_params`
 * attend en hexadécimal minuscule (une seule écriture possible par valeur).
 *
 * @param bytes - Octets à encoder.
 * @returns La chaîne hexadécimale.
 * @example
 * ```ts
 * bytesToHex(Uint8Array.of(0, 255)); // '00ff'
 * ```
 */
export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Décode une chaîne hexadécimale minuscule.
 *
 * Sert aussi à relire les `bytea` renvoyés par PostgREST (`\x` retiré).
 *
 * @param text - Chaîne reçue.
 * @returns Les octets, ou `null` si la chaîne n'est pas de l'hexadécimal
 *   minuscule de longueur paire.
 * @example
 * ```ts
 * hexToBytes('00ff'); // Uint8Array [0, 255]
 * hexToBytes('00FF'); // null (majuscules refusées)
 * ```
 */
export function hexToBytes(text: unknown): Uint8Array | null {
  // Minuscules seulement : une seule écriture acceptée par valeur.
  if (typeof text !== 'string' || !/^(?:[0-9a-f]{2})*$/.test(text)) {
    return null;
  }
  const bytes = new Uint8Array(text.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(text.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}
