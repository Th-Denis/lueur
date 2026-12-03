/**
 * Adaptateur Supabase des réactions sur une photo reçue (ADR 0036).
 *
 * - Lectures sous le JWT de l'utilisateur (RLS de `public.item_reactions` :
 *   l'auteur lit les siennes, l'expéditeur celles de ses items ; jamais
 *   celles d'un autre destinataire) ;
 * - écritures par `public.set_item_reaction` et `public.delete_item_reaction`
 *   (`service_role`), avec le compte et la session tirés du JWT vérifié,
 *   jamais du formulaire. Un retrait laisse une « tombe » signée (scellés
 *   NULL), qui garde la révision (relecture de sécurité, B1).
 *
 * Les `bytea` voyagent en texte `\x…`. Toute ligne rendue par la base est
 * revalidée (UUID, révision, tailles exactes) : une ligne mal formée est
 * écartée. Aucune erreur de la base n'est transmise ni journalisée avec son
 * détail (règle 5) : seul le code SQLSTATE est lu.
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import { SEALED_ITEM_REACTION_BYTES, SIGNATURE_BYTES } from '@lueur/core';

import { reportTechnicalEvent } from '../../../server/observability/technical-events';
import { toPostgresBytea } from '../../../server/security/attempt-limiter';
import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import { byteaToBase64Url } from '../../calendars/infrastructure/supabase-items';
import type { ReactionStore, ReactionWriteResult, StoredReaction } from '../application/ports';

/** UUID canonique (identifiants renvoyés par la base). */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Plafond de lecture des réactions d'un calendrier : 200 items × 30
 * destinataires au plus (`private.max_calendar_items`,
 * `private.max_calendar_recipients`).
 */
const MAX_CALENDAR_REACTIONS = 6000;

/** Colonnes lues, toujours nommées. */
const REACTION_COLUMNS =
  'item_id, author_id, revision, sealed_for_sender, sealed_for_author, author_signature';

/** Ligne de `public.item_reactions`, relue comme inconnue. */
interface ReactionRow {
  readonly item_id: unknown;
  readonly author_id: unknown;
  readonly revision: unknown;
  readonly sealed_for_sender: unknown;
  readonly sealed_for_author: unknown;
  readonly author_signature: unknown;
}

/**
 * Revalide une ligne de réaction.
 *
 * @param row - Ligne rendue par PostgREST.
 * @returns La réaction, ou `null` pour toute forme inattendue.
 */
function toStoredReaction(row: ReactionRow): StoredReaction | null {
  if (
    typeof row.item_id !== 'string' ||
    !UUID_PATTERN.test(row.item_id) ||
    typeof row.author_id !== 'string' ||
    !UUID_PATTERN.test(row.author_id) ||
    typeof row.revision !== 'number' ||
    !Number.isInteger(row.revision) ||
    row.revision < 1
  ) {
    return null;
  }
  const signature = byteaToBase64Url(row.author_signature, SIGNATURE_BYTES);
  if (signature === null) {
    return null;
  }
  // Tombe : les deux scellés sont absents ensemble (CHECK en base).
  if (row.sealed_for_sender === null && row.sealed_for_author === null) {
    return {
      itemId: row.item_id,
      authorId: row.author_id,
      revision: row.revision,
      sealedForSender: null,
      sealedForAuthor: null,
      signature,
    };
  }
  const sealedForSender = byteaToBase64Url(row.sealed_for_sender, SEALED_ITEM_REACTION_BYTES);
  const sealedForAuthor = byteaToBase64Url(row.sealed_for_author, SEALED_ITEM_REACTION_BYTES);
  if (sealedForSender === null || sealedForAuthor === null) {
    return null;
  }
  return {
    itemId: row.item_id,
    authorId: row.author_id,
    revision: row.revision,
    sealedForSender,
    sealedForAuthor,
    signature,
  };
}

/**
 * Traduit l'erreur d'une écriture en liste fermée. Seul le code SQLSTATE est
 * lu, jamais le message.
 *
 * @param code - Code SQLSTATE, ou `undefined` sans erreur.
 * @returns Le résultat fermé.
 */
function toWriteResult(code: string | undefined): ReactionWriteResult {
  switch (code) {
    case undefined:
      return 'done';
    case '42501':
      return 'forbidden';
    case 'P0002':
      // Photo inconnue, case pas encore ouverte, ou dont je suis
      // l'expéditeur : aucune distinction (pas d'oracle).
      return 'not_found';
    case '40001':
      return 'stale';
    case '22023':
      return 'invalid_input';
    default:
      reportTechnicalEvent('error', 'reaction_store_unavailable');
      return 'failed';
  }
}

/**
 * Crée le port des réactions.
 *
 * @param userClient - Client sous le JWT de l'utilisateur (lectures, RLS).
 * @param serviceClient - Client `service_role` (écritures par les fonctions).
 * @returns Le port `ReactionStore`.
 * @example
 * ```ts
 * const store = createSupabaseReactionStore(await createUserSupabaseClient(), createServiceSupabaseClient());
 * ```
 */
export function createSupabaseReactionStore(
  userClient: LueurSupabaseClient,
  serviceClient: LueurSupabaseClient,
): ReactionStore {
  return {
    async write(session, input) {
      const { error } = await serviceClient.rpc('set_item_reaction', {
        p_user_id: session.userId,
        p_session_id: session.sessionId,
        p_item_id: input.itemId,
        p_revision: input.revision,
        p_sealed_for_sender: toPostgresBytea(input.sealedForSender),
        p_sealed_for_author: toPostgresBytea(input.sealedForAuthor),
        p_author_signature: toPostgresBytea(input.signature),
      });
      return toWriteResult(error?.code);
    },

    async remove(session, input) {
      const { error } = await serviceClient.rpc('delete_item_reaction', {
        p_user_id: session.userId,
        p_session_id: session.sessionId,
        p_item_id: input.itemId,
        p_revision: input.revision,
        p_author_signature: toPostgresBytea(input.signature),
      });
      return toWriteResult(error?.code);
    },

    async readMine(session, itemId) {
      const { data, error } = await userClient
        .from('item_reactions')
        .select(REACTION_COLUMNS)
        .eq('item_id', itemId)
        .eq('author_id', session.userId)
        .maybeSingle();
      if (error !== null) {
        reportTechnicalEvent('error', 'reaction_store_unavailable');
        return null;
      }
      if (data === null) {
        return 'none';
      }
      // Ligne mal formée : indisponible plutôt que « aucune » (sinon le
      // client retenterait une révision 1, refusée en boucle ; relecture N2).
      const reaction = toStoredReaction(data);
      if (reaction === null) {
        reportTechnicalEvent('error', 'reaction_store_unavailable');
      }
      return reaction;
    },

    async listForSender(session, calendarId) {
      // Jointure interne sur l'item : seules les réactions des items de ce
      // calendrier dont je suis l'expéditeur (la RLS l'impose de toute façon).
      const { data, error } = await userClient
        .from('item_reactions')
        .select(`${REACTION_COLUMNS}, items!inner(calendar_id, sender_id)`)
        .eq('items.calendar_id', calendarId)
        .eq('items.sender_id', session.userId)
        .limit(MAX_CALENDAR_REACTIONS);
      if (error !== null) {
        reportTechnicalEvent('error', 'reaction_store_unavailable');
        return null;
      }
      const reactions: StoredReaction[] = [];
      for (const row of data) {
        const reaction = toStoredReaction(row);
        if (reaction !== null) {
          reactions.push(reaction);
        }
      }
      return reactions;
    },
  };
}
