/**
 * Ports de la gestion des contacts et des invitations (étape 4b, ADR 0013).
 *
 * La couche application ne connaît ni Supabase ni Next.js : elle manipule ces
 * interfaces, implémentées dans `infrastructure/` et assemblées dans
 * `interface/composition.ts`. Les doublures de test sont dans
 * `test-doubles.ts`.
 *
 * Répartition des clients :
 * - lecture (`ContactDirectory`) sous le JWT de l'utilisateur : la RLS et la
 *   vue `contact_profiles` décident de ce qu'il voit ;
 * - écritures (`ContactWriter`) par les fonctions `service_role` de la base,
 *   qui reçoivent la session et décident seules (appareil vérifié, pseudo,
 *   éligibilité, délais, limites par compte).
 */
import type { InvitationTarget } from '@lueur/core';

import type { AuthDependencies, VerifiedSession } from '../../auth/application/ports';

/** Contact du compte, tel que la page l'affiche. */
export interface ContactSummary {
  /** Identifiant du compte du contact (renvoyé à l'action de retrait). */
  readonly userId: string;
  /** Pseudo du contact (seule donnée de profil visible, ADR 0013). */
  readonly pseudo: string;
}

/** Invitation reçue, en attente et non expirée. */
export interface ReceivedInvitation {
  /** Identifiant de l'invitation (renvoyé aux actions accepter / refuser). */
  readonly id: string;
  /** Pseudo de l'invitant. */
  readonly inviterPseudo: string;
}

/** Contacts et invitations reçues du compte. */
export interface ContactOverview {
  readonly contacts: readonly ContactSummary[];
  readonly invitations: readonly ReceivedInvitation[];
}

/** Port : lecture des contacts et des invitations reçues (JWT de l'utilisateur). */
export interface ContactDirectory {
  /**
   * Lit les contacts et les invitations reçues du compte de la session.
   *
   * @param session - Session vérifiée (le client porte déjà son JWT ; l'identité
   *   sert au filtre, la RLS reste seule juge).
   * @returns La vue d'ensemble, ou `null` si la base ne répond pas.
   */
  readOverview(session: VerifiedSession): Promise<ContactOverview | null>;
}

/**
 * Résultat d'un envoi d'invitation, vu par le SERVEUR seulement.
 * `notifyUserId` dit à quel compte envoyer l'email de synthèse ; il ne doit
 * jamais atteindre le client ni un journal (anti-énumération, règle 12).
 */
export type InvitationSendResult =
  | { readonly outcome: 'processed'; readonly notifyUserId: string | null }
  | { readonly outcome: 'forbidden' | 'throttled' | 'failed' };

/** Résultat d'une réponse à une invitation ou d'un retrait. */
export type ContactWriteResult = 'done' | 'not_found' | 'forbidden' | 'failed';

/**
 * Port : écritures par les fonctions `service_role` de la base. Les erreurs
 * renvoyées par la base deviennent des résultats fermés ; toute erreur
 * imprévue devient `failed`, sans détail (règle 5).
 */
export interface ContactWriter {
  /**
   * Envoie une invitation (`public.send_contact_invitation`).
   *
   * @param session - Session vérifiée de l'invitant (identité tirée du JWT).
   * @param target - Cible normalisée : email ou pseudo, jamais les deux.
   * @returns `processed` (avec le compte à prévenir, ou `null` dans tous les
   *   cas silencieux), `forbidden` (42501), `throttled` (23514, plafond de
   *   l'invitant) ou `failed`.
   */
  sendInvitation(session: VerifiedSession, target: InvitationTarget): Promise<InvitationSendResult>;
  /**
   * Accepte une invitation reçue (`public.accept_contact_invitation`).
   *
   * @param session - Session vérifiée de l'invité.
   * @param invitationId - Identifiant de l'invitation.
   * @returns `done`, `not_found` (P0002), `forbidden` (42501) ou `failed`.
   */
  acceptInvitation(session: VerifiedSession, invitationId: string): Promise<ContactWriteResult>;
  /**
   * Refuse une invitation reçue (`public.decline_contact_invitation`).
   *
   * @param session - Session vérifiée de l'invité.
   * @param invitationId - Identifiant de l'invitation.
   * @returns `done`, `not_found` (P0002), `forbidden` (42501) ou `failed`.
   */
  declineInvitation(session: VerifiedSession, invitationId: string): Promise<ContactWriteResult>;
  /**
   * Retire un contact, dans les deux sens (`public.remove_contact`).
   *
   * @param session - Session vérifiée du compte qui retire.
   * @param contactId - Identifiant du compte du contact.
   * @returns `done`, `not_found` (la fonction renvoie `false` : aucune
   *   relation), `forbidden` (42501) ou `failed`.
   */
  removeContact(session: VerifiedSession, contactId: string): Promise<ContactWriteResult>;
}

/**
 * Port : tâches exécutées APRÈS l'envoi de la réponse (Next.js `after()`).
 * Pourquoi : l'email de synthèse ne part que si un compte existe ; s'il était
 * envoyé avant de répondre, la durée de la réponse trahirait l'existence du
 * compte (relecture de sécurité 4a, N1).
 */
export interface BackgroundTasks {
  /**
   * Planifie une tâche après la réponse. La tâche ne doit jamais lever : ses
   * erreurs sont signalées par un code technique anonyme.
   *
   * @param task - Tâche à exécuter une fois la réponse envoyée.
   */
  schedule(task: () => Promise<void>): void;
}

/** Dépendances des cas d'usage des contacts. */
export interface ContactDependencies {
  /** Session, MFA, compteurs, horloge, administration et emails. */
  readonly auth: AuthDependencies;
  readonly directory: ContactDirectory;
  readonly writer: ContactWriter;
  readonly background: BackgroundTasks;
}
