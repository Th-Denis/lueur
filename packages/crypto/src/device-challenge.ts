/**
 * Défi signé de vérification d'un appareil (étape 3c-1, ADR 0008 et 0011).
 *
 * Rôle : prouver au serveur qu'un appareil détient la clé privée de signature
 * active du compte. Le serveur tire un défi aléatoire de 32 octets, lié au
 * compte et à la session, valable 5 minutes et à usage unique ; l'appareil le
 * signe avec sa clé Ed25519 ; le serveur vérifie la signature avec la clé
 * publique active, puis marque l'appareil comme vérifié
 * (`public.mark_device_verified`).
 *
 * Message signé (champs préfixés de leur longueur, aucune ambiguïté) :
 * étiquette de domaine `lueur/device-challenge/v1`, identifiant du compte,
 * identifiant de la session, défi.
 * - Pourquoi l'étiquette : une signature de défi ne peut jamais servir de
 *   signature d'item (et inversement), même si les octets se ressemblaient.
 * - Pourquoi le compte et la session : une signature capturée ne vaut que
 *   pour cette session-là ; elle ne vérifie pas une autre session, même du
 *   même compte (une session volée ne profite pas d'une signature observée).
 *
 * Documentation : https://doc.libsodium.org/public-key_cryptography/public-key_signatures
 */
import { assertCanonicalUuid, assertLength, concatBytes, lengthPrefixed, utf8 } from './bytes';
import {
  DOMAIN,
  SIGN_PRIVATE_KEY_BYTES,
  SIGN_PUBLIC_KEY_BYTES,
  SIGNATURE_BYTES,
} from './constants';
import { guardRandom, guardSodium } from './errors';
import type { SodiumBackend } from './sodium/sodium-backend';

/** Taille d'un défi, en octets (256 bits). */
export const DEVICE_CHALLENGE_BYTES = 32;

/** Défi à signer : compte, session et valeur tirée par le serveur. */
export interface DeviceChallenge {
  /** Identifiant du compte (UUID canonique en minuscules). */
  readonly userId: string;
  /** Identifiant de la session GoTrue (UUID canonique en minuscules). */
  readonly sessionId: string;
  /** Valeur aléatoire, 32 octets. */
  readonly challenge: Uint8Array;
}

/**
 * Construit le message canonique signé pour un défi.
 *
 * Exportée pour les tests (vecteurs du message canonique) ; les applications
 * passent par `signDeviceChallenge` et `verifyDeviceChallenge`.
 *
 * @param challenge - Défi.
 * @returns Les octets exacts signés.
 * @throws {CryptoError} `INVALID_INPUT` si un champ est mal formé.
 * @example
 * ```ts
 * const message = encodeDeviceChallenge({ userId, sessionId, challenge });
 * ```
 */
export function encodeDeviceChallenge(challenge: DeviceChallenge): Uint8Array {
  // Identifiants au format canonique : une seule écriture possible par valeur.
  // Sinon, « ABC… » et « abc… » donneraient deux messages pour le même compte,
  // et le serveur, qui reconstruit le message depuis le JWT, refuserait la
  // signature d'un client honnête (ou l'inverse).
  assertCanonicalUuid(challenge.userId, 'Identifiant du compte');
  assertCanonicalUuid(challenge.sessionId, 'Identifiant de la session');
  // Taille exacte : un défi tronqué ou rallongé ne correspond à aucun défi
  // émis par le serveur.
  assertLength(challenge.challenge, DEVICE_CHALLENGE_BYTES, 'Défi');
  // Chaque champ préfixé de sa longueur : aucune concaténation ambiguë
  // (« ab » + « c » ≠ « a » + « bc »), donc aucune signature transposable
  // d'un couple (compte, session) à un autre.
  return concatBytes(
    lengthPrefixed(utf8(DOMAIN.deviceChallenge)),
    lengthPrefixed(utf8(challenge.userId)),
    lengthPrefixed(utf8(challenge.sessionId)),
    lengthPrefixed(challenge.challenge),
  );
}

/**
 * Tire un défi aléatoire (côté serveur).
 *
 * @param sodium - Implémentation libsodium.
 * @returns 32 octets du générateur sécurisé du système (`randombytes_buf`).
 * @throws {CryptoError} `RANDOM_SOURCE_UNAVAILABLE` si l'aléa manque.
 * @example
 * ```ts
 * const challenge = generateDeviceChallenge(sodium); // 32 octets
 * ```
 */
