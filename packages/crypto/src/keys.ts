/**
 * Paires de clés d'un utilisateur (specs, section 4, « Clés utilisateur »).
 *
 * Rôle : générer sur l'appareil, à l'inscription, une paire X25519 pour
 * recevoir des photos chiffrées et une paire Ed25519 pour signer celles que
 * l'on envoie. Seules les clés publiques sont publiées sur le serveur.
 *
 * Pourquoi deux paires distinctes plutôt qu'une clé Ed25519 convertie en
 * X25519 : séparer les usages est la recommandation de libsodium ; la
 * conversion reste possible mais lie la sécurité des deux usages.
 */
import { assertLength } from './bytes';
import { CryptoError, guardSodium } from './errors';
import {
  BOX_PRIVATE_KEY_BYTES,
  BOX_PUBLIC_KEY_BYTES,
  SIGN_PRIVATE_KEY_BYTES,
  SIGN_PUBLIC_KEY_BYTES,
} from './constants';
import type { SodiumBackend, SodiumKeyPair } from './sodium/sodium-backend';

/** Clés privées et publiques d'un utilisateur. Les clés privées ne quittent jamais l'appareil en clair. */
export interface UserKeyPairs {
  /** Paire X25519 : chiffrement des clés de photos (`crypto_box`). */
  readonly encryption: SodiumKeyPair;
  /** Paire Ed25519 : signature des photos envoyées. */
  readonly signing: SodiumKeyPair;
}

/** Clés publiques d'un utilisateur, telles que publiées sur le serveur (`user_keys`). */
export interface UserPublicKeys {
  /** Clé publique X25519 (32 octets). */
  readonly encryptionPublicKey: Uint8Array;
  /** Clé publique Ed25519 (32 octets). */
  readonly signingPublicKey: Uint8Array;
}

/**
 * Génère les deux paires de clés d'un nouvel utilisateur.
 *
 * @param sodium - Implémentation libsodium de la plateforme.
 * @returns Les paires X25519 et Ed25519, aléatoires.
 * @throws {CryptoError} `OPERATION_FAILED` en cas d'échec inattendu de libsodium.
 * @example
 * ```ts
 * const crypto = await loadLueurCrypto();
 * const keys = crypto.generateUserKeyPairs();
 * await api.publishPublicKeys(crypto.getPublicKeys(keys));
 * ```
 */
export function generateUserKeyPairs(sodium: SodiumBackend): UserKeyPairs {
  // crypto_box_keypair : clé privée X25519 aléatoire, clé publique dérivée.
  const encryption = guardSodium(() => sodium.boxKeyPair(), 'Échec de la génération des clés.');
  // crypto_sign_keypair : graine Ed25519 aléatoire ; la clé privée de 64
  // octets contient la graine suivie de la clé publique.
  const signing = guardSodium(() => sodium.signKeyPair(), 'Échec de la génération des clés.');
  return { encryption, signing };
}

/**
 * Extrait les clés publiques à publier, en vérifiant leurs tailles.
 *
 * @param keys - Paires de clés de l'utilisateur.
 * @returns Les clés publiques seules.
 * @throws {CryptoError} `INVALID_INPUT` si une clé n'a pas la taille attendue.
 */
export function getPublicKeys(keys: UserKeyPairs): UserPublicKeys {
  assertUserKeyPairs(keys);
  return {
    encryptionPublicKey: keys.encryption.publicKey,
    signingPublicKey: keys.signing.publicKey,
  };
}

/**
 * Vérifie les tailles de toutes les clés d'un utilisateur.
 *
 * @param keys - Paires de clés à vérifier.
 * @throws {CryptoError} `INVALID_INPUT` si une clé n'a pas la taille attendue.
 */
export function assertUserKeyPairs(keys: UserKeyPairs): void {
  assertLength(keys.encryption.publicKey, BOX_PUBLIC_KEY_BYTES, 'Clé publique de chiffrement');
  assertLength(keys.encryption.privateKey, BOX_PRIVATE_KEY_BYTES, 'Clé privée de chiffrement');
  assertLength(keys.signing.publicKey, SIGN_PUBLIC_KEY_BYTES, 'Clé publique de signature');
  assertLength(keys.signing.privateKey, SIGN_PRIVATE_KEY_BYTES, 'Clé privée de signature');
}

/**
 * Message de sonde chiffré puis ouvert par `assertKeyPairsConsistent`.
 * Contenu sans importance (constant, public) : seule compte la réussite de
 * l'ouverture.
 */
const CONSISTENCY_PROBE = new Uint8Array(32);

