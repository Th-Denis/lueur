#!/usr/bin/env node
/**
 * Copie des fichiers chiffrés (bucket `item-media`) d'un projet Supabase vers
 * un autre, puis vérification octet pour octet. Sert au déménagement vers la
 * région Paris (docs/deploiement/migration-region-paris.md).
 *
 * Pourquoi un script : la restauration de la base ne recopie que les
 * MÉTADONNÉES des fichiers (`storage.objects`), pas les fichiers eux-mêmes
 * (documentation Supabase, « Migrating storage objects »).
 *
 * Usage, depuis la racine du dépôt :
 *   node supabase/scripts/copy-storage.mjs copy     # copie (écrase dans la cible)
 *   node supabase/scripts/copy-storage.mjs verify   # compare octet pour octet
 *
 * Configuration, par variables d'environnement SEULEMENT (jamais en argument,
 * jamais affichées) :
 *   LUEUR_SOURCE_SUPABASE_URL, LUEUR_SOURCE_SERVICE_ROLE_KEY,
 *   LUEUR_TARGET_SUPABASE_URL, LUEUR_TARGET_SERVICE_ROLE_KEY,
 *   LUEUR_SOURCE_BUCKET et LUEUR_TARGET_BUCKET (facultatifs, `item-media`).
 *
 * Sécurité :
 * - les fichiers sont des enveloppes chiffrées : ils sont transportés tels
 *   quels, jamais déchiffrés ni écrits sur le disque ;
 * - aucun nom d'objet, aucune clé ni URL signée n'est affiché : seulement des
 *   nombres (règles 5 et 11) ;
 * - seuls les noms de médias de Lueur sont copiés ; les autres sont comptés
 *   et signalés ;
 * - HTTPS obligatoire, sauf pour la répétition en local.
 *
 * Code de sortie : 0 si tout est copié ou identique, 1 sinon.
 */
import {
  LIST_PAGE_SIZE,
  listAllObjects,
  matchInventories,
  readCopyConfiguration,
  sameBytes,
  selectMediaObjects,
} from './lib/storage-copy.mjs';

/** Nombre de fichiers traités en même temps : doux pour l'API Storage. */
const CONCURRENCY = 4;

/**
 * Client minimal de l'API Storage d'un projet.
 *
 * @param {{ url: string, key: string }} project URL et clé service_role.
 * @param {string} bucket Bucket.
 * @returns {{ list: (prefix: string, offset: number) => Promise<import('./lib/storage-copy.mjs').ListEntry[]>,
 *   download: (name: string) => Promise<Uint8Array>,
 *   upload: (name: string, bytes: Uint8Array) => Promise<void> }} Client.
 */
function storageClient(project, bucket) {
  const headers = { apikey: project.key, authorization: `Bearer ${project.key}` };
  /**
   * @param {string} name Nom d'objet (déjà validé).
   * @returns {string} Chemin encodé segment par segment.
   */
  const objectPath = (name) => name.split('/').map(encodeURIComponent).join('/');
  return {
    async list(prefix, offset) {
      const response = await fetch(`${project.url}/storage/v1/object/list/${bucket}`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        redirect: 'error',
        body: JSON.stringify({
          prefix,
          limit: LIST_PAGE_SIZE,
          offset,
          sortBy: { column: 'name', order: 'asc' },
        }),
      });
      if (!response.ok) {
        throw new Error(`Liste refusée (HTTP ${String(response.status)}).`);
      }
      return /** @type {import('./lib/storage-copy.mjs').ListEntry[]} */ (await response.json());
    },
    async download(name) {
      const response = await fetch(
        `${project.url}/storage/v1/object/authenticated/${bucket}/${objectPath(name)}`,
        // Jamais de redirection : l'en-tête `apikey` porte la clé service_role.
        { headers, redirect: 'error' },
      );
      if (!response.ok) {
        throw new Error(`Téléchargement refusé (HTTP ${String(response.status)}).`);
      }
      return new Uint8Array(await response.arrayBuffer());
    },
    async upload(name, bytes) {
      const response = await fetch(
        `${project.url}/storage/v1/object/${bucket}/${objectPath(name)}`,
        {
          method: 'POST',
          headers: {
            ...headers,
            'content-type': 'application/octet-stream',
            // Les métadonnées viennent déjà de la base restaurée : le fichier les
            // rejoint (même nom), d'où l'écrasement.
            'x-upsert': 'true',
          },
          body: bytes,
          redirect: 'error',
        },
      );
      if (!response.ok) {
        throw new Error(`Dépôt refusé (HTTP ${String(response.status)}).`);
      }
    },
  };
}

