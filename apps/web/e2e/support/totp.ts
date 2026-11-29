/**
 * Calcul d'un code TOTP dans les tests e2e (jamais livré).
 *
 * Rôle : jouer le rôle de l'application d'authentification de l'utilisateur,
 * à partir du secret affiché par la page d'activation de la MFA.
 *
 * Construction (RFC 6238, paramètres de Supabase Auth : SHA-1, 6 chiffres,
 * pas de 30 s) : HOTP (RFC 4226) sur le compteur `floor(t / 30)`. Le HMAC
 * vient de `@noble/hashes` (bibliothèque auditée, dépendance de test) : aucun
 * code de ce fichier n'est une primitive cryptographique, seulement le
 * protocole public du TOTP. Le code livré n'en calcule jamais : c'est Supabase
 * Auth qui vérifie les codes.
 *
 * Références : https://www.rfc-editor.org/rfc/rfc6238 ,
 * https://www.rfc-editor.org/rfc/rfc4226#section-5.3
 */
import { hmac } from '@noble/hashes/hmac.js';
import { sha1 } from '@noble/hashes/legacy.js';

/** Alphabet base32 de la RFC 4648 (secrets TOTP). */
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/**
 * Décode un secret base32 (RFC 4648, sans bourrage).
 *
 * @param secret - Secret affiché par la page d'activation.
 * @returns Les octets du secret.
 */
function decodeBase32(secret: string): Uint8Array {
  const clean = secret.replace(/[\s=]/g, '').toUpperCase();
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const character of clean) {
    const value = BASE32_ALPHABET.indexOf(character);
    if (value < 0) {
      throw new Error('Secret TOTP invalide.');
    }
    buffer = (buffer << 5) | value;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  return Uint8Array.from(bytes);
}

/**
 * Calcule le code TOTP à 6 chiffres d'un secret à un instant donné.
 *
 * @param secret - Secret base32.
 * @param at - Instant (par défaut : maintenant).
 * @returns Le code, sur 6 chiffres.
 */
export function totpCode(secret: string, at: Date = new Date()): string {
  const counter = Math.floor(at.getTime() / 1000 / 30);
  // Compteur sur 8 octets gros-boutistes (RFC 4226).
  const message = new Uint8Array(8);
  new DataView(message.buffer).setBigUint64(0, BigInt(counter));
  const digest = hmac(sha1, decodeBase32(secret), message);
  // Troncature dynamique (RFC 4226, section 5.3).
  const offset = (digest[digest.length - 1] ?? 0) & 0x0f;
  const binary =
    (((digest[offset] ?? 0) & 0x7f) << 24) |
    ((digest[offset + 1] ?? 0) << 16) |
    ((digest[offset + 2] ?? 0) << 8) |
    (digest[offset + 3] ?? 0);
  return String(binary % 1_000_000).padStart(6, '0');
}

/** Codes déjà présentés, par secret (le site refuse un code rejoué). */
const usedCodes = new Map<string, Set<string>>();

/**
 * Code TOTP jamais présenté par ce test, valable maintenant.
 *
 * Le site refuse un code déjà présenté pour le compte (anti-rejeu) : deux
 * connexions rapprochées doivent donc utiliser deux codes. On prend le code
 * de la fenêtre courante, sinon celui de la suivante (Supabase Auth tolère un
 * pas d'écart), sinon on attend la fenêtre suivante. S'il reste moins de 5 s
 * dans la fenêtre, on passe directement à la suivante (échec aléatoire évité).
 *
 * @param secret - Secret base32.
 * @returns Le code, noté comme utilisé.
 */
export async function freshTotpCode(secret: string): Promise<string> {
  const used = usedCodes.get(secret) ?? new Set<string>();
  usedCodes.set(secret, used);
  for (;;) {
    const now = Date.now();
    const remaining = 30_000 - (now % 30_000);
    const candidates =
      remaining < 5000
        ? [totpCode(secret, new Date(now + remaining))]
        : [totpCode(secret, new Date(now)), totpCode(secret, new Date(now + 30_000))];
    const code = candidates.find((candidate) => !used.has(candidate));
    if (code !== undefined) {
      used.add(code);
      return code;
    }
    await new Promise((resolve) => setTimeout(resolve, remaining + 100));
  }
}
