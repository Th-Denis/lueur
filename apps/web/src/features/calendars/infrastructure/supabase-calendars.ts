/**
 * Adaptateurs Supabase des calendriers (étape 5c-1, ADR 0016).
 *
 * - `createSupabaseCalendarDirectory` : lectures sous le JWT de l'utilisateur
 *   (client « utilisateur ») : la RLS ne montre que ses calendriers et leurs
 *   destinataires, depuis un appareil vérifié ;
 * - `createSupabaseCalendarWriter` : appels RPC des fonctions `service_role`
 *   de l'étape 5b (client « service »), qui reçoivent l'identité et la
 *   session tirées du JWT vérifié, jamais du corps de la requête.
 *
 * Les `bytea` arrivent de PostgREST en texte `\x…` (hexadécimal) et y
 * repartent de même (`toPostgresBytea`) ; les tableaux de `bytea` sont des
 * tableaux JSON de tels textes. Colonnes toujours nommées (jamais de
 * `select *`). Aucune erreur de la base n'est transmise ni journalisée avec
 * son détail (règle 5) : seul un code technique anonyme est signalé.
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import {
  bytesToBase64Url,
  hexToBytes,
  SEALED_CALENDAR_TITLE_BYTES,
  SIGNATURE_BYTES,
} from '@lueur/core';

import { reportTechnicalEvent } from '../../../server/observability/technical-events';
import { toPostgresBytea } from '../../../server/security/attempt-limiter';
import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import type {
  CalendarDirectory,
  CalendarWriter,
  CalendarWriteResult,
  OwnedCalendar,
} from '../application/ports';

/**
 * Plafond de lecture des calendriers : celui de la base (50 actifs,
 * `private.max_active_calendars`), avec une marge. Un plafond explicite
 * borne la réponse même si la règle change.
 */
const MAX_CALENDARS = 100;
/** Plafond de lecture des destinataires (30 en base), avec une marge. */
const MAX_RECIPIENTS = 60;

/**
 * Convertit un `bytea` reçu de PostgREST (`\x…`) en base64url, s'il a la
 * taille attendue.
 *
 * @param value - Valeur de la colonne.
 * @param length - Taille attendue en octets.
 * @returns La valeur en base64url, ou `null` pour toute forme inattendue.
 */
function byteaToBase64Url(value: unknown, length: number): string | null {
  if (typeof value !== 'string' || !value.startsWith('\\x')) {
    return null;
  }
  const bytes = hexToBytes(value.slice(2));
  return bytes?.length === length ? bytesToBase64Url(bytes) : null;
}

/** Colonnes lues d'un calendrier. */
const CALENDAR_COLUMNS =
  'id, title_revision, owner_sealed_title, owner_title_signature, created_at';

/** Ligne de `public.calendars` lue avec `CALENDAR_COLUMNS`. */
interface CalendarRow {
  readonly id: string;
  readonly title_revision: number;
  readonly owner_sealed_title: string;
  readonly owner_title_signature: string;
  readonly created_at: string;
}

/**
 * Convertit une ligne en calendrier transmissible au navigateur.
 *
 * @param row - Ligne lue.
 * @returns Le calendrier, ou `null` si une copie a une forme inattendue
 *   (la ligne est alors ignorée plutôt qu'affichée à moitié).
 */
function toOwnedCalendar(row: CalendarRow): OwnedCalendar | null {
  const sealedTitle = byteaToBase64Url(row.owner_sealed_title, SEALED_CALENDAR_TITLE_BYTES);
  const titleSignature = byteaToBase64Url(row.owner_title_signature, SIGNATURE_BYTES);
  if (sealedTitle === null || titleSignature === null) {
    return null;
  }
  return {
    id: row.id,
    titleRevision: row.title_revision,
    sealedTitle,
    titleSignature,
    createdAt: row.created_at,
  };
}

/**
 * Crée le port de lecture des calendriers.
 *
 * @param userClient - Client sous le JWT de l'utilisateur (RLS).
 * @returns Le port `CalendarDirectory`.
 * @example
 * ```ts
 * const directory = createSupabaseCalendarDirectory(await createUserSupabaseClient());
 * ```
 */
export function createSupabaseCalendarDirectory(
  userClient: LueurSupabaseClient,
): CalendarDirectory {
  return {
    async listOwned(session) {
      const { data, error } = await userClient
        .from('calendars')
        .select(CALENDAR_COLUMNS)
        .eq('owner_id', session.userId)
        .is('deleted_at', null)
        .order('created_at', { ascending: false })
        .limit(MAX_CALENDARS);
      if (error !== null) {
        reportTechnicalEvent('error', 'calendar_store_unavailable');
        return null;
      }
      const calendars: OwnedCalendar[] = [];
      for (const row of data) {
        const calendar = toOwnedCalendar(row);
        if (calendar !== null) {
          calendars.push(calendar);
        }
      }
      return calendars;
    },

    async readOwned(session, calendarId) {
      const [calendar, recipients] = await Promise.all([
        userClient
          .from('calendars')
          .select(CALENDAR_COLUMNS)
          .eq('id', calendarId)
          .eq('owner_id', session.userId)
          .is('deleted_at', null)
          .maybeSingle(),
        userClient
          .from('calendar_recipients')
          .select('recipient_id')
          .eq('calendar_id', calendarId)
          .eq('owner_id', session.userId)
          .limit(MAX_RECIPIENTS),
      ]);
      if (calendar.error !== null || recipients.error !== null) {
        reportTechnicalEvent('error', 'calendar_store_unavailable');
        return null;
      }
      if (calendar.data === null) {
        return 'not_found';
      }
      const owned = toOwnedCalendar(calendar.data);
      if (owned === null) {
        // Copie illisible en base : traitée comme une panne (refus fermé),
        // jamais comme un calendrier sans titre.
        reportTechnicalEvent('error', 'calendar_store_unavailable');
        return null;
      }
      return {
        calendar: owned,
        recipientIds: recipients.data.map((row) => row.recipient_id),
      };
    },
  };
}

