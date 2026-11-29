/**
 * Point d'entrée `@lueur/crypto/server` : cryptographie réservée au serveur
 * applicatif (actions serveur Next.js), jamais importée par le navigateur ni
 * par l'app mobile.
 *
 * Rôle : à partir du secret du serveur, fournir des fonctions prêtes à
 * l'emploi, sans jamais exposer les clés dérivées à l'appelant :
 * pseudonymisation des sujets et des IP, cookie d'appareil connu, préparation
 * de la requête Have I Been Pwned.
 *
 * Pourquoi un point d'entrée séparé : ces fonctions utilisent `node:crypto`
 * (SHA-1 pour HIBP, comparaison à temps constant), absent du navigateur, et
 * manipulent des secrets du serveur qui ne doivent jamais se retrouver dans un
 * bundle client.
 */
import { loadSodiumBackend } from '../sodium/backend';
import type { SodiumBackend } from '../sodium/sodium-backend';
import {
  issueDeviceCookie,
  verifyDeviceCookie,
  type DeviceCookieVerification,
} from './device-cookie';
import { isSuffixInHibpRange, prepareHibpRangeQuery, type HibpRangeQuery } from './hibp';
import { hashAttemptSubject, hashAuditIp, type AttemptSubjectKind } from './pseudonymization';
import { deriveServerKeys, parseServerSecret } from './server-keys';

export { HIBP_PREFIX_LENGTH } from './hibp';
export { SERVER_SECRET_BYTES } from './server-keys';
export type { AttemptSubjectKind, DeviceCookieVerification, HibpRangeQuery };

/** Fonctions cryptographiques du serveur, liées à ses clés. */
export interface ServerCrypto {
  /** Empreinte (32 octets) d'un sujet de compteur de tentatives. */
  readonly hashAttemptSubject: (kind: AttemptSubjectKind, value: string) => Uint8Array;
  /** Empreinte (32 octets) d'une adresse IP pour le journal de sécurité. */
  readonly hashAuditIp: (ip: string) => Uint8Array;
  /** Émet un cookie d'appareil connu pour un compte. */
  readonly issueDeviceCookie: (emailSubjectHash: Uint8Array, nowSeconds: number) => string;
  /** Vérifie un cookie d'appareil connu pour un compte. */
  readonly verifyDeviceCookie: (
    token: string,
    emailSubjectHash: Uint8Array,
    nowSeconds: number,
    maxAgeSeconds: number,
  ) => DeviceCookieVerification;
  /** Prépare la requête k-anonyme Have I Been Pwned. */
  readonly prepareHibpRangeQuery: (password: string) => HibpRangeQuery;
  /** Cherche le suffixe dans la réponse Have I Been Pwned. */
  readonly isSuffixInHibpRange: (responseBody: string, suffix: string) => boolean;
}

/**
 * Construit les fonctions du serveur à partir d'une implémentation libsodium
 * et du secret du serveur (utile aux tests, qui fournissent leur secret).
 *
 * @param sodium - Implémentation libsodium.
 * @param secretBase64 - Secret du serveur, base64 strict de 32 octets.
 * @returns Les fonctions, gelées ; les clés restent internes.
 * @throws {CryptoError} `INVALID_INPUT` si le secret est invalide ;
 *   `OPERATION_FAILED` si libsodium échoue pendant la dérivation.
 * @example
 * ```ts
 * const serverCrypto = createServerCrypto(sodium, process.env['LUEUR_SERVER_SECRET'] ?? '');
 * ```
 */
export function createServerCrypto(sodium: SodiumBackend, secretBase64: string): ServerCrypto {
  // Décodage strict, puis une clé par usage (voir server-keys.ts).
  const secret = parseServerSecret(secretBase64);
  const keys = deriveServerKeys(sodium, secret);
  // Le secret brut n'est plus utile une fois les clés dérivées : effacé
  // (`sodium_memzero` de libsodium-wrappers, backend utilisé par Node,
  // https://doc.libsodium.org/memory_management).
  sodium.wipe(secret);
  // Fonctions gelées, qui capturent les clés : l'appelant n'y accède jamais.
  return Object.freeze({
    hashAttemptSubject: (kind, value) =>
      hashAttemptSubject(sodium, keys.attemptSubject, kind, value),
    hashAuditIp: (ip) => hashAuditIp(sodium, keys.auditIp, ip),
    issueDeviceCookie: (emailSubjectHash, nowSeconds) =>
      issueDeviceCookie(sodium, keys.deviceCookie, emailSubjectHash, nowSeconds),
    verifyDeviceCookie: (token, emailSubjectHash, nowSeconds, maxAgeSeconds) =>
      verifyDeviceCookie(
        sodium,
        keys.deviceCookie,
        token,
        emailSubjectHash,
        nowSeconds,
        maxAgeSeconds,
      ),
    prepareHibpRangeQuery,
    isSuffixInHibpRange,
  } satisfies ServerCrypto);
}

/**
 * Charge libsodium puis construit les fonctions du serveur.
 *
 * @param secretBase64 - Secret du serveur, base64 strict de 32 octets.
 * @returns Les fonctions du serveur.
 * @throws {CryptoError} `INVALID_INPUT` si le secret est invalide.
 * @example
 * ```ts
 * const serverCrypto = await loadServerCrypto(secretFromEnvironment);
 * ```
 */
export async function loadServerCrypto(secretBase64: string): Promise<ServerCrypto> {
  return createServerCrypto(await loadSodiumBackend(), secretBase64);
}