/**
 * Vérifie qu'une clé publique est bien celle de sa clé privée, pour les deux
 * paires : à appeler sur des clés REÇUES (sauvegarde par la phrase ou la
 * passkey, transfert entre appareils), dont les clés publiques voyagent à
 * côté des clés privées au lieu d'en être recalculées (relecture de sécurité
 * de l'ADR 0047, PR B, N5).
 *
 * Pourquoi : une enveloppe authentique mais incohérente (appareil source
 * bogué ou malveillant) donnerait une clé publique correcte, donc acceptée
 * par le contrôle « jeu actif », avec une clé privée qui ne déchiffre rien :
 * l'appareil serait vérifié mais incapable d'ouvrir les photos reçues.
 *
 * Méthode, sans primitive maison (règle 2) ni fonction absente de
 * react-native-libsodium (`crypto_scalarmult_base` n'y est pas) :
 * - signature : la clé privée Ed25519 de libsodium est « graine (32 octets)
 *   puis clé publique » ; on recalcule la paire depuis la graine
 *   (`crypto_sign_seed_keypair`) et on compare la clé publique obtenue à la
 *   clé publique fournie et à la fin de la clé privée ;
 * - chiffrement : test d'aller-retour `crypto_box_seal` vers la clé publique
 *   puis `crypto_box_seal_open` avec la paire ; l'ouverture calcule le secret
 *   partagé avec la clé privée : il ne correspond à celui du scellement
 *   (calculé avec la clé publique) que si la clé publique dérive de la clé
 *   privée, sinon l'étiquette Poly1305 est refusée.
 *
 * Les comparaisons ne portent que sur des clés publiques : un temps non
 * constant ne révèle rien (et `sodium_memcmp` manque sur mobile, ADR 0007).
 *
 * @param sodium - Implémentation libsodium.
 * @param keys - Paires de clés à contrôler (tailles vérifiées ici aussi).
 * @throws {CryptoError} `DECRYPTION_FAILED` si une paire est incohérente
 *   (volontairement le même code qu'une enveloppe illisible : l'appelant
 *   n'a rien de différent à faire), y compris pour une clé publique de
 *   chiffrement de petit ordre ; `INVALID_INPUT` si une taille est fausse ;
 *   `OPERATION_FAILED` si libsodium échoue au recalcul Ed25519. L'appelant reste responsable d'effacer les clés privées en cas
 *   d'échec.
 * @example
 * ```ts
 * assertKeyPairsConsistent(sodium, keys); // avant de ranger les clés
 * ```
 */
export function assertKeyPairsConsistent(sodium: SodiumBackend, keys: UserKeyPairs): void {
  assertUserKeyPairs(keys);
  const signingPrivateKey = keys.signing.privateKey;
  const embeddedPublicKey = signingPrivateKey.subarray(
    SIGN_PRIVATE_KEY_BYTES - SIGN_PUBLIC_KEY_BYTES,
  );
  // Copie de la graine (32 premiers octets de la clé privée Ed25519), effacée
  // dans le finally.
  const seed = signingPrivateKey.slice(0, SIGN_PRIVATE_KEY_BYTES - SIGN_PUBLIC_KEY_BYTES);
  let derived: SodiumKeyPair | null = null;
  try {
    // crypto_sign_seed_keypair : la paire Ed25519 que donne cette graine.
    derived = guardSodium(() => sodium.signSeedKeyPair(seed), 'Échec du contrôle des clés.');
    const derivedPublicKey = derived.publicKey;
    if (
      !sameBytes(derivedPublicKey, keys.signing.publicKey) ||
      !sameBytes(derivedPublicKey, embeddedPublicKey)
    ) {
      throw new CryptoError('DECRYPTION_FAILED', 'Clés reçues incohérentes.');
    }
  } finally {
    sodium.wipe(seed);
    if (derived !== null) {
      sodium.wipe(derived.privateKey);
    }
  }

  // crypto_box_seal : sonde chiffrée vers la clé publique de chiffrement
  // (clé éphémère tirée par libsodium). Une clé publique de petit ordre y
  // est refusée par libsodium (secret partagé nul) : même code qu'une paire
  // incohérente, pour une réponse uniforme (relecture, N1).
  let sealed: Uint8Array;
  try {
    sealed = sodium.boxSeal(CONSISTENCY_PROBE, keys.encryption.publicKey);
  } catch {
    throw new CryptoError('DECRYPTION_FAILED', 'Clés reçues incohérentes.');
  }
  let opened: Uint8Array;
  try {
    // crypto_box_seal_open : lève une exception si la clé privée ne
    // correspond pas à la clé publique (étiquette invalide).
    opened = sodium.boxSealOpen(sealed, keys.encryption.publicKey, keys.encryption.privateKey);
  } catch {
    throw new CryptoError('DECRYPTION_FAILED', 'Clés reçues incohérentes.');
  }
  if (!sameBytes(opened, CONSISTENCY_PROBE)) {
    throw new CryptoError('DECRYPTION_FAILED', 'Clés reçues incohérentes.');
  }
}

/**
 * Égalité de deux tableaux d'octets PUBLICS (temps non constant, voir
 * `assertKeyPairsConsistent`).
 *
 * @param left - Premier tableau.
 * @param right - Second tableau.
 * @returns `true` si les deux ont la même longueur et les mêmes octets.
 */
function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

/**
 * Vérifie les tailles des clés publiques d'un utilisateur.
 *
 * @param keys - Clés publiques à vérifier.
 * @throws {CryptoError} `INVALID_INPUT` si une clé n'a pas la taille attendue.
 */
export function assertUserPublicKeys(keys: UserPublicKeys): void {
  assertLength(keys.encryptionPublicKey, BOX_PUBLIC_KEY_BYTES, 'Clé publique de chiffrement');
  assertLength(keys.signingPublicKey, SIGN_PUBLIC_KEY_BYTES, 'Clé publique de signature');
}
