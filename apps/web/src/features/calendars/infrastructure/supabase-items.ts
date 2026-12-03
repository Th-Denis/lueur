/**
 * Adaptateurs Supabase des photos d'un calendrier (étape 5c-2, ADR 0017).
 *
 * - `createSupabaseItemDirectory` : lectures sous le JWT de l'utilisateur
 *   (RLS : l'expéditeur voit ses items, et sa propre clé d'un item prêt ;
 *   `public.calendar_item_slots` lui dit quelles cases sont déjà ouvertes
 *   pour un destinataire, c'est-à-dire figées, ADR 0026) ;
 * - `createSupabaseItemWriter` : appels RPC des fonctions `service_role` de
 *   l'étape 5b, avec l'identité et la session tirées du JWT vérifié ;
 * - `createSupabaseMediaStore` : dépôt et purge des fichiers chiffrés dans le
 *   bucket privé `item-media`, par le client `service_role` (aucune politique
 *   n'ouvre ce bucket aux autres rôles).
 *
 * Les `bytea` voyagent en texte `\x…` (hexadécimal). Colonnes toujours
 * nommées. Aucune erreur de la base ni du stockage n'est transmise ni
 * journalisée avec son détail (règle 5).
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import {
  bytesToBase64Url,
  hexToBytes,
  MEDIA_HASH_BYTES,
  SIGNATURE_BYTES,
  WRAPPED_ITEM_KEY_BYTES,
} from '@lueur/core';

import { reportTechnicalEvent } from '../../../server/observability/technical-events';
import { toPostgresBytea } from '../../../server/security/attempt-limiter';
import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import type {
  ItemDirectory,
  ItemGrantBytes,
  ItemWriter,
  ItemWriteResult,
  MediaObjectAddress,
  MediaStore,
  OwnedItem,
} from '../application/item-ports';

/** Bucket privé des fichiers chiffrés (`private.item_media_bucket()`). */
export const ITEM_MEDIA_BUCKET = 'item-media';
/** Plafond de lecture des items : celui de la base (200), avec une marge. */
const MAX_ITEMS = 250;
/** Rôles des fichiers d'une révision. */
const MEDIA_PARTS = ['photo', 'thumbnail'] as const;

/**
 * Convertit un `bytea` reçu de PostgREST (`\x…`) en base64url, s'il a la
 * taille attendue.
 *
 * @param value - Valeur de la colonne.
 * @param length - Taille attendue en octets.
 * @returns La valeur en base64url, ou `null` pour toute forme inattendue.
 */
export function byteaToBase64Url(value: unknown, length: number): string | null {
  if (typeof value !== 'string' || !value.startsWith('\\x')) {
    return null;
  }
  const bytes = hexToBytes(value.slice(2));
  return bytes?.length === length ? bytesToBase64Url(bytes) : null;
}

/**
 * Forme signée d'une date d'ouverture : PostgREST renvoie un `timestamp` sans
 * fuseau sous la forme AAAA-MM-JJTHH:MM:SS (la base l'impose à la seconde).
 */
export const REVEAL_LOCAL_FORM = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/;

/**
 * Chemin d'un fichier chiffré, identique à `private.item_media_object_name`.
 *
 * @param address - Calendrier, item, révision, rôle.
 * @returns `{calendar_id}/{item_id}/{revision}/{part}`.
 */
export function mediaObjectPath(address: MediaObjectAddress): string {
  return `${address.calendarId}/${address.itemId}/${String(address.revision)}/${address.part}`;
}

/**
 * Crée le port de lecture des items.
 *
 * @param userClient - Client sous le JWT de l'utilisateur (RLS).
 * @returns Le port `ItemDirectory`.
 * @example
 * ```ts
 * const directory = createSupabaseItemDirectory(await createUserSupabaseClient());
 * ```
 */
