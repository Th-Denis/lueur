/**
 * Adaptateurs Supabase des notifications (étape 7b-1, ADR 0020).
 *
 * - Réservation : `public.claim_due_notifications` et, depuis l'étape 8b-1
 *   (ADR 0023, D2), `public.claim_due_invitation_emails`, avec le client
 *   `service_role` (route interne du planificateur seulement). Les adresses
 *   reçues ne sont jamais journalisées (règle 5).
 * - Préférences : lecture sous le JWT de l'utilisateur (RLS : son profil
 *   seulement) ; écriture par `public.set_notification_preferences`
 *   (`service_role`), qui exige une session liée à un appareil vérifié. Le
 *   compte et la session viennent du JWT vérifié, jamais du formulaire.
 * - Abonnements web push (étape 7b-2, ADR 0021) : `register_push_subscription`
 *   et `remove_push_subscription` (`service_role`, appareil vérifié exigé,
 *   compte et session tirés du JWT) ; `push_endpoints_for` et
 *   `forget_push_endpoint` pour le planificateur. La table
 *   `private.push_subscriptions` n'est jamais lue ni écrite directement.
 *   Les adresses d'abonnement ne sont jamais journalisées (règle 5).
 *
 * Toute réponse de la base est revalidée (UUID, texte non vide) : une ligne
 * mal formée est écartée plutôt que de servir d'adresse.
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import { reportTechnicalEvent } from '../../../server/observability/technical-events';
import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import type {
  ClaimedNotification,
  NotificationClaimer,
  NotificationSettingsStore,
  PushEndpoint,
  PushEndpointDirectory,
  PushSubscriptionStore,
  PushWriteResult,
} from '../application/ports';

/** UUID canonique (identifiant de compte renvoyé par la base). */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Crée le port de réservation des notifications et des emails d'invitation.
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
      return readClaimedRows(error, data);
    },

    async claimDueInvitationEmails(limit) {
      // Emails d'invitation différés (étape 8b-1, ADR 0023, D2) : même forme
      // de réponse, même revalidation.
      const { data, error } = await serviceClient.rpc('claim_due_invitation_emails', {
        p_limit: limit,
      });
      return readClaimedRows(error, data);
    },
  };
}

/**
 * Revalide les lignes réservées renvoyées par la base.
 *
 * @param error - Erreur de l'appel, ou `null`.
 * @param data - Données renvoyées.
 * @returns Les réservations bien formées, ou `null` si la base n'a pas
 *   répondu (erreur, ou réponse sans tableau : relecture des tests 7b-1,
 *   bug 2).
 */
function readClaimedRows(error: unknown, data: unknown): ClaimedNotification[] | null {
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

/**
 * Traduit l'erreur d'une fonction d'abonnement en liste fermée. Seul le code
 * SQLSTATE est lu, jamais le message (qui pourrait citer l'adresse).
 *
 * @param code - Code SQLSTATE, ou `undefined` sans erreur.
 * @returns L'issue fermée.
 */
function toPushWriteResult(code: string | undefined): PushWriteResult {
  switch (code) {
    case undefined:
      return 'done';
    case '22023':
      // Adresse hors du domaine `private.push_endpoint` (défense en profondeur).
      return 'invalid';
    case '42501':
      return 'forbidden';
    default:
      reportTechnicalEvent('error', 'notification_store_unavailable');
      return 'failed';
  }
}

/**
 * Crée le port des abonnements web push (étape 7b-2, ADR 0021, D3 et D4).
 *
 * @param serviceClient - Client `service_role`.
 * @returns Le port `PushSubscriptionStore`.
 * @example
 * ```ts
 * const store = createSupabasePushSubscriptionStore(createServiceSupabaseClient());
 * ```
 */
export function createSupabasePushSubscriptionStore(
  serviceClient: LueurSupabaseClient,
): PushSubscriptionStore {
  return {
    async register(session, endpoint) {
      const { error } = await serviceClient.rpc('register_push_subscription', {
        p_user_id: session.userId,
        p_session_id: session.sessionId,
        p_endpoint: endpoint,
      });
      return toPushWriteResult(error?.code);
    },
    async remove(session, endpoint) {
      const { error } = await serviceClient.rpc('remove_push_subscription', {
        p_user_id: session.userId,
        p_session_id: session.sessionId,
        p_endpoint: endpoint,
      });
      return toPushWriteResult(error?.code);
    },
  };
}

/**
 * Crée le port des adresses à notifier (planificateur, étape 7b-2).
 *
 * @param serviceClient - Client `service_role`.
 * @returns Le port `PushEndpointDirectory`.
 * @example
 * ```ts
 * const directory = createSupabasePushEndpointDirectory(createServiceSupabaseClient());
 * ```
 */
export function createSupabasePushEndpointDirectory(
  serviceClient: LueurSupabaseClient,
): PushEndpointDirectory {
  return {
    async endpointsFor(userIds) {
      // Aucun compte : aucun appel (la fonction poserait `last_used_at` sur
      // rien).
      if (userIds.length === 0) {
        return [];
      }
      const { data, error } = await serviceClient.rpc('push_endpoints_for', {
        p_user_ids: [...userIds],
      });
      // Réponse sans tableau traitée comme une panne, comme pour la
      // réservation.
      if (error !== null || !Array.isArray(data)) {
        return null;
      }
      const endpoints: PushEndpoint[] = [];
      // Lignes relues comme inconnues : une ligne mal formée est écartée,
      // jamais envoyée. L'adresse sera de toute façon revérifiée par
      // `push-sender.ts` contre la liste fermée avant toute requête.
      for (const row of data as readonly { user_id: unknown; endpoint: unknown }[]) {
        if (
          typeof row.user_id === 'string' &&
          UUID_PATTERN.test(row.user_id) &&
          typeof row.endpoint === 'string' &&
          row.endpoint !== ''
        ) {
          endpoints.push({ userId: row.user_id, endpoint: row.endpoint });
        }
      }
      return endpoints;
    },
    async forget(endpoint) {
      const { error } = await serviceClient.rpc('forget_push_endpoint', { p_endpoint: endpoint });
      if (error !== null) {
        // Sans détail ni adresse (règle 5) ; l'abonnement sera oublié au
        // prochain 404 ou 410.
        reportTechnicalEvent('error', 'notification_store_unavailable');
      }
    },
  };
}
