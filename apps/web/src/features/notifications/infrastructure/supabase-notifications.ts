/**
 * Adaptateurs Supabase des notifications (étape 7b-1, ADR 0020).
 *
 * - Réservation : `public.claim_due_notifications`, avec le client
 *   `service_role` (route interne du planificateur seulement). Les adresses
 *   reçues ne sont jamais journalisées (règle 5).
 * - Préférences : lecture sous le JWT de l'utilisateur (RLS : son profil
 *   seulement) ; écriture par `public.set_notification_preferences`
 *   (`service_role`), qui exige une session liée à un appareil vérifié. Le
 *   compte et la session viennent du JWT vérifié, jamais du formulaire.
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import { reportTechnicalEvent } from '../../../server/observability/technical-events';
import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import type {
  ClaimedNotification,
  NotificationClaimer,
  NotificationSettingsStore,
} from '../application/ports';

/** UUID canonique (identifiant de compte renvoyé par la base). */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Crée le port de réservation des notifications.
 *
 * @param serviceClient - Client `service_role`.
 * @returns Le port `NotificationClaimer`.
 * @example
 * ```ts
 * const claimer = createSupabaseNotificationClaimer(createServiceSupabaseClient());
 * ```
 */
export function createSupabaseNotificationClaimer(
  serviceClient: LueurSupabaseClient,
): NotificationClaimer {
  return {
    async claimDue(channel, limit) {
      const { data, error } = await serviceClient.rpc('claim_due_notifications', {
        p_channel: channel,
        p_limit: limit,
      });
      // Réponse sans erreur mais sans tableau : traitée comme une panne
      // (relecture des tests 7b-1, bug 2).
      if (error !== null || !Array.isArray(data)) {
        return null;
      }
      const claimed: ClaimedNotification[] = [];
      // Le type généré déclare `email: string`, mais la base renvoie NULL pour
      // un canal sans adresse (push) : la valeur est relue comme inconnue.
      for (const row of data as readonly { recipient_id: unknown; email: unknown }[]) {
        // Ligne mal formée : écartée sans envoi (sa réservation est perdue,
        // jamais rejouée), plutôt que d'écrire à une adresse douteuse.
        if (typeof row.recipient_id !== 'string' || !UUID_PATTERN.test(row.recipient_id)) {
          continue;
        }
        claimed.push({
          recipientId: row.recipient_id,
          email: typeof row.email === 'string' && row.email !== '' ? row.email : null,
        });
      }
      return claimed;
    },
  };
}

/**
 * Crée le port des préférences de notification.
 *
 * @param userClient - Client sous le JWT de l'utilisateur (lecture, RLS).
 * @param serviceClient - Client `service_role` (écriture par la fonction).
 * @returns Le port `NotificationSettingsStore`.
 * @example
 * ```ts
 * const store = createSupabaseNotificationSettingsStore(userClient, createServiceSupabaseClient());
 * ```
 */
export function createSupabaseNotificationSettingsStore(
  userClient: LueurSupabaseClient,
  serviceClient: LueurSupabaseClient,
): NotificationSettingsStore {
  return {
    async read(session) {
      const { data, error } = await userClient
        .from('profiles')
        .select('notify_by_email')
        .eq('user_id', session.userId)
        .maybeSingle();
      if (error !== null || data === null) {
        reportTechnicalEvent('error', 'notification_store_unavailable');
        return null;
      }
      return { notifyByEmail: data.notify_by_email };
    },

    async write(session, settings) {
      const { error } = await serviceClient.rpc('set_notification_preferences', {
        p_user_id: session.userId,
        p_session_id: session.sessionId,
        p_notify_by_email: settings.notifyByEmail,
      });
      if (error === null) {
        return 'done';
      }
      // 42501 : session non liée à un appareil vérifié. Tout le reste est une
      // panne, sans détail (règle 5).
      if (error.code === '42501') {
        return 'forbidden';
      }
      reportTechnicalEvent('error', 'notification_store_unavailable');
      return 'failed';
    },
  };
}