export function createSupabaseItemDirectory(userClient: LueurSupabaseClient): ItemDirectory {
  return {
    async listOwned(session, calendarId) {
      const [items, keys, slots] = await Promise.all([
        userClient
          .from('items')
          .select('id, revision, reveal_local, media_type, status, photo_hash, thumbnail_hash')
          .eq('calendar_id', calendarId)
          .eq('sender_id', session.userId)
          .order('reveal_local', { ascending: true })
          .limit(MAX_ITEMS),
        // Ma propre clé de chaque item prêt du calendrier (RLS : sa ligne
        // seulement, et seulement si l'item est prêt).
        userClient
          .from('item_keys')
          .select('item_id, item_revision, wrapped_key, signature, items!inner(calendar_id)')
          .eq('recipient_id', session.userId)
          .eq('items.calendar_id', calendarId)
          .limit(MAX_ITEMS),
        // Cases prêtes et leur état « ouverte pour au moins un destinataire »
        // (gel) : la même fonction que la vue destinataire, qui ne donne au
        // propriétaire qu'un booléen par item, jamais qui l'a ouvert ni
        // quand (`first_delivered_at` reste fermé, étape 6). Pourquoi la
        // lire : la grille du propriétaire montre les cases figées et ne leur
        // propose plus « Remplacer » ni « Retirer » ; la base reste juge.
        userClient.rpc('calendar_item_slots', { p_calendar_id: calendarId }),
      ]);
      if (items.error !== null || keys.error !== null || slots.error !== null) {
        reportTechnicalEvent('error', 'item_store_unavailable');
        return null;
      }
      const grants = new Map<string, { revision: number; wrappedKey: string; signature: string }>();
      for (const row of keys.data) {
        const wrappedKey = byteaToBase64Url(row.wrapped_key, WRAPPED_ITEM_KEY_BYTES);
        const signature = byteaToBase64Url(row.signature, SIGNATURE_BYTES);
        if (wrappedKey !== null && signature !== null) {
          grants.set(row.item_id, { revision: row.item_revision, wrappedKey, signature });
        }
      }
      const frozen = new Set<string>();
      for (const slot of slots.data) {
        // Indication d'affichage : quelle qu'elle soit, la base tranchera au
        // remplacement ou au retrait (55000 pour une case figée).
        if (slot.is_open) {
          frozen.add(slot.item_id);
        }
      }
      const owned: OwnedItem[] = [];
      for (const row of items.data) {
        const photoHash = byteaToBase64Url(row.photo_hash, MEDIA_HASH_BYTES);
        const thumbnailHash = byteaToBase64Url(row.thumbnail_hash, MEDIA_HASH_BYTES);
        if (
          photoHash === null ||
          thumbnailHash === null ||
          !REVEAL_LOCAL_FORM.test(row.reveal_local)
        ) {
          // Ligne de forme inattendue : ignorée plutôt qu'affichée à moitié.
          continue;
        }
        const grant = grants.get(row.id);
        owned.push({
          id: row.id,
          revision: row.revision,
          revealLocal: row.reveal_local,
          mediaType: row.media_type,
          status: row.status,
          photoHash,
          thumbnailHash,
          // Une clé d'une autre révision ne sert à rien (et la base n'en
          // garde jamais) : ignorée par prudence.
          ownerGrant:
            grant?.revision === row.revision
              ? { wrappedKey: grant.wrappedKey, signature: grant.signature }
              : null,
          // Seul un item prêt peut être ouvert (la fonction ne renvoie que
          // ceux-là) : un item en attente n'est jamais figé.
          frozen: row.status === 'ready' && frozen.has(row.id),
        });
      }
      return owned;
    },

    async readOwned(session, itemId) {
      const { data, error } = await userClient
        .from('items')
        .select(
          'calendar_id, revision, status, media_type, photo_size, thumbnail_size, calendars!inner(deleted_at)',
        )
        .eq('id', itemId)
        .eq('sender_id', session.userId)
        // Calendrier supprimé : l'item n'est plus utilisable (relecture 5c-2,
        // N6) ; sans ce filtre, un dépôt laisserait un fichier orphelin.
        .is('calendars.deleted_at', null)
        .maybeSingle();
      if (error !== null) {
        reportTechnicalEvent('error', 'item_store_unavailable');
        return null;
      }
      if (data === null) {
        return 'not_found';
      }
      return {
        calendarId: data.calendar_id,
        revision: data.revision,
        status: data.status,
        mediaType: data.media_type,
        photoSize: data.photo_size,
        thumbnailSize: data.thumbnail_size,
      };
    },
  };
}

/**
 * Erreur renvoyée par PostgREST : le code SQLSTATE, et le HINT pour le seul
 * cas où un même code couvre des refus distincts (23514 de `create_item`,
 * voir `DAY_FULL_DATABASE_HINT`). Le message n'est jamais lu pour décider,
 * ni transmis, ni journalisé (règle 5).
 */
interface DatabaseError {
  readonly code?: string;
  readonly message?: string;
  /** Indication posée par la base (PostgREST `hint`), sans donnée. */
  readonly hint?: string | null;
}

