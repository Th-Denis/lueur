/**
 * Adaptateurs des ports `AccountRepository` (profil et appareil, au nom de
 * l'utilisateur, sous RLS) et `PseudoRegistry` (`public.set_pseudo`,
 * service_role).
 *
 * Correspondance des erreurs de la base (migration 3a) :
 * - `23514` (check_violation) à l'insertion d'un appareil : plafond de 20
 *   appareils actifs ou de 10 nouveaux appareils en 24 h ;
 * - `set_pseudo` : `23505` pseudo pris ou gelé (même message, règle 12),
 *   `23514` format invalide ou limite de changements, `42501` opération non
 *   autorisée (par exemple, changer de pseudo sans appareil vérifié).
 * Aucun message de la base n'est relayé (règle 5).
 */
import { reportTechnicalEvent } from '../../../server/observability/technical-events';
import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import type { AccountRepository, PseudoRegistry } from '../application/ports';

/**
 * Crée l'adaptateur du profil et de l'appareil.
 *
 * @param userClient - Client utilisateur (RLS appliquée).
 * @returns Le port `AccountRepository`.
 */
export function createSupabaseAccountRepository(
  userClient: LueurSupabaseClient,
): AccountRepository {
  return {
    async setUpSession({ session, timezone, deviceName }) {
      // Profil : créé une seule fois (ON CONFLICT DO NOTHING), sans pseudo.
      const profile = await userClient
        .from('profiles')
        .upsert(
          { user_id: session.userId, timezone },
          { onConflict: 'user_id', ignoreDuplicates: true },
        );
      if (profile.error !== null) {
        reportTechnicalEvent('error', 'account_setup_failed');
        return 'failed';
      }

      // Appareil : une ligne par session. La RLS ne laisse voir que l'appareil
      // de la session courante (ou les appareils actifs du compte).
      const existing = await userClient
        .from('devices')
        .select('id')
        .eq('session_id', session.sessionId)
        .maybeSingle();
      if (existing.error !== null) {
        reportTechnicalEvent('error', 'account_setup_failed');
        return 'failed';
      }
      if (existing.data !== null) {
        return 'ready';
      }

      const device = await userClient.from('devices').insert({
        user_id: session.userId,
        name: deviceName,
        platform: 'web',
        session_id: session.sessionId,
      });
      if (device.error === null) {
        return 'ready';
      }
      if (device.error.code === '23514') {
        return 'device_limit_reached';
      }
      reportTechnicalEvent('error', 'account_setup_failed');
      return 'failed';
    },

    async getPseudo(userId) {
      const { data, error } = await userClient
        .from('profiles')
        .select('pseudo')
        .eq('user_id', userId)
        .maybeSingle();
      if (error !== null) {
        reportTechnicalEvent('error', 'account_setup_failed');
        return null;
      }
      return data?.pseudo ?? null;
    },
  };
}

/**
 * Crée l'adaptateur du choix de pseudo.
 *
 * @param serviceClient - Client service_role (`set_pseudo` lui est réservée).
 * @returns Le port `PseudoRegistry`.
 */
export function createSupabasePseudoRegistry(serviceClient: LueurSupabaseClient): PseudoRegistry {
  return {
    async setPseudo(session, pseudo) {
      // Identité tirée de la session vérifiée, jamais du formulaire (N3).
      const { error } = await serviceClient.rpc('set_pseudo', {
        p_user_id: session.userId,
        p_pseudo: pseudo,
        p_session_id: session.sessionId,
      });
      if (error === null) {
        return 'set';
      }
      switch (error.code) {
        case '23505':
          return 'unavailable';
        case '23514':
        case '42501':
          return 'rejected';
        default:
          reportTechnicalEvent('error', 'account_setup_failed');
          return 'failed';
      }
    },
  };
}
