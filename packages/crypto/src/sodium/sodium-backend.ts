/**
 * Interface commune aux deux implémentations de libsodium utilisées par Lueur.
 *
 * Rôle : décrire, en octets uniquement (`Uint8Array`), le sous-ensemble exact
 * des fonctions libsodium dont `@lueur/crypto` a besoin, et qui existe à la
 * fois dans :
 * - `libsodium-wrappers-sumo` (web, Node : WebAssembly) — `backend.ts` ;
 * - `react-native-libsodium` (iOS, Android : libsodium natif) — `backend.native.ts`.
 *
 * Pourquoi une interface limitée à l'intersection : une fonction absente du
 * mobile (`crypto_secretstream_*`, `memzero`, AEAD avec données associées
 * binaires…) ne doit pas pouvoir être utilisée par erreur sur le web, puis
 * échouer sur mobile. Le compilateur l'empêche (ADR 0007).
 *
 * Aucune fonction de ce fichier n'est une primitive maison : chaque méthode
 * appelle directement la fonction libsodium du même nom.
 * Documentation : https://doc.libsodium.org/
 *
 * Erreurs : sauf mention contraire (`verifyDetached`), une méthode peut lever
 * l'erreur brute de la bibliothèque. Les appelants du paquet la convertissent
 * en `CryptoError` (`guardSodium` ou bloc `try`/`catch`), pour ne jamais la
 * relayer telle quelle (règle 5).
 */

/** Paire de clés renvoyée par libsodium. */
export interface SodiumKeyPair {
  /** Clé publique, partageable. */
  readonly publicKey: Uint8Array;
  /** Clé privée : ne quitte jamais l'appareil en clair (règle 1). */
  readonly privateKey: Uint8Array;
}

/** Clés de session issues d'un échange `crypto_kx`. */
export interface SodiumSessionKeys {
  /** Clé de réception (32 octets) : égale à la clé d'émission du pair. */
  readonly sharedRx: Uint8Array;
  /** Clé d'émission (32 octets) : égale à la clé de réception du pair. */
  readonly sharedTx: Uint8Array;
}

/**
 * Fonctions libsodium disponibles sur toutes les plateformes de Lueur.
 *
 * Contrat commun à toutes les méthodes : entrées et sorties en `Uint8Array`,
 * aucune conversion implicite de chaîne, sauf les données associées de l'AEAD
 * (`additionalData`), que la version mobile n'accepte qu'en chaîne.
 */
export interface SodiumBackend {
  /** Nom de l'implémentation, pour les rapports de conformité (jamais secret). */
  readonly name: 'libsodium-wrappers-sumo' | 'react-native-libsodium';

  /**
   * `true` si `crypto_kx` est disponible (méthodes `kx*`). Faux sur mobile :
   * `react-native-libsodium` 1.7.0 ne l'expose pas en natif, le transfert entre
   * appareils est donc réservé au web jusqu'à une version qui l'expose
   * (ADR 0047, décision de Thibaut du 2026-12-17).
   */
  readonly keyExchangeAvailable: boolean;

  /**
   * Octets aléatoires issus du générateur sécurisé du système.
   * libsodium : `randombytes_buf`
   * (https://doc.libsodium.org/generating_random_data).
   *
   * @param length - Nombre d'octets voulus.
   * @returns Un nouveau tableau de `length` octets aléatoires.
   */
  randomBytes(length: number): Uint8Array;

  /**
   * Paire de clés X25519 aléatoire, pour le chiffrement (`crypto_box`).
   * libsodium : `crypto_box_keypair`
   * (https://doc.libsodium.org/public-key_cryptography/authenticated_encryption).
   *
   * @returns Clé publique (32 octets) et clé privée (32 octets).
   */
  boxKeyPair(): SodiumKeyPair;

  /**
   * Paire de clés X25519 déterministe, dérivée d'une graine de 32 octets.
   * Utilisée uniquement par les tests (vecteurs reproductibles).
   * libsodium : `crypto_box_seed_keypair`.
   *
   * @param seed - Graine de 32 octets.
   * @returns La paire dérivée, toujours la même pour une graine donnée.
   */
  boxSeedKeyPair(seed: Uint8Array): SodiumKeyPair;

  /**
   * Paire de clés éphémère pour l'échange de clés (X25519), ADR 0047 :
   * transfert des clés entre deux appareils.
   * libsodium : `crypto_kx_keypair`
   * (https://doc.libsodium.org/key_exchange).
   *
   * @returns Clé publique (32 octets) et clé privée (32 octets).
   */
  kxKeyPair(): SodiumKeyPair;

