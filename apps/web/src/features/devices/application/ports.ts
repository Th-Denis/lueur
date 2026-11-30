/**
 * Ports de la couche application de la gestion des appareils (étape 3d) :
 * interfaces que l'infrastructure (Supabase) implémente, et types renvoyés à
 * l'interface.
 *
 * Pourquoi des ports : les cas d'usage se testent avec des doublures, sans
 * base ni Supabase Auth, et les règles de sécurité (ordre des contrôles,
 * compteurs, alertes) restent lisibles en un seul endroit.
 */
import type { AuthDependencies, VerifiedSession } from '../../auth/application/ports';

/**
 * Appareil du compte tel que la page l'affiche.
 *
 * Aucune donnée de session n'en sort : `current` est calculé côté serveur en
 * comparant la session de l'appareil à celle du JWT ; l'identifiant de session
 * et le jeton push ne quittent jamais le serveur.
 */
export interface DeviceSummary {
  /** `public.devices.id` (UUID v7). */
  readonly id: string;
  /** Nom lisible, déduit du navigateur à l'enregistrement. */
  readonly name: string;
  /** Plateforme (`web`, puis `ios`, `android`). */
  readonly platform: string;
  /** Enregistrement de l'appareil (heure du serveur). */
  readonly createdAt: Date;
  /** Dernière activité connue (heure du serveur). */
  readonly lastSeenAt: Date;
  /** L'appareil a prouvé détenir la clé de signature du compte. */
  readonly verified: boolean;
  /** C'est l'appareil de la session qui fait la requête. */
  readonly current: boolean;
}

/** Résultat d'une déconnexion d'appareil, vu de la base. */
export type DeviceRevocationResult =
  | 'revoked'
  /** Aucun appareil actif de ce compte n'a cet identifiant (ou c'est le courant). */
  | 'not_found'
  /**
   * Refus de la base (42501) : authentification de premier facteur trop
   * ancienne, `aal2` manquant si MFA, ou appareil courant non vérifié. La
   * base ne dit pas lequel, volontairement.
   */
  | 'reauthentication_required'
  | 'failed';

/** Appareils du compte, lus et modifiés avec le JWT de l'utilisateur (RLS). */
export interface DeviceRegistry {
  /**
   * Liste les appareils actifs du compte (non révoqués, liés à une session).
   *
   * @param session - Session vérifiée (compte, et session pour signaler
   *   l'appareil courant).
   * @returns Les appareils, les plus récemment actifs d'abord, ou `null` si la
   *   base ne répond pas.
   */
  listActive(session: VerifiedSession): Promise<readonly DeviceSummary[] | null>;
  /**
   * Fuseau IANA du profil (`profiles.timezone`), pour afficher les dates
   * comme l'utilisateur les attend, jamais selon l'heure de l'appareil.
   *
   * @param session - Session vérifiée.
   * @returns Le fuseau, ou `null` si le profil ne peut pas être lu.
   */
  readTimezone(session: VerifiedSession): Promise<string | null>;
  /**
   * Déconnecte un AUTRE appareil du compte : jamais celui de la session
   * courante (la déconnexion de cet appareil passe par « Se déconnecter »).
   * La base décide (trigger `private.devices_apply_rules`), sous le JWT de
   * l'utilisateur.
   *
   * @param session - Session vérifiée.
   * @param deviceId - Appareil visé, validé par Zod.
   * @returns Le résultat vu de la base (`failed` : panne).
   */
  revokeOther(session: VerifiedSession, deviceId: string): Promise<DeviceRevocationResult>;
}

/** Facteur TOTP à prouver sur la session de preuve (comptes avec MFA). */
export interface ProofTotp {
  readonly factorId: string;
  /** Code à 6 chiffres, déjà réclamé (anti-rejeu) avant l'ouverture. */
  readonly code: string;
}

/** Résultat de l'ouverture d'une session de preuve. */
export type ProofSessionResult =
  | {
      readonly outcome: 'opened';
      /** Session GoTrue jetable (claim `session_id`), jamais remise au navigateur. */
      readonly proofSessionId: string;
      /** Ferme la session de preuve si la base ne l'a pas consommée. */
      readonly discard: () => Promise<void>;
    }
  /** Mot de passe faux, ou code TOTP faux : indistincts pour l'interface. */
  | { readonly outcome: 'rejected' }
  | { readonly outcome: 'unavailable' };

/**
 * Ouverture d'une session de PREUVE, distincte de la session de
 * l'utilisateur (ADR 0012) : connexion par mot de passe, puis code TOTP si le
 * compte a la MFA, sur un client isolé dont les jetons ne quittent pas le
 * serveur. La base vérifie elle-même ce que prouve cette session, puis la
 * supprime (`public.record_session_reauthentication`).
 */
export interface ProofSessionOpener {
  /**
   * Ouvre la session de preuve.
   *
   * @param email - Email normalisé du compte, lu dans Supabase Auth (jamais
   *   dans la requête).
   * @param password - Mot de passe saisi, validé par Zod ; jamais conservé.
   * @param totp - Facteur et code déjà réclamé, ou `null` sans MFA.
   * @returns `opened` (identifiant de la session et fermeture), `rejected`
   *   (identifiants faux), ou `unavailable` (panne, 429 compris).
   */
  open(email: string, password: string, totp: ProofTotp | null): Promise<ProofSessionResult>;
}

/** Résultat de l'enregistrement d'une preuve en base. */
export type ReauthenticationRecordResult =
  | 'recorded'
  /** La base n'a pas reconnu la session de preuve (`false`, sans détail). */
  | 'refused'
  | 'failed';

/** Preuve de réauthentification attachée à la session courante (ADR 0012). */
export interface ReauthenticationRecorder {
  /**
   * Fait vérifier la session de preuve par la base, qui la supprime (même
   * quand elle la refuse) et attache la preuve (10 minutes) à la session
   * courante.
   *
   * @param userId - Compte de la session vérifiée.
   * @param sessionId - Session courante (claim `session_id` du JWT).
   * @param proofSessionId - Session de preuve tout juste ouverte.
   * @returns `recorded`, `refused` (refus neutre de la base) ou `failed`
   *   (panne).
   */
  record(
    userId: string,
    sessionId: string,
    proofSessionId: string,
  ): Promise<ReauthenticationRecordResult>;
}

/** Dépendances des cas d'usage de la gestion des appareils. */
export interface DeviceDependencies {
  readonly auth: AuthDependencies;
  readonly devices: DeviceRegistry;
  readonly proofSessions: ProofSessionOpener;
  readonly reauthentications: ReauthenticationRecorder;
}