/** Erreur renvoyée par PostgREST (seul le code SQLSTATE est utilisé). */
interface DatabaseError {
  readonly code?: string;
}

/**
 * Traduit une erreur de la base en résultat fermé. Codes des fonctions de
 * l'étape 5b (ADR 0015) ; tout autre code est une panne, signalée sans
 * détail.
 *
 * @param error - Erreur PostgREST.
 * @returns Le résultat fermé.
 */
function toWriteFailure(error: DatabaseError): Exclude<CalendarWriteResult, 'done'> {
  switch (error.code) {
    case '42501':
      return 'forbidden';
    case 'P0002':
      return 'not_found';
    case '40001':
      return 'stale';
    case '23514':
      return 'limit_reached';
    case '22023':
      return 'invalid_input';
    default:
      reportTechnicalEvent('error', 'calendar_store_unavailable');
      return 'failed';
  }
}

/**
 * Crée le port d'écriture des calendriers.
 *
 * @param serviceClient - Client `service_role` (serveur seulement).
 * @returns Le port `CalendarWriter`.
 * @example
 * ```ts
 * const writer = createSupabaseCalendarWriter(createServiceSupabaseClient());
 * ```
 */
export function createSupabaseCalendarWriter(serviceClient: LueurSupabaseClient): CalendarWriter {
  return {
    async createCalendar(session, calendarId, ownerCopy) {
      const { error } = await serviceClient.rpc('create_calendar', {
        p_user_id: session.userId,
        p_session_id: session.sessionId,
        p_calendar_id: calendarId,
        p_owner_sealed_title: toPostgresBytea(ownerCopy.sealedTitle),
        p_owner_title_signature: toPostgresBytea(ownerCopy.titleSignature),
      });
      return error === null ? 'done' : toWriteFailure(error);
    },

    async renameCalendar(session, calendarId, titleRevision, ownerCopy, recipientCopies) {
      const { error } = await serviceClient.rpc('set_calendar_title', {
        p_user_id: session.userId,
        p_session_id: session.sessionId,
        p_calendar_id: calendarId,
        p_title_revision: titleRevision,
        p_owner_sealed_title: toPostgresBytea(ownerCopy.sealedTitle),
        p_owner_title_signature: toPostgresBytea(ownerCopy.titleSignature),
        // Trois tableaux parallèles, dans le même ordre (la base les relit
        // ensemble avec `unnest`).
        p_recipient_ids: recipientCopies.map((copy) => copy.recipientId),
        p_recipient_sealed_titles: recipientCopies.map((copy) => toPostgresBytea(copy.sealedTitle)),
        p_recipient_title_signatures: recipientCopies.map((copy) =>
          toPostgresBytea(copy.titleSignature),
        ),
      });
      return error === null ? 'done' : toWriteFailure(error);
    },

    async deleteCalendar(session, calendarId) {
      const { data, error } = await serviceClient.rpc('delete_calendar', {
        p_user_id: session.userId,
        p_session_id: session.sessionId,
        p_calendar_id: calendarId,
      });
      if (error !== null) {
        return toWriteFailure(error);
      }
      // `false` : calendrier absent, d'un autre compte ou déjà supprimé.
      return data ? 'done' : 'not_found';
    },

    async addRecipient(session, calendarId, recipientId, titleRevision, copy) {
      const { error } = await serviceClient.rpc('add_calendar_recipient', {
        p_user_id: session.userId,
        p_session_id: session.sessionId,
        p_calendar_id: calendarId,
        p_recipient_id: recipientId,
        p_title_revision: titleRevision,
        p_sealed_title: toPostgresBytea(copy.sealedTitle),
        p_title_signature: toPostgresBytea(copy.titleSignature),
      });
      // `false` (déjà destinataire) est un succès : l'état voulu est atteint.
      return error === null ? 'done' : toWriteFailure(error);
    },

    async removeRecipient(session, calendarId, recipientId) {
      const { data, error } = await serviceClient.rpc('remove_calendar_recipient', {
        p_user_id: session.userId,
        p_session_id: session.sessionId,
        p_calendar_id: calendarId,
        p_recipient_id: recipientId,
      });
      if (error !== null) {
        return toWriteFailure(error);
      }
      // `false` : ce compte n'était pas destinataire de ce calendrier.
      return data ? 'done' : 'not_found';
    },
  };
}
