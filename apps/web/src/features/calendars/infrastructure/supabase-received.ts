/**
 * Lecture des calendriers reçus (étape 7a, ADR 0019, D1), sous le JWT de
 * l'utilisateur : la RLS de 5b est seule juge.
 *
 * - `calendar_recipients` : la ligne du compte seulement
 *   (`calendar_recipients_select_self`), pour un calendrier non supprimé ;
 * - `public.calendar_item_slots` : les cases, avec leur seule date et leur
 *   état décidé par la base (`can_access_item`, heure du serveur, fuseau
 *   effectif) ;
 * - `items` et `item_keys` : visibles seulement pour une case DÉJÀ ouverte
 *   pour ce compte (`items_select_recipient`, `item_keys_select_own`). Le
 *   serveur ne peut donc pas transmettre par erreur l'item d'une case fermée ;
 * - `item_views` (ADR 0038) : les seules cases déjà vues par ce compte (RLS :
 *   ses lignes) ; `public.received_unseen_calendars` : ses calendriers qui ont
 *   une case à voir. Le marquage est à part (`supabase-item-views.ts`) ;
 * - `public.received_status()` (ADR 0038, D3) : l'état léger de ses calendriers
 *   reçus, en une ligne, pour la pastille de l'onglet « Reçus » et
 *   l'actualisation en arrière-plan ; réponse revalidée champ par champ.
 *
 * Toute forme inattendue est ignorée (ligne) ou traitée comme une panne
 * (refus fermé), sans détail dans les journaux (règle 5).
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import {
  MEDIA_HASH_BYTES,
  SEALED_CALENDAR_TITLE_BYTES,
  SIGNATURE_BYTES,
  WRAPPED_ITEM_KEY_BYTES,
} from '@lueur/core';

import { reportTechnicalEvent } from '../../../server/observability/technical-events';
import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import type {
  CalendarSlot,
  OpenedItem,
  ReceivedCalendar,
  ReceivedDirectory,
  ReceivedStatus,
} from '../application/received-ports';
import { byteaToBase64Url, REVEAL_LOCAL_FORM } from './supabase-items';

/** Plafond des calendriers reçus lus d'un coup (borne la réponse). */
const MAX_RECEIVED = 200;
/** Plafond des items d'un calendrier : celui de la base (200), avec une marge. */
const MAX_ITEMS = 250;

/** UUID canonique (identifiants renvoyés par la base). */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Colonnes lues d'une copie reçue, avec la révision du titre du calendrier. */
const RECEIVED_COLUMNS =
  'calendar_id, owner_id, sealed_title, title_signature, created_at, calendars!inner(title_revision)';

/** Ligne de `calendar_recipients` lue avec `RECEIVED_COLUMNS`. */
interface ReceivedRow {
  readonly calendar_id: string;
  readonly owner_id: string;
  readonly sealed_title: string;
  readonly title_signature: string;
  readonly created_at: string;
  readonly calendars: { readonly title_revision: number } | null;
}

/**
 * Convertit une ligne en calendrier reçu.
 *
 * @param row - Ligne lue.
 * @returns Le calendrier, ou `null` pour une forme inattendue (ignorée).
 */
function toReceivedCalendar(row: ReceivedRow): ReceivedCalendar | null {
  const sealedTitle = byteaToBase64Url(row.sealed_title, SEALED_CALENDAR_TITLE_BYTES);
  const titleSignature = byteaToBase64Url(row.title_signature, SIGNATURE_BYTES);
  const titleRevision = row.calendars?.title_revision;
  if (sealedTitle === null || titleSignature === null || typeof titleRevision !== 'number') {
    return null;
  }
  return {
    id: row.calendar_id,
    ownerId: row.owner_id,
    titleRevision,
    sealedTitle,
    titleSignature,
    receivedAt: row.created_at,
  };
}

/**
 * Crée le port de lecture des calendriers reçus.
 *
 * @param userClient - Client sous le JWT de l'utilisateur (RLS).
 * @returns Le port `ReceivedDirectory`.
 * @example
 * ```ts
 * const received = createSupabaseReceivedDirectory(await createUserSupabaseClient());
 * ```
 */
