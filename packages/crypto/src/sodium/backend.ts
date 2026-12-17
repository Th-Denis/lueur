/**
 * Implémentation web (navigateur, Node) de l'interface libsodium de Lueur.
 *
 * Rôle : adapter `libsodium-wrappers-sumo` (libsodium 1.0.x compilé en
 * WebAssembly) à l'interface `SodiumBackend`. Sur iOS et Android, Metro
 * choisit automatiquement `backend.native.ts` à la place de ce fichier
 * (extension de plateforme `.native.ts`).
 *
 * Pourquoi la version « sumo » : seule à exposer `crypto_pwhash` (Argon2id),
 * nécessaire à la sauvegarde des clés privées (ADR 0007).
 *
 * Documentation : https://github.com/jedisct1/libsodium.js
 */
import * as sodiumNamespace from 'libsodium-wrappers-sumo';

import type { SodiumBackend } from './sodium-backend';

/** Type de l'objet libsodium, tel que décrit par ses définitions TypeScript. */
type Sodium = typeof sodiumNamespace;

/**
 * Objet libsodium réel.
 * Pourquoi `default` : la version ESM publiée place toutes les fonctions
 * cryptographiques sur son export par défaut (les exports nommés ne
 * contiennent que des utilitaires), alors que ses définitions TypeScript ne
 * déclarent que des exports nommés. Les bundlers (webpack, Vite) exposent
 * aussi `default` pour la version CommonJS.
 */
const sodium = (sodiumNamespace as unknown as { default: Sodium }).default;

/** Promesse d'initialisation partagée : le WebAssembly n'est chargé qu'une fois. */
let backendPromise: Promise<SodiumBackend> | undefined;

/**
 * Construit l'adaptateur une fois libsodium initialisé.
 *
 * @returns L'implémentation web de `SodiumBackend`.
 */
function createWebBackend(): SodiumBackend {
  return {
    name: 'libsodium-wrappers-sumo',

    // crypto_kx présent dans libsodium-wrappers-sumo (ADR 0047).
    keyExchangeAvailable: true,

    // randombytes_buf : https://doc.libsodium.org/generating_random_data
    randomBytes: (length) => sodium.randombytes_buf(length),

    // crypto_box_keypair : https://doc.libsodium.org/public-key_cryptography/authenticated_encryption
    boxKeyPair: () => {
      // libsodium.js renvoie aussi `keyType` : on ne garde que les deux clés,
      // pour un objet identique à celui de la version mobile.
      const { publicKey, privateKey } = sodium.crypto_box_keypair();
      return { publicKey, privateKey };
    },

    // crypto_box_seed_keypair : même page ; paire déterministe (tests uniquement).
    boxSeedKeyPair: (seed) => {
      const { publicKey, privateKey } = sodium.crypto_box_seed_keypair(seed);
      return { publicKey, privateKey };
    },

    // crypto_kx_keypair : https://doc.libsodium.org/key_exchange (ADR 0047).
    kxKeyPair: () => {
      const { publicKey, privateKey } = sodium.crypto_kx_keypair();
      return { publicKey, privateKey };
    },

    // crypto_kx_seed_keypair : même page ; paire déterministe (tests).
    kxSeedKeyPair: (seed) => {
      const { publicKey, privateKey } = sodium.crypto_kx_seed_keypair(seed);
      return { publicKey, privateKey };
    },

    // crypto_kx_client_session_keys : même page ; lève si la clé du pair est invalide.
    kxClientSessionKeys: (clientPublicKey, clientPrivateKey, serverPublicKey) => {
      const { sharedRx, sharedTx } = sodium.crypto_kx_client_session_keys(
        clientPublicKey,
        clientPrivateKey,
        serverPublicKey,
      );
      return { sharedRx, sharedTx };
    },

    // crypto_kx_server_session_keys : même page ; lève si la clé du pair est invalide.
    kxServerSessionKeys: (serverPublicKey, serverPrivateKey, clientPublicKey) => {
      const { sharedRx, sharedTx } = sodium.crypto_kx_server_session_keys(
        serverPublicKey,
        serverPrivateKey,
        clientPublicKey,
      );
      return { sharedRx, sharedTx };
    },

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
      // libsodium.js lève une exception si la signature ou la clé n'a pas la
      // bonne taille : l'interface promet un simple `false` dans ce cas.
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
    // Le paramètre `secret_nonce` (null) n'est pas utilisé par cette construction.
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
    // Algorithme imposé explicitement (ARGON2ID13) plutôt que l'algorithme
    // « par défaut » de libsodium, qui pourrait changer d'une version à l'autre.
    pwhashArgon2id: (keyLength, password, salt, opsLimit, memLimit) =>
      sodium.crypto_pwhash(
        keyLength,
        password,
        salt,
        opsLimit,
        memLimit,
        sodium.crypto_pwhash_ALG_ARGON2ID13,
      ),

    // sodium_memzero : https://doc.libsodium.org/memory_management
    wipe: (buffer) => {
      sodium.memzero(buffer);
    },
  };
}

/**
 * Charge libsodium (WebAssembly) et renvoie l'implémentation web.
 *
 * Appels multiples sans coût : l'initialisation n'a lieu qu'une fois.
 *
 * @returns L'implémentation web de `SodiumBackend`.
 */
export function loadSodiumBackend(): Promise<SodiumBackend> {
  // `sodium.ready` : promesse de chargement du WebAssembly, à attendre avant
  // tout appel (https://github.com/jedisct1/libsodium.js#usage).
  backendPromise ??= sodium.ready.then(createWebBackend);
  return backendPromise;
}
