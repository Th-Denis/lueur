// Types du navigateur (IndexedDB), absents de la configuration Node du paquet :
// ce module ne s'exécute que dans un navigateur.
/// <reference lib="dom" />
/**
 * Stockage IndexedDB du coffre local des clés (navigateur uniquement).
 *
 * Rôle : enregistrer, par compte, l'enregistrement chiffré du coffre
 * (`KeyVaultRecord`). La clé AES-GCM non extractable y est stockée telle
 * quelle : IndexedDB sait conserver un `CryptoKey` (« structured clone ») sans
 * jamais en exposer les octets.
 *
 * Base `lueur`, magasin `key-vault`, clé = identifiant du compte (suivi de
 * `#pending` pour l'emplacement en attente, voir key-vault.ts).
 *
 * Aucune cryptographie ici : ce module ne fait que ranger des enregistrements
 * déjà chiffrés. Ses erreurs sont volontairement génériques (aucun détail du
 * navigateur), et key-vault.ts les remplace de toute façon par une
 * `CryptoError`.
 *
 * Tests : ce module ne s'exécute que dans un navigateur ; il est vérifié par
 * la suite Vitest en mode navigateur (vitest.browser.config.ts, Chromium),
 * et exclu de la couverture Node, comme backend.native.ts.
 *
 * Documentation : https://developer.mozilla.org/docs/Web/API/IndexedDB_API
 */
import type { KeyVaultRecord, KeyVaultStorage } from './key-vault';

/** Nom de la base IndexedDB. */
const DATABASE_NAME = 'lueur';
/**
 * Version du schéma de la base. À incrémenter seulement avec une migration
 * dans `onupgradeneeded` : un changement de version sans migration ferait
 * perdre l'accès aux clés déjà enregistrées.
 */
const DATABASE_VERSION = 1;
/** Magasin des enregistrements du coffre. */
const STORE_NAME = 'key-vault';

/**
 * Transforme une requête IndexedDB en promesse.
 *
 * @param request - Requête IndexedDB.
 * @returns Le résultat de la requête ; rejet par une erreur générique, sans
 *   l'erreur d'origine du navigateur.
 */
function toPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => {
      resolve(request.result);
    };
    request.onerror = () => {
      reject(new Error('Requête IndexedDB en échec.'));
    };
  });
}

/**
 * Ouvre la base (et crée le magasin à la première ouverture).
 *
 * @param factory - Fabrique IndexedDB (`indexedDB` du navigateur).
 * @returns La base ouverte.
 */
function openDatabase(factory: IDBFactory): Promise<IDBDatabase> {
  const request = factory.open(DATABASE_NAME, DATABASE_VERSION);
  request.onupgradeneeded = () => {
    if (!request.result.objectStoreNames.contains(STORE_NAME)) {
      request.result.createObjectStore(STORE_NAME);
    }
  };
  return toPromise(request);
}

/**
 * Exécute une opération dans une transaction du magasin.
 *
 * @param factory - Fabrique IndexedDB.
 * @param mode - Lecture seule ou écriture.
 * @param operation - Requête à exécuter sur le magasin.
 * @returns Le résultat de la requête, une fois la transaction terminée.
 */
async function withStore<T>(
  factory: IDBFactory,
  mode: IDBTransactionMode,
  operation: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  // Base ouverte puis refermée à chaque opération : les opérations sont rares
  // (connexion, inscription, déconnexion), et aucune connexion restée ouverte
  // ne bloque une future montée de version du schéma.
  const database = await openDatabase(factory);
  try {
    const transaction = database.transaction(STORE_NAME, mode);
    const result = await toPromise(operation(transaction.objectStore(STORE_NAME)));
    // Attente de la fin de la transaction : une écriture n'est durable qu'à
    // `complete`, pas au succès de la requête.
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => {
        resolve();
      };
      transaction.onerror = () => {
        reject(new Error('Transaction IndexedDB en échec.'));
      };
      transaction.onabort = () => {
        reject(new Error('Transaction IndexedDB annulée.'));
      };
    });
    return result;
  } finally {
    database.close();
  }
}

/**
 * Crée le stockage IndexedDB du coffre.
 *
 * @param factory - Fabrique IndexedDB (par défaut celle du navigateur).
 * @returns Le stockage ; ses méthodes rejettent par une erreur générique si
 *   IndexedDB échoue (quota, navigation privée, base bloquée).
 * @example
 * ```ts
 * const vault = createKeyVault({ sodium, subtle: crypto.subtle, storage: createIndexedDbKeyVaultStorage() });
 * ```
 */
export function createIndexedDbKeyVaultStorage(factory: IDBFactory = indexedDB): KeyVaultStorage {
  return {
    async get(userId) {
      const value: unknown = await withStore(factory, 'readonly', (store) => store.get(userId));
      // Conversion sans contrôle ici : la forme est vérifiée par le coffre
      // (`assertRecord`), qui ne fait pas confiance à la base locale.
      return value === undefined ? undefined : (value as KeyVaultRecord);
    },
    async put(userId, record) {
      await withStore(factory, 'readwrite', (store) => store.put(record, userId));
    },
    async delete(userId) {
      await withStore(factory, 'readwrite', (store) => store.delete(userId));
    },
  };
}
