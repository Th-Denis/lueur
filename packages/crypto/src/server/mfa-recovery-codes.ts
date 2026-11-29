/**
 * Codes de secours de la MFA (étape 3b-2, décision de Thibaut du 2026-11-29).
 *
 * Rôle : générer les 10 codes remis à l'utilisateur quand il active la MFA
 * TOTP, et calculer l'empreinte d'un code, seule valeur envoyée à la base
 * (`private.mfa_recovery_codes`). Un code sert une seule fois ; son usage
 * retire le TOTP du compte (le titulaire a perdu son application).
 *
 * Format d'un code : 12 caractères de l'alphabet base32 de Crockford
 * (0-9, A-Z sans I, L, O, U), affichés en trois groupes de quatre
 * (« 7K3M-QX9D-T2HB »). Chaque caractère porte 5 bits : 60 bits d'entropie
 * par code, au-delà des 50 bits exigés.
 *
 * Pourquoi Crockford : pas de caractère ambigu à la lecture ou à la recopie
 * (O et 0, I et 1, L et 1) ; la saisie est normalisée (minuscules acceptées,
 * O lu 0, I et L lus 1, tirets et espaces ignorés).
 *
 * Empreinte : BLAKE2b-256 à clé secrète `mfaRecoveryCode` du serveur
 * (`crypto_generichash`), sur l'étiquette de domaine, l'identifiant du compte
 * et le code normalisé, préfixés de leur longueur.
 * - Pourquoi une clé : 60 bits se parcourent hors ligne avec du matériel
 *   dédié ; avec la clé, gardée hors de la base, une fuite de la base ne
 *   permet pas de retrouver un code.
 * - Pourquoi pas Argon2id : la clé suffit (le secret du serveur n'est pas dans
 *   la base), et un hachage lent par code ferait de chaque tentative un coût
 *   serveur exploitable (10 empreintes à comparer).
 * - Pourquoi l'identifiant du compte dans le message : un même code tiré pour
 *   deux comptes donne deux empreintes sans lien, et une empreinte ne peut pas
 *   être recopiée d'un compte à l'autre.
 *
 * Documentation BLAKE2b : https://doc.libsodium.org/hashing/generic_hashing
 * Aléa : https://doc.libsodium.org/generating_random_data
 */
import { assertCanonicalUuid, assertLength, concatBytes, lengthPrefixed, utf8 } from '../bytes';
import { HASH_BYTES } from '../constants';
import { guardRandom, guardSodium } from '../errors';
import type { SodiumBackend } from '../sodium/sodium-backend';

/** Nombre de codes remis à chaque activation de la MFA. */
export const MFA_RECOVERY_CODE_COUNT = 10;

/** Nombre de caractères significatifs d'un code (5 bits chacun : 60 bits). */
export const MFA_RECOVERY_CODE_LENGTH = 12;

/** Alphabet base32 de Crockford : 32 symboles, sans I, L, O ni U. */
const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** Étiquette de domaine des empreintes. */
const MFA_RECOVERY_CODE_DOMAIN = 'lueur/mfa-recovery-code/v1';

/**
 * Longueur maximale d'une saisie avant normalisation.
 * Pourquoi : le texte vient du client ; on refuse d'emblée une saisie
 * démesurée (12 caractères + séparateurs tiennent largement en 32).
 */
const MAX_INPUT_LENGTH = 32;

/**
 * Tire un code au hasard, sans biais.
 *
 * Pourquoi `octet & 31` est sans biais : 256 est un multiple de 32, chaque
 * symbole correspond donc exactement à 8 valeurs d'octet.
 *
 * @param sodium - Implémentation libsodium.
 * @returns Le code, 12 caractères sans séparateur.
 * @throws {CryptoError} `RANDOM_SOURCE_UNAVAILABLE` si l'aléa manque.
 */
function drawCode(sodium: SodiumBackend): string {
  // randombytes_buf : 12 octets du générateur sécurisé du système.
  const bytes = guardRandom(() => sodium.randomBytes(MFA_RECOVERY_CODE_LENGTH));
  let code = '';
  for (const byte of bytes) {
    // Les 5 bits de poids faible choisissent le symbole.
    code += CROCKFORD_ALPHABET.charAt(byte & 31);
  }
  return code;
}

