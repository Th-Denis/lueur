/**
 * Adaptateur Supabase du marquage des cases vues (ADR 0038, D1).
 *
 * Seule écriture : `public.mark_items_seen`, par le client `service_role`,
 * avec le compte et la session tirés du JWT vérifié, jamais du formulaire.
 * La base revérifie la session et l'appareil (42501), puis n'insère que les
 * items ouverts pour ce compte dont il n'est pas l'expéditeur ; la réponse
 * est la même quels que soient les items retenus (aucun oracle).
 *
 * Pourquoi un adaptateur à part de `supabase-received.ts` : le client
 * `service_role` n'est créé que pour l'action serveur, jamais pour les
 * lectures des pages (moindre privilège ; relecture de sécurité ADR 0038, N3).
 * Seul le code SQLSTATE d'une erreur est lu, jamais son message (règle 5).
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import { reportTechnicalEvent } from '../../../server/observability/technical-events';
import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import type { ItemViewWriter } from '../application/received-ports';

/**
 * Crée le port d'écriture des cases vues.
 *
 * @param serviceClient - Client `service_role`, qui n'appelle que
 *   `public.mark_items_seen`.
 * @returns Le port `ItemViewWriter`.
 * @example
 * ```ts
 * const views = createSupabaseItemViewWriter(createServiceSupabaseClient());
 * ```
 */
export function createSupabaseItemViewWriter(serviceClient: LueurSupabaseClient): ItemViewWriter {
  return {
    async markSeen(session, itemIds) {
      const { error } = await serviceClient.rpc('mark_items_seen', {
        p_user_id: session.userId,
        p_session_id: session.sessionId,
        p_item_ids: [...itemIds],
      });
      if (error === null) {
        return 'done';
      }
      if (error.code === '42501') {
        // Session sans appareil vérifié : refus attendu, pas une panne.
        return 'forbidden';
      }
      reportTechnicalEvent('error', 'calendar_store_unavailable');
      return 'failed';
    },
  };
}