/**
 * HINT EXACT posé par `public.create_item` au-delà de 5 photos le même
 * jour (migration 20261208090000_items_per_day, ADR 0026, D4).
 *
 * Pourquoi un HINT : la base lève le même SQLSTATE 23514 pour trois plafonds
 * (200 items par calendrier, 5 photos par jour, compteur `item_upload`). Le
 * jour plein appelle une réponse différente (choisir un autre jour), les deux
 * autres non. `create_item` pose donc le HINT stable `lueur_day_full` sur ce
 * seul refus : la distinction ne dépend pas du texte du message, qui peut
 * changer. Comparaison stricte : un HINT absent ou inattendu retombe sur
 * `limit_reached`, jamais sur un refus plus permissif. Rien de la base ne
 * part vers le client, qui ne reçoit que l'issue fermée `day_full`.
 */
export const DAY_FULL_DATABASE_HINT = 'lueur_day_full';

/**
 * Traduit une erreur de la base en résultat fermé (codes de l'étape 5b).
 *
 * @param error - Erreur PostgREST.
 * @param prerequisite - Sens de 55000 pour cette fonction : gel (`frozen`)
 *   ou envoi incomplet (`incomplete`).
 * @param dayCheck - `day_limit` pour `create_item`, la seule fonction qui
 *   applique le plafond de 5 photos par jour ; `none` pour les autres.
 * @returns Le résultat fermé.
 */
function toWriteFailure(
  error: DatabaseError,
  prerequisite: 'frozen' | 'incomplete',
  dayCheck: 'day_limit' | 'none' = 'none',
): Exclude<ItemWriteResult, 'done'> {
  switch (error.code) {
    case '42501':
      return 'forbidden';
    case 'P0002':
      return 'not_found';
    case '40001':
      return 'stale';
    case '55000':
      return prerequisite;
    case '23514':
      // Seul `create_item` connaît le plafond par jour (un remplacement ne
      // change jamais le jour, ADR 0026, D4) ; ailleurs, 23514 reste
      // `limit_reached` même si le message coïncidait.
      return dayCheck === 'day_limit' && error.hint === DAY_FULL_DATABASE_HINT
        ? 'day_full'
        : 'limit_reached';
    case '22023':
      return 'invalid_input';
    default:
      reportTechnicalEvent('error', 'item_store_unavailable');
      return 'failed';
  }
}

/**
 * Tableaux parallèles des accès, dans le même ordre (la base les relit
 * ensemble avec `unnest`).
 *
 * @param grants - Accès décodés.
 * @returns Les trois tableaux RPC.
 */
function grantArrays(grants: readonly ItemGrantBytes[]): {
  p_key_recipient_ids: string[];
  p_wrapped_keys: string[];
  p_key_signatures: string[];
} {
  return {
    p_key_recipient_ids: grants.map((grant) => grant.recipientId),
    p_wrapped_keys: grants.map((grant) => toPostgresBytea(grant.wrappedKey)),
    p_key_signatures: grants.map((grant) => toPostgresBytea(grant.signature)),
  };
}

/**
 * Crée le port d'écriture des items.
 *
 * @param serviceClient - Client `service_role` (serveur seulement).
 * @returns Le port `ItemWriter`.
 * @example
 * ```ts
 * const writer = createSupabaseItemWriter(createServiceSupabaseClient());
 * ```
 */
export function createSupabaseItemWriter(serviceClient: LueurSupabaseClient): ItemWriter {
  return {
    async createItem(session, calendarId, itemId, revealLocal, media, grants) {
      const { error } = await serviceClient.rpc('create_item', {
        p_user_id: session.userId,
        p_session_id: session.sessionId,
        p_calendar_id: calendarId,
        p_item_id: itemId,
        p_reveal_local: revealLocal,
        p_media_type: media.mediaType,
        p_photo_hash: toPostgresBytea(media.photoHash),
        p_thumbnail_hash: toPostgresBytea(media.thumbnailHash),
        p_photo_size: media.photoSize,
        p_thumbnail_size: media.thumbnailSize,
        ...grantArrays(grants),
      });
      return error === null ? 'done' : toWriteFailure(error, 'frozen', 'day_limit');
    },

    async replaceItem(session, itemId, revision, media, grants) {
      const { error } = await serviceClient.rpc('replace_item_media', {
        p_user_id: session.userId,
        p_session_id: session.sessionId,
        p_item_id: itemId,
        p_revision: revision,
        p_media_type: media.mediaType,
        p_photo_hash: toPostgresBytea(media.photoHash),
        p_thumbnail_hash: toPostgresBytea(media.thumbnailHash),
        p_photo_size: media.photoSize,
        p_thumbnail_size: media.thumbnailSize,
        ...grantArrays(grants),
      });
      return error === null ? 'done' : toWriteFailure(error, 'frozen');
    },

    async confirmUpload(session, itemId, revision) {
      const { error } = await serviceClient.rpc('mark_item_uploaded', {
        p_user_id: session.userId,
        p_session_id: session.sessionId,
        p_item_id: itemId,
        p_revision: revision,
      });
      // `false` (déjà prêt à cette révision) est un succès : l'état voulu est
      // atteint (reprise après une erreur réseau).
      return error === null ? 'done' : toWriteFailure(error, 'incomplete');
    },

    async deleteItem(session, itemId) {
      const { error } = await serviceClient.rpc('delete_item', {
        p_user_id: session.userId,
        p_session_id: session.sessionId,
        p_item_id: itemId,
      });
      return error === null ? 'done' : toWriteFailure(error, 'frozen');
    },

    async addItemKeys(session, calendarId, recipientId, keys) {
      const { error } = await serviceClient.rpc('add_item_keys', {
        p_user_id: session.userId,
        p_session_id: session.sessionId,
        p_calendar_id: calendarId,
        p_recipient_id: recipientId,
        // Quatre tableaux parallèles, dans le même ordre.
        p_item_ids: keys.map((key) => key.itemId),
        p_item_revisions: keys.map((key) => key.revision),
        p_wrapped_keys: keys.map((key) => toPostgresBytea(key.wrappedKey)),
        p_signatures: keys.map((key) => toPostgresBytea(key.signature)),
      });
      return error === null ? 'done' : toWriteFailure(error, 'frozen');
    },
  };
}

