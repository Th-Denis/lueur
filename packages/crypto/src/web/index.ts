/**
 * Point d'entrée `@lueur/crypto/web` : cryptographie propre au navigateur
 * (étape 3c-1), jamais importée par le serveur ni par l'app mobile.
 *
 * Contenu : le coffre local des clés privées, et de la phrase de
 * récupération notée « plus tard » (ADR 0027) : IndexedDB, clé AES-GCM non
 * extractable de WebCrypto, exception étroite à la règle 2, ADR 0011.
 * Utilisé par la page « /bienvenue/cles », la page « /espace/phrase », le
 * bandeau de rappel et le bouton de déconnexion (option « appareil
 * partagé ») d'apps/web.
 *
 * Limite assumée (SECURITY.md) : le coffre protège des copies du disque et
 * de la base IndexedDB, pas d'un script qui s'exécuterait dans la page.
 *
 * Pourquoi un point d'entrée séparé : IndexedDB et `crypto.subtle` n'existent
 * que dans le navigateur ; l'app mobile gardera ses clés dans le Keychain ou
 * le Keystore (étape 10).
 */
import { loadSodiumBackend } from '../sodium/backend';
import { createIndexedDbKeyVaultStorage } from './indexeddb-storage';
import { createKeyVault, type KeyVault } from './key-vault';

export { createKeyVault } from './key-vault';
export type {
  KeyVault,
  KeyVaultDependencies,
  KeyVaultRecord,
  KeyVaultStorage,
  PendingRecoveryPhrase,
  PendingRecoveryPhraseLookup,
} from './key-vault';

/**
 * Ouvre le coffre local du navigateur.
 *
 * `crypto.subtle` n'existe qu'en contexte sécurisé (https, ou 127.0.0.1 en
 * local) : ailleurs, le coffre échoue à l'usage par une `CryptoError`, sans
 * aucun repli vers un stockage en clair.
 *
 * @returns Le coffre, adossé à IndexedDB et à WebCrypto.
 * @throws La promesse est rejetée, avec l'erreur d'origine (ce n'est pas une
 *   `CryptoError`), si libsodium ne peut pas être chargé. Les erreurs des
 *   méthodes du coffre sont décrites sur `KeyVault`.
 * @example
 * ```ts
 * const vault = await openBrowserKeyVault();
 * const keys = await vault.load(userId);
 * ```
 */
export async function openBrowserKeyVault(): Promise<KeyVault> {
  return createKeyVault({
    sodium: await loadSodiumBackend(),
    subtle: globalThis.crypto.subtle,
    storage: createIndexedDbKeyVaultStorage(),
  });
}
