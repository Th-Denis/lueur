/**
 * Ports des notifications du jour de révélation (étape 7b-1, ADR 0020).
 *
 * - `NotificationClaimer` : réservation en base des notifications dues
 *   (`public.claim_due_notifications`, `service_role`). La base décide seule
 *   qui notifier (case déjà ouverte aujourd'hui dans le fuseau effectif,
 *   option active, pas encore notifié ce jour-là) et enregistre l'envoi dans
 *   la même transaction : au plus une notification par jour et par canal.
 * - `NotificationSettingsStore` : préférence de la personne (lecture sous
 *   RLS, écriture par une fonction `service_role`).
 */
import type { VerifiedSession } from '../../auth/application/ports';

/** Canal de notification (`push` arrive à l'étape 7b-2). */
export type NotificationChannel = 'email' | 'push';

/** Notification réservée : un compte et, pour l'email, son adresse. */
export interface ClaimedNotification {
  /** Compte à notifier. */
  readonly recipientId: string;
  /**
   * Adresse lue par la base dans Supabase Auth (confirmée), jamais venue d'un
   * formulaire ; `null` pour un canal sans adresse.
   */
  readonly email: string | null;
}

/** Port : réservation des notifications dues. */
export interface NotificationClaimer {
  /**
   * Réserve jusqu'à `limit` notifications dues sur un canal.
   *
   * @param channel - Canal.
   * @param limit - Nombre maximal (1 à 500).
   * @returns Les notifications réservées (déjà enregistrées comme envoyées),
   *   ou `null` si la base ne répond pas.
   */
  claimDue(
    channel: NotificationChannel,
    limit: number,
  ): Promise<readonly ClaimedNotification[] | null>;
}

/** Préférences de notification d'un compte. */
export interface NotificationSettings {
  /** Recevoir un email le jour où une case s'ouvre. */
  readonly notifyByEmail: boolean;
}

/** Issue d'une écriture des préférences. */
export type SettingsWriteResult = 'done' | 'forbidden' | 'failed';

/** Port : préférences de notification. */
export interface NotificationSettingsStore {
  /**
   * Lit les préférences du compte (RLS : son profil seulement).
   *
   * @param session - Session vérifiée.
   * @returns Les préférences, ou `null` si la base ne répond pas.
   */
  read(session: VerifiedSession): Promise<NotificationSettings | null>;
  /**
   * Enregistre les préférences du compte.
   *
   * @param session - Session vérifiée (compte et session tirés du JWT).
   * @param settings - Préférences validées.
   * @returns `done`, `forbidden` (appareil non vérifié) ou `failed`.
   */
  write(session: VerifiedSession, settings: NotificationSettings): Promise<SettingsWriteResult>;
}