export function createSupabaseReceivedDirectory(
  userClient: LueurSupabaseClient,
): ReceivedDirectory {
  return {
    async listReceived(session) {
      const { data, error } = await userClient
        .from('calendar_recipients')
        .select(RECEIVED_COLUMNS)
        .eq('recipient_id', session.userId)
        .order('created_at', { ascending: false })
        .limit(MAX_RECEIVED);
      if (error !== null) {
        reportTechnicalEvent('error', 'calendar_store_unavailable');
        return null;
      }
      const calendars: ReceivedCalendar[] = [];
      for (const row of data as readonly ReceivedRow[]) {
        const calendar = toReceivedCalendar(row);
        if (calendar !== null) {
          calendars.push(calendar);
        }
      }
      return calendars;
    },

    async readReceived(session, calendarId) {
      const [copy, slots, items, keys, views] = await Promise.all([
        userClient
          .from('calendar_recipients')
          .select(RECEIVED_COLUMNS)
          .eq('calendar_id', calendarId)
          .eq('recipient_id', session.userId)
          .maybeSingle(),
        userClient.rpc('calendar_item_slots', { p_calendar_id: calendarId }),
        // Items des seules cases ouvertes pour ce compte (RLS).
        userClient
          .from('items')
          .select('id, revision, sender_id, reveal_local, media_type, photo_hash, thumbnail_hash')
          .eq('calendar_id', calendarId)
          .limit(MAX_ITEMS),
        // Sa propre clé de chaque item ouvert (RLS : sa ligne, case ouverte).
        userClient
          .from('item_keys')
          .select('item_id, item_revision, wrapped_key, signature, items!inner(calendar_id)')
          .eq('recipient_id', session.userId)
          .eq('items.calendar_id', calendarId)
          .limit(MAX_ITEMS),
        // Cases déjà vues par ce compte (RLS : ses lignes seulement, ADR 0038).
        userClient
          .from('item_views')
          .select('item_id, items!inner(calendar_id)')
          .eq('viewer_id', session.userId)
          .eq('items.calendar_id', calendarId)
          .limit(MAX_ITEMS),
      ]);
      if (
        copy.error !== null ||
        slots.error !== null ||
        items.error !== null ||
        keys.error !== null ||
        views.error !== null
      ) {
        reportTechnicalEvent('error', 'calendar_store_unavailable');
        return null;
      }
      if (copy.data === null) {
        // Pas destinataire, calendrier absent ou supprimé : aucune distinction.
        return 'not_found';
      }
      const calendar = toReceivedCalendar(copy.data);
      if (calendar === null) {
        reportTechnicalEvent('error', 'calendar_store_unavailable');
        return null;
      }

      const seenIds = new Set<string>();
      for (const row of views.data) {
        seenIds.add(row.item_id);
      }
      const calendarSlots: CalendarSlot[] = [];
      for (const row of slots.data) {
        if (REVEAL_LOCAL_FORM.test(row.reveal_local)) {
          calendarSlots.push({
            itemId: row.item_id,
            revealLocal: row.reveal_local,
            isOpen: row.is_open,
            // Une case fermée n'est jamais « vue », même si une ligne existait
            // (défense en profondeur : la base ne l'accepte pas).
            isSeen: row.is_open && seenIds.has(row.item_id),
          });
        }
      }

      const grants = new Map<string, { revision: number; wrappedKey: string; signature: string }>();
      for (const row of keys.data) {
        const wrappedKey = byteaToBase64Url(row.wrapped_key, WRAPPED_ITEM_KEY_BYTES);
        const signature = byteaToBase64Url(row.signature, SIGNATURE_BYTES);
        if (wrappedKey !== null && signature !== null) {
          grants.set(row.item_id, { revision: row.item_revision, wrappedKey, signature });
        }
      }
      // Seules les cases que la base déclare ouvertes peuvent porter un item :
      // défense en profondeur si une lecture voyait plus que la fonction.
      // Un item dont l'accès n'est pas celui de sa révision actuelle (lecture
      // faite pendant un remplacement, possible tant que la photo n'a été
      // livrée à personne, ADR 0018) est écarté : l'ouverture échouerait de
      // toute façon, et la case reste simplement sans photo jusqu'au
      // rechargement.
      const openIds = new Set(calendarSlots.filter((slot) => slot.isOpen).map((s) => s.itemId));
      const openedItems: OpenedItem[] = [];
      for (const row of items.data) {
        const photoHash = byteaToBase64Url(row.photo_hash, MEDIA_HASH_BYTES);
        const thumbnailHash = byteaToBase64Url(row.thumbnail_hash, MEDIA_HASH_BYTES);
        const grant = grants.get(row.id);
        if (
          !openIds.has(row.id) ||
          photoHash === null ||
          thumbnailHash === null ||
          !REVEAL_LOCAL_FORM.test(row.reveal_local) ||
          grant?.revision !== row.revision
        ) {
          continue;
        }
        openedItems.push({
          id: row.id,
          revision: row.revision,
          senderId: row.sender_id,
          revealLocal: row.reveal_local,
          // Valeur de l'enum `public.media_type` (photo ou vidéo) : signée et
          // revérifiée par `openItemMedia`, qui en tire le rôle du chiffré.
          mediaType: row.media_type,
          photoHash,
          thumbnailHash,
          grant: { wrappedKey: grant.wrappedKey, signature: grant.signature },
        });
      }
      return { calendar, slots: calendarSlots, openedItems };
    },

    async listUnseenCalendars() {
      // Pas de paramètre : la fonction ne répond que pour le compte du JWT
      // (`auth.uid()`, appareil vérifié), jamais pour un compte passé en
      // argument. La session du port n'a donc rien à transmettre.
      const { data, error } = await userClient.rpc('received_unseen_calendars');
      // Réponse qui n'est pas une liste : panne (refus fermé), comme une erreur.
      if (error !== null || !Array.isArray(data)) {
        reportTechnicalEvent('error', 'calendar_store_unavailable');
        return null;
      }
      const ids: string[] = [];
      for (const row of data as readonly unknown[]) {
        // Ligne qui n'est pas un objet, ou identifiant mal formé : ignorée.
        const calendarId =
          typeof row === 'object' && row !== null
            ? (row as { readonly calendar_id?: unknown }).calendar_id
            : undefined;
        if (typeof calendarId === 'string' && UUID_PATTERN.test(calendarId)) {
          ids.push(calendarId);
        }
      }
      return ids;
    },

    async readStatus() {
      // Même raison que `listUnseenCalendars` : la fonction ne répond que pour
      // le compte du JWT, aucun argument à transmettre.
      const { data, error } = await userClient.rpc('received_status');
      const status = error === null ? parseReceivedStatus(data) : null;
      if (status === null) {
        // Erreur ou réponse inattendue : refus fermé, sans le message de la base.
        reportTechnicalEvent('error', 'calendar_store_unavailable');
      }
      return status;
    },
  };
}

