/**
 * Fonctions pures de la copie des fichiers chiffrés entre deux projets
 * Supabase (copy-storage.mjs, déménagement vers la région Paris).
 *
 * Rôle : décider QUOI copier et vérifier que la copie est complète, sans
 * réseau, pour pouvoir le tester unitairement. Le réseau (API Storage) est
 * injecté sous forme de fonctions.
 *
 * Rappel : les fichiers du bucket `item-media` sont des enveloppes chiffrées
 * (règle 1) ; la copie les transporte octet pour octet, sans jamais les lire.
 * Leur nom suit `{calendar_id}/{item_id}/{revision}/photo|thumbnail`
 * (`private.item_media_object_name`, migration 20261130130000) : tout autre
 * nom est refusé, par prudence, plutôt que copié en silence.
 */

/** Nom d'un objet du bucket des médias : deux UUID, une révision, une partie. */
const ITEM_MEDIA_OBJECT_NAME =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[1-9][0-9]{0,9}\/(photo|thumbnail)$/;

/** Taille d'une page de liste de l'API Storage. */
export const LIST_PAGE_SIZE = 100;

/**
 * Indique si un nom d'objet est celui d'un média de Lueur.
 *
 * @param {string} name Nom complet de l'objet dans le bucket.
 * @returns {boolean} `true` pour `{uuid}/{uuid}/{révision}/photo|thumbnail`.
 * @example
 * isItemMediaObjectName('0190…/0190…/1/photo'); // true si UUID valides
 */
export function isItemMediaObjectName(name) {
  return ITEM_MEDIA_OBJECT_NAME.test(name);
}

/**
 * Entrée renvoyée par l'API de liste de Storage : un dossier n'a pas d'`id`.
 *
 * @typedef {{ name: string, id: string | null, metadata?: { size?: number } | null }} ListEntry
 */

/**
 * Objet inventorié : nom complet et taille annoncée.
 *
 * @typedef {{ name: string, size: number | null }} InventoryObject
 */

/**
 * Inventorie tout le bucket en descendant dans les dossiers.
 *
 * Pourquoi un parcours explicite : l'API de liste ne descend pas d'elle-même
 * dans les « dossiers » (préfixes) ; chaque niveau est paginé.
 *
 * @param {(prefix: string, offset: number) => Promise<ListEntry[]>} listPage
 *   Lit une page de la liste d'un préfixe.
 * @returns {Promise<InventoryObject[]>} Tous les objets, triés par nom.
 * @example
 * const objects = await listAllObjects((prefix, offset) => api.list(prefix, offset));
 */
export async function listAllObjects(listPage) {
  /** @type {InventoryObject[]} */
  const objects = [];
  /** @type {string[]} */
  const prefixes = [''];
  while (prefixes.length > 0) {
    const prefix = /** @type {string} */ (prefixes.pop());
    for (let offset = 0; ; offset += LIST_PAGE_SIZE) {
      const entries = await listPage(prefix, offset);
      for (const entry of entries) {
        const name = `${prefix}${entry.name}`;
        if (entry.id === null) {
          prefixes.push(`${name}/`);
        } else {
          const size = entry.metadata?.size;
          objects.push({ name, size: typeof size === 'number' ? size : null });
        }
      }
      if (entries.length < LIST_PAGE_SIZE) {
        break;
      }
    }
  }
  return objects.sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );
}

/**
 * Sépare les objets à copier des noms inattendus (jamais copiés).
 *
 * @param {InventoryObject[]} objects Inventaire de la source.
 * @returns {{ media: InventoryObject[], unexpected: number }} Médias à copier,
 *   et nombre de noms refusés (seul le nombre est affiché, jamais les noms).
 */
export function selectMediaObjects(objects) {
  const media = objects.filter((object) => isItemMediaObjectName(object.name));
  return { media, unexpected: objects.length - media.length };
}

/**
 * Rapproche les inventaires de la source et de la cible, par nom.
 *
 * @param {string[]} sourceNames Noms des médias de la source.
 * @param {string[]} targetNames Noms des médias de la cible.
 * @returns {{ common: string[], missing: number, extra: number }} Noms
 *   présents des deux côtés (à comparer octet pour octet), nombre d'absents
 *   de la cible et nombre de noms en trop dans la cible.
 * @example
 * matchInventories(['a'], ['a', 'b']); // { common: ['a'], missing: 0, extra: 1 }
 */
export function matchInventories(sourceNames, targetNames) {
  const target = new Set(targetNames);
  const source = new Set(sourceNames);
  const common = sourceNames.filter((name) => target.has(name));
  return {
    common,
    missing: sourceNames.length - common.length,
    extra: targetNames.filter((name) => !source.has(name)).length,
  };
}

/**
 * Indique si deux contenus sont identiques, octet pour octet.
 *
 * Pourquoi une comparaison directe plutôt qu'une empreinte : la
 * cryptographie est réservée à `packages/crypto` (règle 2), et comparer les
 * octets est plus strict encore qu'une empreinte.
 *
 * @param {Uint8Array} left Premier contenu.
 * @param {Uint8Array} right Second contenu.
 * @returns {boolean} `true` si même longueur et mêmes octets.
 */
export function sameBytes(left, right) {
  if (left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) {
      return false;
    }
  }
  return true;
}

/**
 * Lit et valide la configuration (variables d'environnement), sans jamais
 * l'afficher.
 *
 * @param {Record<string, string | undefined>} environment `process.env`.
 * @returns {{ source: { url: string, key: string }, target: { url: string, key: string },
 *   sourceBucket: string, targetBucket: string }} Configuration.
 * @throws {Error} Si une variable manque ou si une URL n'est pas en HTTPS
 *   (sauf adresse locale de répétition).
 */
export function readCopyConfiguration(environment) {
  /**
   * @param {string} name Nom de la variable.
   * @returns {string} Valeur non vide.
   */
  const required = (name) => {
    const value = environment[name];
    if (value === undefined || value === '') {
      throw new Error(`Variable manquante : ${name}`);
    }
    return value;
  };
  /**
   * @param {string} name Nom de la variable.
   * @returns {string} URL d'origine, sans barre finale.
   */
  const url = (name) => {
    const parsed = new URL(required(name));
    const local = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
    if (parsed.protocol !== 'https:' && !local) {
      throw new Error(`${name} doit être en HTTPS.`);
    }
    // Adresse de projet seulement : un chemin ou des paramètres trahissent
    // une erreur de copie (par exemple l'URL de l'API REST).
    if (
      (parsed.pathname !== '/' && parsed.pathname !== '') ||
      parsed.search !== '' ||
      parsed.hash !== ''
    ) {
      throw new Error(`${name} doit être l'adresse du projet, sans chemin.`);
    }
    return parsed.origin;
  };
  const sourceUrl = url('LUEUR_SOURCE_SUPABASE_URL');
  const targetUrl = url('LUEUR_TARGET_SUPABASE_URL');
  const sourceBucket = environment.LUEUR_SOURCE_BUCKET || 'item-media';
  const targetBucket = environment.LUEUR_TARGET_BUCKET || 'item-media';
  if (sourceUrl === targetUrl && sourceBucket === targetBucket) {
    throw new Error('La source et la cible sont identiques.');
  }
  return {
    source: { url: sourceUrl, key: required('LUEUR_SOURCE_SERVICE_ROLE_KEY') },
    target: { url: targetUrl, key: required('LUEUR_TARGET_SERVICE_ROLE_KEY') },
    sourceBucket,
    targetBucket,
  };
}
