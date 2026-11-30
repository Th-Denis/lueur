/**
 * Ports des notifications du jour de révélation (étape 7b-1, ADR 0020).
 *
 * - `NotificationClaimer` : réservation en base des notifications dues
 *   (`public.claim_due_notifications`, `service_role`). La base décide seule
 *   qui notifier (case déjà ouverte aujourd'hui dans le fuseau effectif,
 *   option active, pas encore notifié ce jour-là) et enregistre l'envoi dans
 *   la même transaction : au plus une notification par jour et par canal.
 *   Depuis l'étape 8b-1 (ADR 0023, D2), il réserve aussi les emails
 *   d'invitation différés (`public.claim_due_invitation_emails`) : au plus un
 *   par invité et par 24 h, réservé avant l'envoi.
 * - `NotificationSettingsStore` : préférence de la personne (lecture sous
 *   RLS, écriture par une fonction `service_role`).
 *
 * Depuis l'étape 7b-2 (ADR 0021), web push sans contenu :
 * - `PushSubscriptionStore` : enregistrement et suppression de l'abonnement
 *   de CET appareil (fonctions `service_role` qui exigent une session liée à
 *   un appareil vérifié) ;
 * - `PushEndpointDirectory` : adresses des comptes réservés et oubli des
 *   abonnements expirés, pour le planificateur.
 *
 * Une adresse d'abonnement n'est jamais journalisée ni renvoyée à un client
 * (règle 5) : c'est un identifiant d'appareil.
 */
import type { VerifiedSession } from '../../auth/application/ports';

/** Canal de notification : `email` (7b-1) ou `push` (7b-2), réservés indépendamment. */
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
  /**
   * Réserve jusqu'à `limit` emails d'invitation dus
   * (`public.claim_due_invitation_emails`, étape 8b-1, ADR 0023, D2) : un par
   * invité ayant une invitation en attente et visible reçue depuis son
   * dernier email, au plus un par 24 h.
   *
   * @param limit - Nombre maximal (1 à 500).
   * @returns Les invités réservés (déjà enregistrés comme prévenus), avec
   *   leur adresse confirmée, ou `null` si la base ne répond pas.
   */
  claimDueInvitationEmails(limit: number): Promise<readonly ClaimedNotification[] | null>;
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

/** Abonnement web push d'un compte (adresse fournie par son navigateur). */
export interface PushEndpoint {
  /** Compte notifié par cette adresse (UUID, revalidé à la lecture). */
  readonly userId: string;
  /** Adresse d'abonnement : identifiant d'appareil, jamais journalisé. */
  readonly endpoint: string;
}

/** Issue d'une écriture d'abonnement. */
export type PushWriteResult = 'done' | 'invalid' | 'forbidden' | 'failed';

/** Port : abonnements web push (fonctions `service_role`). */
export interface PushSubscriptionStore {
  /**
   * Enregistre l'abonnement de cet appareil pour le compte.
   *
   * @param session - Session vérifiée (compte et session du JWT).
   * @param endpoint - Adresse déjà validée.
   * @returns `done`, `invalid` (refusée par la base), `forbidden` (appareil
   *   non vérifié) ou `failed`.
   */
  register(session: VerifiedSession, endpoint: string): Promise<PushWriteResult>;
  /**
   * Supprime l'abonnement de cet appareil pour le compte.
   *
   * Seules les lignes du compte de la session sont touchées : une adresse
   * passée entre-temps à un autre compte (navigateur partagé) reste à
   * celui-ci.
   *
   * @param session - Session vérifiée.
   * @param endpoint - Adresse déjà validée.
   * @returns `done` (y compris si l'adresse n'était pas à ce compte),
   *   `invalid`, `forbidden` (appareil non vérifié) ou `failed`.
   */
  remove(session: VerifiedSession, endpoint: string): Promise<PushWriteResult>;
}

/** Port : adresses à notifier et oubli des abonnements expirés. */
export interface PushEndpointDirectory {
  /**
   * Lit les abonnements des comptes réservés (la base y note la date du
   * dernier usage, qui décide du remplacement au-delà de 10 abonnements).
   *
   * @param userIds - Comptes (500 au plus).
   * @returns Les abonnements, ou `null` si la base ne répond pas.
   */
  endpointsFor(userIds: readonly string[]): Promise<readonly PushEndpoint[] | null>;
  /**
   * Oublie un abonnement expiré (404 ou 410 du service de push), quel que
   * soit son compte. Ne lève pas : un échec est signalé sans détail, et
   * l'abonnement sera oublié au prochain 404 ou 410.
   *
   * @param endpoint - Adresse.
   * @returns Une promesse résolue une fois la suppression tentée.
   */
  forget(endpoint: string): Promise<void>;
}
