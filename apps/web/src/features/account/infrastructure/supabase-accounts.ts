/**
 * Adaptateur Supabase de la suppression du compte (ADR 0049) : appel de la
 * fonction SQL décisionnaire `public.delete_own_account()` avec le jeton de
 * l'utilisateur.
 *
 * Pourquoi le client « utilisateur » et jamais `service_role` : la base lit
 * elle-même l'identité, la session, l'appareil vérifié et la fraîcheur de
 * l'authentification dans le JWT de la requête ; le serveur ne lui transmet
 * aucun identifiant qu'elle devrait croire sur parole (ADR 0008, 0012).
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import { z } from 'zod';

import { reportTechnicalEvent } from '../../../server/observability/technical-events';
import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import type { AccountRemovalResult, AccountRemover } from '../application/ports';

/**
 * Réponses possibles de la fonction SQL : toute autre valeur est une réponse
 * inattendue, traitée comme une panne (refus fermé côté interface, même si la
 * base a pu supprimer : l'email n'est alors pas envoyé, mais l'utilisateur
 * constatera la suppression à la reconnexion).
 */
const removalResponseSchema = z.enum(['deleted', 'reauthentication_required']);

/**
 * Crée l'adaptateur `AccountRemover`.
 *
 * @param userClient - Client Supabase porteur du jeton de l'utilisateur
 *   (cookies de session), jamais le client `service_role`.
 * @returns L'adaptateur de suppression du compte.
 * @example
 * ```ts
 * const remover = createSupabaseAccountRemover(await createUserSupabaseClient());
 * const result = await remover.deleteOwnAccount();
 * ```
 */
export function createSupabaseAccountRemover(userClient: LueurSupabaseClient): AccountRemover {
  return {
    async deleteOwnAccount(): Promise<AccountRemovalResult> {
      const { data, error } = await userClient.rpc('delete_own_account');
      if (error !== null) {
        // 42501 : pas de compte dans le jeton, session sans appareil actif et
        // vérifié (dont la seconde de deux demandes simultanées, qui trouve sa
        // session supprimée), ou compte déjà supprimé par ailleurs. Rien n'a
        // changé ; aucun détail n'est journalisé.
        if (error.code === '42501') {
          return 'refused';
        }
        reportTechnicalEvent('error', 'account_deletion_failed');
        return 'failed';
      }
      const parsed = removalResponseSchema.safeParse(data);
      if (!parsed.success) {
        reportTechnicalEvent('error', 'account_deletion_failed');
        return 'failed';
      }
      return parsed.data;
    },

    async currentDeviceIsVerified(session): Promise<boolean | null> {
      // La RLS des appareils laisse toujours une session voir son propre
      // appareil, vérifié ou non (devices_select_own) : l'absence de ligne
      // vérifiée vaut donc « non vérifié », pas « invisible ».
      const { data, error } = await userClient
        .from('devices')
        .select('id')
        .eq('user_id', session.userId)
        .eq('session_id', session.sessionId)
        .is('revoked_at', null)
        .not('verified_at', 'is', null)
        .limit(1);
      if (error !== null) {
        reportTechnicalEvent('error', 'device_store_unavailable');
        return null;
      }
      return data.length === 1;
    },
  };
}