/**
 * Révision d'un dossier de stockage : entier positif écrit en décimal, sans
 * zéro de tête (même forme que la route d'envoi). Tout autre nom de dossier
 * est ignoré par la purge plutôt que supprimé à l'aveugle.
 */
const REVISION_FOLDER = /^[1-9]\d{0,9}$/;

/**
 * Crée le port des fichiers chiffrés.
 *
 * @param serviceClient - Client `service_role` (serveur seulement).
 * @returns Le port `MediaStore`.
 * @example
 * ```ts
 * const media = createSupabaseMediaStore(createServiceSupabaseClient());
 * ```
 */
export function createSupabaseMediaStore(serviceClient: LueurSupabaseClient): MediaStore {
  const bucket = (): ReturnType<LueurSupabaseClient['storage']['from']> =>
    serviceClient.storage.from(ITEM_MEDIA_BUCKET);
  return {
    async upload(address, bytes) {
      // `upsert: false` : un fichier existant n'est JAMAIS remplacé (relecture
      // 5b, N6) ; le stockage répond alors 409. Type unique accepté par le
      // bucket : application/octet-stream (fichier opaque).
      const { error } = await bucket().upload(mediaObjectPath(address), bytes, {
        contentType: 'application/octet-stream',
        upsert: false,
      });
      if (error === null) {
        return 'stored';
      }
      // Le code HTTP n'est pas typé par le client de stockage et arrive selon
      // les versions en texte ou en nombre : les deux formes sont acceptées.
      const status = (error as { readonly statusCode?: unknown }).statusCode;
      if (status === '409' || status === 409) {
        return 'exists';
      }
      reportTechnicalEvent('error', 'media_upload_failed');
      return 'failed';
    },

    async purge(calendarId, itemId, keepRevision) {
      try {
        const prefix = `${calendarId}/${itemId}`;
        // Les révisions présentes sont lues plutôt que déduites : une purge
        // précédente a pu échouer et laisser une révision plus ancienne.
        // Au plus 100 dossiers lus par purge : au-delà (purges échouées en
        // série), le reste est laissé au nettoyage horaire des orphelins
        // (étape 8a, ADR 0022, D3).
        const { data, error } = await bucket().list(prefix, { limit: 100 });
        if (error !== null) {
          reportTechnicalEvent('error', 'media_purge_failed');
          return;
        }
        const doomed: string[] = [];
        for (const entry of data) {
          // Seulement les révisions PLUS ANCIENNES que celle à garder : une
          // révision plus récente (remplacement depuis un autre onglet) n'est
          // jamais touchée (relecture 5c-2, N1).
          if (
            REVISION_FOLDER.test(entry.name) &&
            (keepRevision === null || Number(entry.name) < keepRevision)
          ) {
            for (const part of MEDIA_PARTS) {
              doomed.push(`${prefix}/${entry.name}/${part}`);
            }
          }
        }
        if (doomed.length === 0) {
          return;
        }
        const removal = await bucket().remove(doomed);
        if (removal.error !== null) {
          reportTechnicalEvent('error', 'media_purge_failed');
        }
      } catch {
        // Tâche après la réponse : elle ne doit jamais lever.
        reportTechnicalEvent('error', 'media_purge_failed');
      }
    },
  };
}
