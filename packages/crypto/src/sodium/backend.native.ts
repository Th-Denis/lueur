/**
 * Implémentation mobile (iOS, Android) de l'interface libsodium de Lueur.
 *
 * Rôle : adapter `react-native-libsodium` (libsodium natif appelé par JSI) à
 * l'interface `SodiumBackend`. Metro choisit ce fichier plutôt que
 * `backend.ts` sur iOS et Android grâce à l'extension `.native.ts`.
 *
 * Particularités de la version mobile, imposées par la bibliothèque (1.7.0) :
 * - les données associées de l'AEAD doivent être une chaîne ;
 * - `memzero` n'existe pas : effacement au mieux par remplissage de zéros ;
 * - `crypto_secretstream_*` n'existe pas (d'où l'AEAD en un bloc, ADR 0007) ;
 * - `crypto_kx_*` n'existe pas : transfert entre appareils réservé au web
 *   (ADR 0047).
 *
 * La bibliothèque reprend les noms et l'ordre des paramètres de
 * libsodium-wrappers : chaque méthode ci-dessous est l'équivalent exact de
 * celle de `backend.ts`, ce que vérifie la suite de conformité.
 *
 * Ce fichier n'est pas exécuté par les tests Node (couverture exclue dans
 * vitest.config.ts) : il est vérifié par la suite de conformité lancée dans
 * l'application Expo (voir src/conformance).
 *
 * Documentation : https://github.com/serenity-kit/react-native-libsodium
 * et, pour chaque fonction, https://doc.libsodium.org/
 */
import * as sodium from 'react-native-libsodium';

import type { SodiumBackend } from './sodium-backend';

/**
 * Remplace les méthodes `crypto_kx` absentes de la version native.
 *
 * @returns Ne retourne jamais.
 * @throws {Error} toujours : `crypto_kx` indisponible sur mobile (ADR 0047).
 */
function keyExchangeUnavailable(): never {
  throw new Error('crypto_kx indisponible dans react-native-libsodium.');
}

/**
 * Construit l'adaptateur natif.
 *
 * @returns L'implémentation mobile de `SodiumBackend`.
 */
function createNativeBackend(): SodiumBackend {
  return {
    name: 'react-native-libsodium',

    // randombytes_buf : https://doc.libsodium.org/generating_random_data
    randomBytes: (length) => sodium.randombytes_buf(length),

    // crypto_box_keypair : https://doc.libsodium.org/public-key_cryptography/authenticated_encryption
    // Seules les deux clés sont gardées : objet identique à la version web.
    boxKeyPair: () => {
      const { publicKey, privateKey } = sodium.crypto_box_keypair();
      return { publicKey, privateKey };
    },

    // crypto_box_seed_keypair : même page ; paire déterministe (tests uniquement).
    boxSeedKeyPair: (seed) => {
      const { publicKey, privateKey } = sodium.crypto_box_seed_keypair(seed);
      return { publicKey, privateKey };
    },

    // crypto_kx_* : absent de react-native-libsodium 1.7.0 en natif (ni dans
    // lib.native.ts ni dans le code C++). Le transfert entre appareils est
    // réservé au web (ADR 0047) : ces méthodes lèvent une erreur explicite,
    // convertie en CryptoError par device-transfer.ts, qui teste d'abord
    // keyExchangeAvailable.
    keyExchangeAvailable: false,
    kxKeyPair: keyExchangeUnavailable,
    kxSeedKeyPair: keyExchangeUnavailable,
    kxClientSessionKeys: keyExchangeUnavailable,
    kxServerSessionKeys: keyExchangeUnavailable,

    // crypto_sign_keypair : https://doc.libsodium.org/public-key_cryptography/public-key_signatures
    signKeyPair: () => {
      const { publicKey, privateKey } = sodium.crypto_sign_keypair();
      return { publicKey, privateKey };
    },

    // crypto_sign_seed_keypair : même page ; paire déterministe (RFC 8032, tests).
    signSeedKeyPair: (seed) => {
      const { publicKey, privateKey } = sodium.crypto_sign_seed_keypair(seed);
      return { publicKey, privateKey };
    },

    // crypto_sign_detached : signature Ed25519 de 64 octets, séparée du message.
    signDetached: (message, privateKey) => sodium.crypto_sign_detached(message, privateKey),

    // crypto_sign_verify_detached : vérification de la signature détachée.
    verifyDetached: (signature, message, publicKey) => {
      // Même contrat que la version web : jamais d'exception, `false` si invalide.
      try {
        return sodium.crypto_sign_verify_detached(signature, message, publicKey);
      } catch {
        return false;
      }
    },

    // crypto_box_seal : https://doc.libsodium.org/public-key_cryptography/sealed_boxes
    boxSeal: (message, publicKey) => sodium.crypto_box_seal(message, publicKey),

    // crypto_box_seal_open : même page ; lève une exception si l'étiquette est fausse.
    boxSealOpen: (ciphertext, publicKey, privateKey) =>
      sodium.crypto_box_seal_open(ciphertext, publicKey, privateKey),

    // AEAD XChaCha20-Poly1305-IETF :
    // https://doc.libsodium.org/secret-key_cryptography/aead/chacha20-poly1305/xchacha20-poly1305_construction
    // Données associées en chaîne (seule forme acceptée ici) ; `secret_nonce`
    // (null) n'est pas utilisé par cette construction.
    aeadEncrypt: (message, additionalData, nonce, key) =>
      sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(message, additionalData, null, nonce, key),

    // Déchiffrement : `secret_nonce` (null) en premier, comme dans l'API C ;
    // lève une exception si l'étiquette ne correspond pas.
    aeadDecrypt: (ciphertext, additionalData, nonce, key) =>
      sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
        null,
        ciphertext,
        additionalData,
        nonce,
        key,
      ),

    // crypto_generichash (BLAKE2b) : https://doc.libsodium.org/hashing/generic_hashing
    // `key ?? null` : `null` signifie « sans clé » (empreinte simple, non MAC).
    genericHash: (length, message, key) => sodium.crypto_generichash(length, message, key ?? null),

    // crypto_pwhash (Argon2id) : https://doc.libsodium.org/password_hashing/default_phf
    // Algorithme imposé explicitement (ARGON2ID13), comme sur le web.
    pwhashArgon2id: (keyLength, password, salt, opsLimit, memLimit) =>
      sodium.crypto_pwhash(
        keyLength,
        password,
        salt,
        opsLimit,
        memLimit,
        sodium.crypto_pwhash_ALG_ARGON2ID13,
      ),

    // Pas de sodium_memzero dans la version native : effacement au mieux, par
    // remplissage de zéros (https://doc.libsodium.org/memory_management).
    wipe: (buffer) => {
      buffer.fill(0);
    },
  };
}

/** Instance unique : la bibliothèque native n'a rien à initialiser. */
let backendPromise: Promise<SodiumBackend> | undefined;

/**
 * Renvoie l'implémentation mobile, après la promesse `ready` de la
 * bibliothèque (sans effet en natif, gardée pour un contrat identique au web).
 *
 * @returns L'implémentation mobile de `SodiumBackend`.
 */
export function loadSodiumBackend(): Promise<SodiumBackend> {
  backendPromise ??= sodium.ready.then(createNativeBackend);
  return backendPromise;
}