/**
 * Applique une tâche à chaque élément, quelques-uns à la fois.
 *
 * @template T
 * @param {T[]} items Éléments.
 * @param {(item: T) => Promise<void>} task Tâche.
 * @returns {Promise<void>} Fin de toutes les tâches.
 */
async function inBatches(items, task) {
  let next = 0;
  const workers = Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
    while (next < items.length) {
      const item = /** @type {T} */ (items[next]);
      next += 1;
      await task(item);
    }
  });
  await Promise.all(workers);
}

/**
 * Noms des médias d'un bucket.
 *
 * @param {ReturnType<typeof storageClient>} client Client du projet.
 * @returns {Promise<{ names: string[], unexpected: number }>} Noms des médias
 *   et nombre de noms inattendus.
 */
async function mediaNames(client) {
  const { media, unexpected } = selectMediaObjects(await listAllObjects(client.list));
  return { names: media.map((object) => object.name), unexpected };
}

/**
 * Point d'entrée.
 *
 * @returns {Promise<number>} Code de sortie.
 */
async function main() {
  const command = process.argv[2];
  if (command !== 'copy' && command !== 'verify') {
    process.stderr.write('Usage : node supabase/scripts/copy-storage.mjs copy|verify\n');
    return 1;
  }
  const configuration = readCopyConfiguration(process.env);
  const source = storageClient(configuration.source, configuration.sourceBucket);
  const target = storageClient(configuration.target, configuration.targetBucket);

  if (command === 'copy') {
    const { media, unexpected } = selectMediaObjects(await listAllObjects(source.list));
    let copied = 0;
    await inBatches(media, async (object) => {
      await target.upload(object.name, await source.download(object.name));
      copied += 1;
      if (copied % 50 === 0) {
        process.stdout.write(`… ${String(copied)} / ${String(media.length)}\n`);
      }
    });
    process.stdout.write(
      `Copie terminée : ${String(copied)} fichier(s) ; noms inattendus ignorés : ${String(unexpected)}.\n`,
    );
    return unexpected === 0 ? 0 : 1;
  }

  const [from, to] = await Promise.all([mediaNames(source), mediaNames(target)]);
  const { common, missing, extra } = matchInventories(from.names, to.names);
  let identical = 0;
  let different = 0;
  await inBatches(common, async (name) => {
    const original = await source.download(name);
    // Métadonnées restaurées mais fichier pas encore copié : la cible refuse
    // le téléchargement ; compté comme différent, sans arrêter la vérification.
    const copy = await target.download(name).catch(() => null);
    if (copy !== null && sameBytes(original, copy)) {
      identical += 1;
    } else {
      different += 1;
    }
  });
  process.stdout.write(
    `Vérification : ${String(identical)} identique(s), ${String(missing)} absent(s) de la cible, ` +
      `${String(different)} différent(s), ${String(extra)} en trop dans la cible ; ` +
      `noms inattendus : source ${String(from.unexpected)}, cible ${String(to.unexpected)}.\n`,
  );
  const ok =
    missing === 0 && different === 0 && extra === 0 && from.unexpected === 0 && to.unexpected === 0;
  return ok ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    // Message de l'erreur seulement (aucune clé ni nom d'objet n'y figure).
    process.stderr.write(`Échec : ${error instanceof Error ? error.message : 'erreur inconnue'}\n`);
    process.exitCode = 1;
  },
);
