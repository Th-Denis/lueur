/**
 * Pseudonymisation des sujets comptés et des adresses IP journalisées.
 *
 * Rôle : transformer un email normalisé, une adresse IP, le jeton d'un cookie
 * d'appareil ou l'identifiant d'un compte (compteur `mfa_verify` par compte,
 * étape 3b-2) en une empreinte de 32 octets, avant tout envoi à la base
 * (`private.auth_attempts.subject_hash`, `audit.audit_log.ip_hash`). La base ne
 * voit jamais la valeur en clair (ADR 0008).
 *
 * Construction : BLAKE2b-256 à clé secrète du serveur (`crypto_generichash`),
 * sur un message à champs préfixés de leur longueur :
 * étiquette de domaine, nature du sujet, valeur.
 *
 * Pourquoi une clé secrète et pas un simple hachage : l'espace des adresses IP
 * (et celui des emails probables) est petit ; sans clé, une recherche
 * exhaustive retrouverait la valeur. Avec la clé, gardée hors de la base, une
 * fuite de la base ne révèle aucune IP ni aucun email.
 *
 * Pourquoi la nature du sujet dans le message : un même texte (par exemple un
 * jeton de cookie qui ressemblerait à un email) donne des empreintes
 * différentes selon sa nature : aucune collision entre compteurs.
 *
 * La normalisation (email en minuscules, IP canonique) est à la charge de
 * l'appelant (schémas Zod de `@lueur/core`) : ce module hache ce qu'on lui
 * donne, octet pour octet.
 *
 * Documentation BLAKE2b : https://doc.libsodium.org/hashing/generic_hashing
 */
import { assertLength, concatBytes, lengthPrefixed, utf8 } from '../bytes';
import { HASH_BYTES } from '../constants';
import { CryptoError, guardSodium } from '../errors';
import type { SodiumBackend } from '../sodium/sodium-backend';

/** Étiquette de domaine des sujets comptés. */
const ATTEMPT_SUBJECT_DOMAIN = 'lueur/attempt-subject/v1';

/** Étiquette de domaine des adresses IP du journal. */
const AUDIT_IP_DOMAIN = 'lueur/audit-ip/v1';

/**
 * Longueur maximale d'une valeur à hacher, en caractères.
 * Pourquoi : un email fait au plus 254 caractères, une IPv6 au plus 45 ; une
 * borne large mais finie évite de hacher un texte arbitrairement long.
 */
const MAX_SUBJECT_LENGTH = 512;

/**
 * Nature d'un sujet compté :
 * - `email` : email normalisé (verrou par identifiant) ;
 * - `ip` : adresse IP canonique (verrou par IP) ;
 * - `device-cookie` : identifiant aléatoire d'un cookie d'appareil (compteur
 *   propre au cookie, pour qu'un cookie volé n'ouvre pas d'essais illimités) ;
 * - `account` : identifiant du compte (UUID), pour les opérations faites dans
 *   une session déjà ouverte, comme la vérification d'un code MFA (étape 3b-2).
 */
export type AttemptSubjectKind = 'email' | 'ip' | 'device-cookie' | 'account';

/**
 * Vérifie qu'une valeur à hacher est une chaîne non vide et bornée.
 *
 * @param value - Valeur à vérifier.
 * @throws {CryptoError} `INVALID_INPUT` sinon (sans jamais citer la valeur).
 */
function assertSubjectValue(value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_SUBJECT_LENGTH) {
    throw new CryptoError('INVALID_INPUT', 'Sujet à pseudonymiser invalide.');
  }
}

/**
 * Calcule l'empreinte d'un sujet de compteur de tentatives.
 *
 * @param sodium - Implémentation libsodium.
 * @param key - Clé `attemptSubject` du serveur (32 octets).
 * @param kind - Nature du sujet.
 * @param value - Valeur normalisée (email, IP, identifiant de cookie ou de compte).
 * @returns L'empreinte, 32 octets (format de `private.auth_attempts.subject_hash`).
 * @throws {CryptoError} `INVALID_INPUT` si la clé ou la valeur est invalide ;
 *   `OPERATION_FAILED` si libsodium échoue.
 * @example
 * ```ts
 * const subjectHash = hashAttemptSubject(sodium, keys.attemptSubject, 'email', 'alice@example.org');
 * ```
 */
export function hashAttemptSubject(
  sodium: SodiumBackend,
  key: Uint8Array,
  kind: AttemptSubjectKind,
  value: string,
): Uint8Array {
  // Clé de 32 octets et valeur bornée, sinon CryptoError sans la valeur.
  assertLength(key, HASH_BYTES, 'Clé des sujets');
  assertSubjectValue(value);
  // Champs préfixés de leur longueur : aucune ambiguïté de découpage.
  const message = concatBytes(
    lengthPrefixed(utf8(ATTEMPT_SUBJECT_DOMAIN)),
    lengthPrefixed(utf8(kind)),
    lengthPrefixed(utf8(value)),
  );
  // crypto_generichash(32, message, clé) : BLAKE2b-256 à clé secrète.
  return guardSodium(
    () => sodium.genericHash(HASH_BYTES, message, key),
    'Échec de la pseudonymisation d’un sujet.',
  );
}

/**
 * Calcule l'empreinte d'une adresse IP pour le journal de sécurité.
 *
 * Pourquoi une clé et un domaine distincts de ceux des compteurs : une même IP
 * donne deux empreintes sans lien, l'une conservée un an (journal), l'autre
 * 24 h (compteurs).
 *
 * @param sodium - Implémentation libsodium.
 * @param key - Clé `auditIp` du serveur (32 octets).
 * @param ip - Adresse IP canonique.
 * @returns L'empreinte, 32 octets (format de `audit.audit_log.ip_hash`).
 * @throws {CryptoError} `INVALID_INPUT` si la clé ou l'IP est invalide ;
 *   `OPERATION_FAILED` si libsodium échoue.
 * @example
 * ```ts
 * const ipHash = hashAuditIp(sodium, keys.auditIp, '203.0.113.7');
 * ```
 */
export function hashAuditIp(sodium: SodiumBackend, key: Uint8Array, ip: string): Uint8Array {
  // Clé de 32 octets et IP bornée, sinon CryptoError sans la valeur.
  assertLength(key, HASH_BYTES, 'Clé du journal');
  assertSubjectValue(ip);
  // Étiquette de domaine propre au journal, puis l'IP, préfixées de leur longueur.
  const message = concatBytes(lengthPrefixed(utf8(AUDIT_IP_DOMAIN)), lengthPrefixed(utf8(ip)));
  // crypto_generichash(32, message, clé) : BLAKE2b-256 à clé `auditIp`.
  return guardSodium(
    () => sodium.genericHash(HASH_BYTES, message, key),
    'Échec de la pseudonymisation d’une adresse IP.',
  );
}
