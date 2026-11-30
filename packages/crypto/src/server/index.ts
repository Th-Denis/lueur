/**
 * Point d'entrée `@lueur/crypto/server` : cryptographie réservée au serveur
 * applicatif (actions serveur Next.js), jamais importée par le navigateur ni
 * par l'app mobile.
 *
 * Rôle : à partir du secret du serveur, fournir des fonctions prêtes à
 * l'emploi, sans jamais exposer les clés dérivées à l'appelant :
 * pseudonymisation des sujets et des IP, cookie d'appareil connu, préparation
 * de la requête Have I Been Pwned, codes de secours de la MFA et empreintes
 * anti-rejeu des codes TOTP (étape 3b-2, ADR 0010), tirage et vérification
 * des défis de vérification d'appareil (étape 3c-1, ADR 0011), comparaison
 * à temps constant du secret des routes internes (étape 7b-1, ADR 0020).
 *
 * Chaque usage a sa propre clé dérivée (voir server-keys.ts) : les codes de
 * secours utilisent `mfaRecoveryCode`, l'anti-rejeu TOTP `totpReplay`. Les
 * défis d'appareil n'utilisent AUCUNE clé du serveur : le défi est un simple
 * aléa, et la preuve est la signature Ed25519 vérifiée par la clé publique
 * du compte. Pourquoi ici malgré tout : seul le serveur tire le défi et décide
 * qu'un appareil est vérifié ; ces deux fonctions n'ont rien à faire dans un
 * bundle client.
 *
 * Pourquoi un point d'entrée séparé : ces fonctions utilisent `node:crypto`
 * (SHA-1 pour HIBP, comparaison à temps constant), absent du navigateur, et
 * manipulent des secrets du serveur qui ne doivent jamais se retrouver dans un
 * bundle client.
 */
import {
  generateDeviceChallenge,
  verifyDeviceChallenge,
  type DeviceChallenge,
} from '../device-challenge';
import { loadSodiumBackend } from '../sodium/backend';
import type { SodiumBackend } from '../sodium/sodium-backend';
import {
  issueDeviceCookie,
  verifyDeviceCookie,
  type DeviceCookieVerification,
} from './device-cookie';
import { isSuffixInHibpRange, prepareHibpRangeQuery, type HibpRangeQuery } from './hibp';
import { matchesBearerSecret } from './bearer-secret';
import { generateMfaRecoveryCodes, hashMfaRecoveryCode } from './mfa-recovery-codes';
import { hashTotpCode } from './totp-replay';
import { hashAttemptSubject, hashAuditIp, type AttemptSubjectKind } from './pseudonymization';
import { deriveServerKeys, parseServerSecret } from './server-keys';

export { HIBP_PREFIX_LENGTH } from './hibp';
export {
  MFA_RECOVERY_CODE_COUNT,
  MFA_RECOVERY_CODE_LENGTH,
  normalizeMfaRecoveryCode,
} from './mfa-recovery-codes';
export { SERVER_SECRET_BYTES } from './server-keys';
// Jeton VAPID du web push (7b-2, ADR 0021) : exception à la règle 2 validée
// par Thibaut (ES256 par node:crypto, libsodium n'ayant pas P-256).
export { createVapidSigner, generateVapidKeys, type VapidKeys, type VapidSigner } from './vapid';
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
  /** Génère les 10 codes de secours d'une activation de la MFA (affichage). */
  readonly generateMfaRecoveryCodes: () => string[];
  /**
   * Empreinte (32 octets) d'un code de secours pour un compte, ou `null` si
   * la saisie n'est pas un code bien formé.
   */
  readonly hashMfaRecoveryCode: (userId: string, input: unknown) => Uint8Array | null;
  /**
   * Empreinte (32 octets) d'un code TOTP présenté pour un compte (anti-rejeu),
   * ou `null` si ce n'est pas un code à 6 chiffres.
   */
  readonly hashTotpCode: (userId: string, code: unknown) => Uint8Array | null;
  /**
   * Tire un défi de vérification d'appareil (32 octets, `randombytes_buf`,
   * étape 3c-1). Voir `generateDeviceChallenge` (device-challenge.ts).
   */
  readonly generateDeviceChallenge: () => Uint8Array;
  /**
   * Vérifie la signature d'un défi par la clé publique active du compte ;
   * `false` pour toute signature mal formée ou invalide. Compte et session du
   * défi : ceux du JWT vérifié, jamais du client. Voir
   * `verifyDeviceChallenge` (device-challenge.ts).
   */
  readonly verifyDeviceChallenge: (
    challenge: DeviceChallenge,
    signature: unknown,
    signingPublicKey: Uint8Array,
  ) => boolean;
  /**
   * Compare à temps constant le secret présenté à une route interne
   * (planificateur des notifications, étape 7b-1). Voir `bearer-secret.ts`.
   */
  readonly matchesBearerSecret: (presented: unknown, expected: string) => boolean;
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
    generateMfaRecoveryCodes: () => generateMfaRecoveryCodes(sodium),
    hashMfaRecoveryCode: (userId, input) =>
      hashMfaRecoveryCode(sodium, keys.mfaRecoveryCode, userId, input),
    hashTotpCode: (userId, code) => hashTotpCode(sodium, keys.totpReplay, userId, code),
    // Défis d'appareil (3c-1) : liés à libsodium seulement, sans clé du
    // serveur (le défi n'est pas un secret ; la preuve est la signature).
    generateDeviceChallenge: () => generateDeviceChallenge(sodium),
    verifyDeviceChallenge: (challenge, signature, signingPublicKey) =>
      verifyDeviceChallenge(sodium, challenge, signature, signingPublicKey),
    // Secret d'appel interne (7b-1) : sans clé du serveur, simple comparaison.
    matchesBearerSecret: (presented, expected) => matchesBearerSecret(sodium, presented, expected),
  } satisfies ServerCrypto);
}

/**
 * Charge libsodium puis construit les fonctions du serveur.
 *
 * @param secretBase64 - Secret du serveur, base64 strict de 32 octets.
 * @returns Les fonctions du serveur.
 * @throws {CryptoError} `INVALID_INPUT` si le secret est invalide ;
 *   `OPERATION_FAILED` si libsodium échoue pendant la dérivation. La promesse
 *   est aussi rejetée, avec l'erreur d'origine, si libsodium ne peut pas être
 *   chargé.
 * @example
 * ```ts
 * const serverCrypto = await loadServerCrypto(secretFromEnvironment);
 * ```
 */
export async function loadServerCrypto(secretBase64: string): Promise<ServerCrypto> {
  return createServerCrypto(await loadSodiumBackend(), secretBase64);
}