  /**
   * Paire de clés d'échange déterministe, dérivée d'une graine de 32 octets.
   * Utilisée uniquement par les tests (vecteurs reproductibles).
   * libsodium : `crypto_kx_seed_keypair`.
   *
   * @param seed - Graine de 32 octets.
   * @returns La paire dérivée.
   */
  kxSeedKeyPair(seed: Uint8Array): SodiumKeyPair;

  /**
   * Clés de session du côté « client » de l'échange.
   * libsodium : `crypto_kx_client_session_keys` (BLAKE2b-512 du secret X25519
   * partagé et des deux clés publiques) ; lève une exception si la clé
   * publique du pair est invalide.
   *
   * @param clientPublicKey - Clé publique du client (32 octets).
   * @param clientPrivateKey - Clé privée du client (32 octets).
   * @param serverPublicKey - Clé publique du serveur (32 octets).
   * @returns Les clés de réception et d'émission, à effacer après usage.
   */
  kxClientSessionKeys(
    clientPublicKey: Uint8Array,
    clientPrivateKey: Uint8Array,
    serverPublicKey: Uint8Array,
  ): SodiumSessionKeys;

  /**
   * Clés de session du côté « serveur » de l'échange (rôle protocolaire, pas
   * le serveur de Lueur).
   * libsodium : `crypto_kx_server_session_keys` ; lève une exception si la clé
   * publique du pair est invalide.
   *
   * @param serverPublicKey - Clé publique du serveur (32 octets).
   * @param serverPrivateKey - Clé privée du serveur (32 octets).
   * @param clientPublicKey - Clé publique du client (32 octets).
   * @returns Les clés de réception et d'émission, à effacer après usage.
   */
  kxServerSessionKeys(
    serverPublicKey: Uint8Array,
    serverPrivateKey: Uint8Array,
    clientPublicKey: Uint8Array,
  ): SodiumSessionKeys;

  /**
   * Paire de clés Ed25519 aléatoire, pour la signature.
   * libsodium : `crypto_sign_keypair`
   * (https://doc.libsodium.org/public-key_cryptography/public-key_signatures).
   *
   * @returns Clé publique (32 octets) et clé privée (64 octets : graine suivie
   *   de la clé publique).
   */
  signKeyPair(): SodiumKeyPair;

  /**
   * Paire de clés Ed25519 déterministe, dérivée d'une graine de 32 octets
   * (RFC 8032). Utilisée par les tests et les vecteurs officiels.
   * libsodium : `crypto_sign_seed_keypair`.
   *
   * @param seed - Graine de 32 octets.
   * @returns La paire dérivée, toujours la même pour une graine donnée.
   */
  signSeedKeyPair(seed: Uint8Array): SodiumKeyPair;

  /**
   * Signature Ed25519 détachée (64 octets) d'un message.
   * libsodium : `crypto_sign_detached`.
   *
   * @param message - Octets à signer.
   * @param privateKey - Clé privée Ed25519 (64 octets).
   * @returns La signature (64 octets), déterministe pour un même message.
   */
  signDetached(message: Uint8Array, privateKey: Uint8Array): Uint8Array;

