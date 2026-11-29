/**
 * Empreinte d'un code TOTP présenté au site, pour en refuser le rejeu
 * (étape 3b-2, OWASP ASVS 4.0.3, exigence 2.8.4 : un code à usage unique ne
 * sert qu'une fois dans sa fenêtre de validité).
 *
 * Pourquoi : Supabase Auth (GoTrue v2.198) accepte deux fois le même code
 * pendant sa fenêtre (30 s, ±1 pas de tolérance), constaté par un test e2e. Le
 * serveur web « réclame » donc chaque code auprès de la base
 * (`public.claim_totp_code`) AVANT de le transmettre : un code déjà présenté
 * pour ce compte, juste ou faux, est refusé sans appel à GoTrue.
 *
 * Construction : BLAKE2b-256 à clé (`crypto_generichash`) avec la clé
 * `totpReplay` du serveur, propre à cet usage (une clé par usage, ADR 0009),
 * sur une étiquette de domaine, l'identifiant du compte et le code, préfixés
 * de leur longueur.
 *
 * Pourquoi une clé : un code TOTP n'a que 10⁶ valeurs ; sans clé, la base
 * révélerait les codes récents par simple recherche exhaustive. Ils ne servent
 * plus à rien après 90 s, mais rien ne doit permettre de les relire.
 *
 * Documentation BLAKE2b : https://doc.libsodium.org/hashing/generic_hashing
 */
import { assertCanonicalUuid, assertLength, concatBytes, lengthPrefixed, utf8 } from '../bytes';
import { HASH_BYTES } from '../constants';
import { guardSodium } from '../errors';
import type { SodiumBackend } from '../sodium/sodium-backend';

/** Étiquette de domaine des empreintes de codes TOTP. */
const TOTP_CODE_DOMAIN = 'lueur/totp-code/v1';

/** Forme d'un code TOTP (6 chiffres, déjà normalisé par Zod). */
const TOTP_CODE_PATTERN = /^\d{6}$/;

/**
 * Calcule l'empreinte d'un code TOTP présenté pour un compte.
 *
 * @param sodium - Implémentation libsodium.
 * @param key - Clé `totpReplay` du serveur (32 octets).
 * @param userId - Identifiant du compte (UUID canonique en minuscules).
 * @param code - Code à 6 chiffres.
 * @returns L'empreinte (32 octets), ou `null` si le code n'a pas la forme
 *   attendue (saisie du client : jamais d'exception).
 * @throws {CryptoError} `INVALID_INPUT` si la clé ou l'identifiant (fournis
 *   par le serveur) sont invalides ; `OPERATION_FAILED` si libsodium échoue.
 * @example
 * ```ts
 * const hash = hashTotpCode(sodium, keys.totpReplay, userId, '123456');
 * ```
 */
export function hashTotpCode(
  sodium: SodiumBackend,
  key: Uint8Array,
  userId: string,
  code: unknown,
): Uint8Array | null {
  // Clé et identifiant viennent du serveur : une erreur de forme est levée.
  assertLength(key, HASH_BYTES, 'Clé de l’anti-rejeu TOTP');
  assertCanonicalUuid(userId, 'Identifiant du compte');
  // Le code vient du client : une forme invalide n'est pas une erreur.
  if (typeof code !== 'string' || !TOTP_CODE_PATTERN.test(code)) {
    return null;
  }
  // Champs préfixés de leur longueur : domaine propre, compte, code.
  const message = concatBytes(
    lengthPrefixed(utf8(TOTP_CODE_DOMAIN)),
    lengthPrefixed(utf8(userId)),
    lengthPrefixed(utf8(code)),
  );
  // crypto_generichash(32, message, clé) : BLAKE2b-256 à clé `totpReplay`.
  return guardSodium(
    () => sodium.genericHash(HASH_BYTES, message, key),
    'Échec du calcul de l’empreinte d’un code TOTP.',
  );
}