/**
 * Met un code en forme d'affichage : trois groupes de quatre caractères.
 *
 * @param code - Code normalisé (12 caractères).
 * @returns Par exemple « 7K3M-QX9D-T2HB ».
 */
function formatCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}`;
}

/**
 * Génère les codes de secours d'une activation de la MFA, tous distincts.
 *
 * @param sodium - Implémentation libsodium.
 * @returns 10 codes, au format d'affichage, à montrer une seule fois.
 * @throws {CryptoError} `RANDOM_SOURCE_UNAVAILABLE` si l'aléa manque.
 * @example
 * ```ts
 * const codes = generateMfaRecoveryCodes(sodium); // ['7K3M-QX9D-T2HB', …]
 * ```
 */
export function generateMfaRecoveryCodes(sodium: SodiumBackend): string[] {
  const codes = new Set<string>();
  // Une collision entre deux tirages de 60 bits est hautement improbable ;
  // la boucle la rejette quand même, pour garantir 10 codes distincts.
  while (codes.size < MFA_RECOVERY_CODE_COUNT) {
    codes.add(drawCode(sodium));
  }
  return [...codes].map(formatCode);
}

/**
 * Normalise une saisie de code (minuscules, séparateurs, caractères ambigus).
 *
 * Ne lève jamais : la saisie vient du client ; une saisie invalide donne
 * simplement `null` (et l'appelant la traite comme un code faux).
 *
 * @param input - Texte saisi par l'utilisateur.
 * @returns Le code normalisé (12 caractères de l'alphabet), ou `null`.
 * @example
 * ```ts
 * normalizeMfaRecoveryCode('7k3m qx9d t2hb'); // '7K3MQX9DT2HB'
 * ```
 */
export function normalizeMfaRecoveryCode(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > MAX_INPUT_LENGTH) {
    return null;
  }
  const normalized = input
    .toUpperCase()
    // Séparateurs tolérés : tiret, espaces (y compris insécables).
    .replace(/[\s-]/g, '')
    // Lectures de Crockford : O vaut 0, I et L valent 1.
    .replaceAll('O', '0')
    .replace(/[IL]/g, '1');
  if (normalized.length !== MFA_RECOVERY_CODE_LENGTH) {
    return null;
  }
  for (const character of normalized) {
    if (!CROCKFORD_ALPHABET.includes(character)) {
      return null;
    }
  }
  return normalized;
}

/**
 * Calcule l'empreinte d'un code de secours pour un compte.
 *
 * @param sodium - Implémentation libsodium.
 * @param key - Clé `mfaRecoveryCode` du serveur (32 octets).
 * @param userId - Identifiant du compte (UUID canonique en minuscules).
 * @param input - Code saisi ou généré (normalisé ici).
 * @returns L'empreinte (32 octets), ou `null` si la saisie n'est pas un code
 *   bien formé.
 * @throws {CryptoError} `INVALID_INPUT` si la clé ou l'identifiant (fournis
 *   par le serveur) sont invalides ; `OPERATION_FAILED` si libsodium échoue.
 * @example
 * ```ts
 * const hash = hashMfaRecoveryCode(sodium, keys.mfaRecoveryCode, userId, '7K3M-QX9D-T2HB');
 * ```
 */
export function hashMfaRecoveryCode(
  sodium: SodiumBackend,
  key: Uint8Array,
  userId: string,
  input: unknown,
): Uint8Array | null {
  // Clé et identifiant viennent du serveur : une erreur de forme est levée.
  assertLength(key, HASH_BYTES, 'Clé des codes de secours');
  assertCanonicalUuid(userId, 'Identifiant du compte');
  // La saisie vient du client : une forme invalide n'est pas une erreur.
  const code = normalizeMfaRecoveryCode(input);
  if (code === null) {
    return null;
  }
  // Champs préfixés de leur longueur : domaine, compte, code.
  const message = concatBytes(
    lengthPrefixed(utf8(MFA_RECOVERY_CODE_DOMAIN)),
    lengthPrefixed(utf8(userId)),
    lengthPrefixed(utf8(code)),
  );
  // crypto_generichash(32, message, clé) : BLAKE2b-256 à clé `mfaRecoveryCode`.
  return guardSodium(
    () => sodium.genericHash(HASH_BYTES, message, key),
    'Échec du calcul de l’empreinte d’un code de secours.',
  );
}