  /**
   * Vérifie une signature Ed25519 détachée. Ne lève jamais : renvoie `false`
   * pour toute signature invalide ou mal formée.
   * libsodium : `crypto_sign_verify_detached`.
   *
   * @param signature - Signature à vérifier (64 octets attendus).
   * @param message - Octets signés.
   * @param publicKey - Clé publique Ed25519 du signataire (32 octets).
   * @returns `true` uniquement si la signature est valide.
   */
  verifyDetached(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean;

  /**
   * Chiffre un message pour le détenteur d'une clé publique X25519, sans
   * authentifier l'expéditeur (« sealed box » : clé éphémère + XSalsa20-Poly1305).
   * libsodium : `crypto_box_seal`
   * (https://doc.libsodium.org/public-key_cryptography/sealed_boxes).
   *
   * @param message - Octets à chiffrer.
   * @param publicKey - Clé publique X25519 du destinataire (32 octets).
   * @returns Clé publique éphémère, chiffré et étiquette (message + 48 octets).
   */
  boxSeal(message: Uint8Array, publicKey: Uint8Array): Uint8Array;

  /**
   * Ouvre une « sealed box ».
   * libsodium : `crypto_box_seal_open`.
   *
   * @param ciphertext - Sealed box reçue.
   * @param publicKey - Ma clé publique X25519 (32 octets).
   * @param privateKey - Ma clé privée X25519 (32 octets).
   * @returns Le message d'origine.
   * @throws Toute erreur de l'implémentation si le chiffré est invalide ou ne
   *   correspond pas à la clé (l'appelant la convertit en `CryptoError`).
   */
  boxSealOpen(ciphertext: Uint8Array, publicKey: Uint8Array, privateKey: Uint8Array): Uint8Array;

  /**
   * Chiffrement authentifié XChaCha20-Poly1305 (variante IETF, nonce de 24 octets).
   * Le résultat est le chiffré suivi de l'étiquette d'authentification (16 octets).
   * libsodium : `crypto_aead_xchacha20poly1305_ietf_encrypt`
   * (https://doc.libsodium.org/secret-key_cryptography/aead/chacha20-poly1305/xchacha20-poly1305_construction).
   *
   * @param message - Octets à chiffrer.
   * @param additionalData - Données associées, authentifiées mais non
   *   chiffrées. Chaîne (encodée en UTF-8 par la bibliothèque) : seule forme
   *   acceptée par la version mobile.
   * @param nonce - Nonce de 24 octets, jamais réutilisé avec la même clé.
   * @param key - Clé de 32 octets.
   * @returns Chiffré suivi de l'étiquette (message + 16 octets).
   */
  aeadEncrypt(
    message: Uint8Array,
    additionalData: string,
    nonce: Uint8Array,
    key: Uint8Array,
  ): Uint8Array;

  /**
   * Déchiffre et vérifie un chiffré XChaCha20-Poly1305.
   * libsodium : `crypto_aead_xchacha20poly1305_ietf_decrypt`.
   *
   * @param ciphertext - Chiffré suivi de l'étiquette.
   * @param additionalData - Données associées attendues (identiques à celles
   *   du chiffrement).
   * @param nonce - Nonce de 24 octets utilisé au chiffrement.
   * @param key - Clé de 32 octets.
   * @returns Le message d'origine, uniquement si l'étiquette est valide.
   * @throws Toute erreur de l'implémentation si l'étiquette est invalide
   *   (chiffré, nonce, clé ou données associées modifiés).
   */
  aeadDecrypt(
    ciphertext: Uint8Array,
    additionalData: string,
    nonce: Uint8Array,
    key: Uint8Array,
  ): Uint8Array;

  /**
   * Empreinte BLAKE2b, éventuellement avec clé.
   * libsodium : `crypto_generichash`
   * (https://doc.libsodium.org/hashing/generic_hashing).
   *
   * @param length - Taille de l'empreinte, en octets (16 à 64).
   * @param message - Octets à hacher.
   * @param key - Clé facultative (mode à clé, 16 à 64 octets) : utilisée pour
   *   dériver la clé de la sauvegarde par passkey de la sortie PRF (ADR 0032).
   * @returns L'empreinte de `length` octets.
   */
  genericHash(length: number, message: Uint8Array, key?: Uint8Array): Uint8Array;

  /**
   * Dérivation de clé à partir d'un secret humain, avec Argon2id (version 1.3).
   * libsodium : `crypto_pwhash` avec `crypto_pwhash_ALG_ARGON2ID13`
   * (https://doc.libsodium.org/password_hashing/default_phf).
   *
   * @param keyLength - Taille de la clé dérivée, en octets.
   * @param password - Secret, encodé en UTF-8.
   * @param salt - Sel de 16 octets.
   * @param opsLimit - Nombre de passes.
   * @param memLimit - Mémoire utilisée, en octets.
   * @returns La clé dérivée. L'appelant l'efface après usage.
   */
  pwhashArgon2id(
    keyLength: number,
    password: Uint8Array,
    salt: Uint8Array,
    opsLimit: number,
    memLimit: number,
  ): Uint8Array;

  /**
   * Efface un tampon contenant un secret.
   * Web : `sodium_memzero` (https://doc.libsodium.org/memory_management).
   * Mobile : remplissage par des zéros, au mieux (la version native n'expose
   * pas `memzero`, et un moteur JavaScript ne garantit jamais l'absence de
   * copies en mémoire).
   *
   * @param buffer - Tampon à effacer, modifié en place.
   */
  wipe(buffer: Uint8Array): void;
}