export function generateDeviceChallenge(sodium: SodiumBackend): Uint8Array {
  // randombytes_buf (https://doc.libsodium.org/generating_random_data) :
  // générateur sécurisé du système. 256 bits : un défi ne se devine pas et ne
  // se répète pas (la base impose en plus l'unicité de la valeur).
  // guardRandom : une source d'aléa indisponible devient une erreur typée,
  // jamais un défi prévisible.
  return guardRandom(() => sodium.randomBytes(DEVICE_CHALLENGE_BYTES));
}

/**
 * Signe un défi avec la clé privée Ed25519 du compte (sur l'appareil).
 *
 * @param sodium - Implémentation libsodium.
 * @param challenge - Défi reçu du serveur.
 * @param signingPrivateKey - Clé privée Ed25519 (64 octets), jamais transmise.
 * @returns La signature détachée (64 octets), à renvoyer au serveur.
 * @throws {CryptoError} `INVALID_INPUT` si un champ ou la clé est mal formé ;
 *   `OPERATION_FAILED` si libsodium échoue.
 * @example
 * ```ts
 * const signature = signDeviceChallenge(sodium, { userId, sessionId, challenge }, keys.signing.privateKey);
 * ```
 */
export function signDeviceChallenge(
  sodium: SodiumBackend,
  challenge: DeviceChallenge,
  signingPrivateKey: Uint8Array,
): Uint8Array {
  // Clé privée Ed25519 de libsodium : 64 octets (graine puis clé publique).
  assertLength(signingPrivateKey, SIGN_PRIVATE_KEY_BYTES, 'Clé privée de signature');
  // Message reconstruit à l'identique de celui que vérifiera le serveur.
  const message = encodeDeviceChallenge(challenge);
  // crypto_sign_detached : signature Ed25519 déterministe du message canonique.
  // guardSodium : une erreur de la bibliothèque devient une CryptoError sans
  // détail (jamais de clé dans un message d'erreur, règle 5).
  return guardSodium(
    () => sodium.signDetached(message, signingPrivateKey),
    'Échec de la signature du défi.',
  );
}

/**
 * Vérifie la signature d'un défi (côté serveur).
 *
 * Ne lève jamais pour une signature reçue du client : sa forme peut être
 * quelconque, et le seul résultat utile est « valide » ou non.
 *
 * @param sodium - Implémentation libsodium.
 * @param challenge - Défi tel qu'émis par le serveur (compte et session tirés
 *   du JWT vérifié, jamais du client).
 * @param signature - Signature reçue du client.
 * @param signingPublicKey - Clé publique Ed25519 active du compte.
 * @returns `true` uniquement si la signature est valide pour ce défi.
 * @throws {CryptoError} `INVALID_INPUT` si le défi ou la clé publique (fournis
 *   par le serveur) sont mal formés.
 * @example
 * ```ts
 * if (!verifyDeviceChallenge(sodium, challenge, signature, activeKey)) { refuser(); }
 * ```
 */
export function verifyDeviceChallenge(
  sodium: SodiumBackend,
  challenge: DeviceChallenge,
  signature: unknown,
  signingPublicKey: Uint8Array,
): boolean {
  // Clé publique et défi viennent du serveur (base, JWT) : une forme
  // inattendue est une erreur de programmation, d'où l'exception.
  assertLength(signingPublicKey, SIGN_PUBLIC_KEY_BYTES, 'Clé publique de signature');
  const message = encodeDeviceChallenge(challenge);
  // La signature vient du client : toute forme inattendue vaut simplement
  // « invalide », sans exception exploitable comme oracle.
  if (!(signature instanceof Uint8Array) || signature.length !== SIGNATURE_BYTES) {
    return false;
  }
  try {
    // crypto_sign_verify_detached : vérification Ed25519 stricte ; renvoie
    // false (ne lève pas) pour une signature invalide.
    return sodium.verifyDetached(signature, message, signingPublicKey);
  } catch {
    // Échec inattendu de la bibliothèque : refus (échec fermé), sans détail.
    return false;
  }
}
