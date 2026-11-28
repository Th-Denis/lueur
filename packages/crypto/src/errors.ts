/**
 * Erreurs typées de la couche cryptographique.
 *
 * Rôle : donner à chaque échec cryptographique un nom et un code stables, que
 * l'appelant peut traiter sans analyser un message texte.
 *
 * Règle de sécurité (règle 5 du CLAUDE.md) : un message d'erreur crypto ne
 * contient JAMAIS de clé, de donnée en clair ni de valeur aléatoire générée.
 * Il décrit uniquement la nature du problème.
 */

/**
 * Codes d'erreur possibles de la couche cryptographique.
 *
 * - `RANDOM_SOURCE_UNAVAILABLE` : aucun générateur aléatoire sécurisé.
 * - `INVALID_INPUT` : paramètre mal formé (taille de clé, identifiant…),
 *   détecté avant toute opération cryptographique.
 * - `UNSUPPORTED_FORMAT_VERSION` : donnée chiffrée d'un format inconnu.
 * - `DECRYPTION_FAILED` : chiffré altéré, mauvaise clé ou mauvais contexte.
 *   Volontairement indistinct : ne jamais dire lequel (pas d'oracle).
 * - `INVALID_SIGNATURE` : signature absente, altérée ou d'un autre auteur.
 * - `INVALID_RECOVERY_PHRASE` : phrase mal formée (nombre ou liste de mots).
 * - `WEAK_KDF_PARAMETERS` : paramètres Argon2id sous le minimum de Lueur.
 * - `STALE_REVISION` : révision plus ancienne qu'une révision déjà vue
 *   (rejeu d'une photo remplacée par un serveur malveillant).
 * - `OPERATION_FAILED` : échec inattendu de libsodium pendant un chiffrement,
 *   une signature, un calcul d'empreinte ou une dérivation (mémoire
 *   insuffisante, par exemple), converti par `guardSodium`.
 */
export type CryptoErrorCode =
  | 'RANDOM_SOURCE_UNAVAILABLE'
  | 'INVALID_INPUT'
  | 'UNSUPPORTED_FORMAT_VERSION'
  | 'DECRYPTION_FAILED'
  | 'INVALID_SIGNATURE'
  | 'INVALID_RECOVERY_PHRASE'
  | 'WEAK_KDF_PARAMETERS'
  | 'STALE_REVISION'
  | 'OPERATION_FAILED';

/**
 * Erreur levée par toute fonction de `@lueur/crypto`.
 *
 * @example
 * ```ts
 * try {
 *   generateCspNonce();
 * } catch (error) {
 *   if (error instanceof CryptoError && error.code === 'RANDOM_SOURCE_UNAVAILABLE') {
 *     // Environnement incompatible : on refuse de servir la page.
 *   }
 * }
 * ```
 */
export class CryptoError extends Error {
  /** Code stable, utilisable pour décider du traitement de l'erreur. */
  public readonly code: CryptoErrorCode;

  /**
   * @param code - Code stable de l'erreur.
   * @param message - Description lisible, sans aucune donnée sensible.
   */
  public constructor(code: CryptoErrorCode, message: string) {
    super(message);
    this.name = 'CryptoError';
    this.code = code;
  }
}

/**
 * Exécute une opération libsodium et convertit toute erreur inattendue en
 * `CryptoError` (`OPERATION_FAILED`).
 *
 * Pourquoi : l'appelant ne doit recevoir que des erreurs typées, documentées
 * par les `@throws`. L'erreur d'origine n'est jamais relayée (ni message, ni
 * `cause`) : elle pourrait un jour contenir des octets sensibles et finir
 * dans un journal ou Sentry (règle 5 du CLAUDE.md).
 *
 * @param operation - Appel libsodium à protéger.
 * @param message - Message fixe, sans aucune donnée.
 * @returns Le résultat de l'opération.
 * @throws {CryptoError} `OPERATION_FAILED` si l'opération lève une erreur ;
 *   une `CryptoError` levée par l'opération est relayée telle quelle.
 * @example
 * ```ts
 * const ciphertext = guardSodium(
 *   () => sodium.aeadEncrypt(plaintext, additionalData, nonce, key),
 *   'Échec du chiffrement du média.',
 * );
 * ```
 */
export function guardSodium<T>(operation: () => T, message: string): T {
  try {
    return operation();
  } catch (error) {
    if (error instanceof CryptoError) {
      throw error;
    }
    throw new CryptoError('OPERATION_FAILED', message);
  }
}

/**
 * Tire des octets aléatoires et convertit toute erreur du générateur en
 * `CryptoError` (`RANDOM_SOURCE_UNAVAILABLE`).
 *
 * Pourquoi un code distinct d'`OPERATION_FAILED` : sans aléa sûr, aucune clé
 * ni aucun nonce ne peut être produit ; l'application doit refuser de
 * continuer plutôt que réessayer. L'erreur d'origine n'est jamais relayée.
 *
 * @param operation - Appel au générateur (`randombytes_buf`).
 * @returns Les octets aléatoires.
 * @throws {CryptoError} `RANDOM_SOURCE_UNAVAILABLE` si le générateur échoue.
 * @example
 * ```ts
 * const nonce = guardRandom(() => sodium.randomBytes(AEAD_NONCE_BYTES));
 * ```
 */
export function guardRandom(operation: () => Uint8Array): Uint8Array {
  try {
    return operation();
  } catch {
    throw new CryptoError('RANDOM_SOURCE_UNAVAILABLE', 'Générateur aléatoire indisponible.');
  }
}