/** Plus grand compteur accepté (garde contre une réponse aberrante). */
const MAX_STATUS_COUNT = 1_000_000;

/** Plus grand délai accepté avant la prochaine ouverture (une heure). */
const MAX_NEXT_REVEAL_SECONDS = 3600;

/**
 * Vérifie qu'une valeur est un entier compris entre deux bornes.
 *
 * @param value - Valeur reçue de la base.
 * @param min - Borne basse incluse.
 * @param max - Borne haute incluse.
 * @returns Vrai si la valeur est un entier dans l'intervalle.
 */
function isIntegerBetween(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

/**
 * Lit la réponse de `public.received_status()` : un tableau d'exactement une
 * ligne. Toute forme inattendue rend `null` (refus fermé) plutôt qu'un état
 * partiel : une pastille fausse vaut moins qu'une pastille absente.
 *
 * @param data - Réponse brute de PostgREST.
 * @returns L'état, ou `null` si la réponse est mal formée.
 */
function parseReceivedStatus(data: unknown): ReceivedStatus | null {
  if (!Array.isArray(data) || data.length !== 1) {
    return null;
  }
  const row: unknown = data[0];
  if (typeof row !== 'object' || row === null) {
    return null;
  }
  const {
    unseen_calendar_ids: unseenIds,
    open_item_count: openCount,
    ready_item_count: readyCount,
    next_reveal_in_seconds: nextReveal,
  } = row as Readonly<Record<string, unknown>>;
  if (
    !Array.isArray(unseenIds) ||
    !unseenIds.every((id) => typeof id === 'string' && UUID_PATTERN.test(id)) ||
    !isIntegerBetween(openCount, 0, MAX_STATUS_COUNT) ||
    !isIntegerBetween(readyCount, 0, MAX_STATUS_COUNT) ||
    (nextReveal !== null && !isIntegerBetween(nextReveal, 1, MAX_NEXT_REVEAL_SECONDS))
  ) {
    return null;
  }
  return {
    unseenCalendarIds: unseenIds as readonly string[],
    openItemCount: openCount,
    readyItemCount: readyCount,
    nextRevealInSeconds: nextReveal,
  };
}
