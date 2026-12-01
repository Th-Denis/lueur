/**
 * Ports de la couche application des clés (étapes 3c-1 et 3c-2) : état des
 * clés du compte, publication du premier jeu, défis de vérification de
 * l'appareil, remise de la sauvegarde à un nouvel appareil et reprise d'une
 * inscription abandonnée.
 *
 * Rappel (règle 1) : le serveur ne reçoit jamais de clé privée ; seuls les
 * clés publiques, la sauvegarde CHIFFRÉE (déchiffrable avec la phrase de
 * récupération, jamais connue du serveur) et les signatures de défi lui
 * parviennent.
 */
import type { AuthDependencies, VerifiedSession } from '../../auth/application/ports';

/** État des clés du compte, vu depuis la session courante. */
export interface KeyStatus {
  /** Clé publique de signature du jeu actif, ou `null` si aucun jeu publié. */
  readonly activeSigningPublicKey: Uint8Array | null;
  /** Clé publique de chiffrement du jeu actif, ou `null`. */
  readonly activeEncryptionPublicKey: Uint8Array | null;
  /**
   * Le jeu actif a sa sauvegarde chiffrée sur le serveur. Fiable seulement
   * depuis un appareil vérifié : avant, la RLS cache la sauvegarde et ce champ
   * vaut `false` (voir `DeviceVerification.activeKeyBackupExists`).
   */
  readonly backupStored: boolean;
  /** L'appareil de la session est vérifié. */
  readonly deviceVerified: boolean;
}

/** Premier jeu de clés à publier (valeurs déjà validées par Zod). */
export interface FirstKeySet {
  /** Clé publique X25519 (32 octets). */
  readonly encryptionPublicKey: Uint8Array;
  /** Clé publique Ed25519 (32 octets), qui vérifiera le défi de l'appareil. */
  readonly signingPublicKey: Uint8Array;
  /** Sauvegarde chiffrée v1 (169 octets), illisible sans la phrase. */
  readonly backupEnvelope: Uint8Array;
  /** Paramètres Argon2id, sel en hexadécimal minuscule (domaine SQL). */
  readonly kdfParams: {
    readonly algorithm: 'argon2id13';
    readonly opsLimit: number;
    readonly memLimitBytes: number;
    readonly salt: string;
  };
}

/**
 * Résultat d'une écriture de clés ou de sauvegarde (sous RLS) : `refused`
 * pour un refus de la RLS (42501), `conflict` pour une unicité (23505),
 * `failed` pour une panne.
 */
export type KeyWriteResult = 'written' | 'refused' | 'conflict' | 'failed';

/** Port : clés du compte, au nom de l'utilisateur (client utilisateur, RLS). */
export interface KeyRepository {
  /** État des clés et de l'appareil de la session ; `null` en cas de panne. */
  getStatus(session: VerifiedSession): Promise<KeyStatus | null>;
  /**
   * Publie le premier jeu de clés publiques (amorçage, politique RLS).
   * `refused` : la RLS refuse (fenêtre d'amorçage close, appareil vérifié
   * existant) ; `conflict` : une clé publique est déjà enregistrée.
   */
  insertKeySet(session: VerifiedSession, keys: FirstKeySet): Promise<KeyWriteResult>;
  /**
   * Dépose la sauvegarde chiffrée du jeu actif. Une sauvegarde déjà présente
   * (23505) compte comme `written` ; un refus de la RLS (42501) reste
   * `refused`, à départager par `DeviceVerification.activeKeyBackupExists`.
   */
  insertBackup(session: VerifiedSession, keys: FirstKeySet): Promise<KeyWriteResult>;
}

/**
 * Résultat de la consommation d'un défi : `invalid` regroupe, sans les
 * distinguer, défi inconnu, expiré, déjà consommé ou d'une autre session.
 */
export type ChallengeConsumption = 'consumed' | 'invalid' | 'failed';

/** Sauvegarde chiffrée remise à un nouvel appareil (3c-2), revalidée par Zod. */
export interface DeliveredKeyBackup {
  /** Enveloppe chiffrée v1 (169 octets), illisible sans la phrase. */
  readonly envelope: Uint8Array;
  /** Paramètres Argon2id, sel en hexadécimal minuscule. */
  readonly kdfParams: FirstKeySet['kdfParams'];
}

/**
 * Résultat de la remise de la sauvegarde (`public.deliver_key_backup`) :
 * `not_found` regroupe appareil introuvable et sauvegarde absente (P0002),
 * `limit_reached` la limite de 5 remises par 24 h et par compte (23514).
 */
export type BackupDeliveryResult =
  | { readonly status: 'delivered'; readonly backup: DeliveredKeyBackup }
  | { readonly status: 'not_found' }
  | { readonly status: 'limit_reached' }
  | { readonly status: 'failed' };

/**
 * Résultat de la réinitialisation d'une inscription abandonnée
 * (`public.reset_abandoned_signup`) : `refused` (42501) regroupe preuve par
 * email absente ou trop ancienne et appareil déjà vérifié, sans les
 * distinguer (la fenêtre encore ouverte n'est plus un refus depuis
 * l'étape 8b-2, ADR 0024, D1).
 */
export type SignupResetResult = 'reset' | 'refused' | 'failed';

/** Port : défis de vérification de l'appareil (enveloppes service_role). */
export interface DeviceVerification {
  /** Enregistre un défi pour la session ; `false` si l'appareil est introuvable ou en panne. */
  issueChallenge(userId: string, sessionId: string, challenge: Uint8Array): Promise<boolean>;
  /** Consomme un défi (usage unique, 5 minutes). */
  consumeChallenge(
    userId: string,
    sessionId: string,
    challenge: Uint8Array,
  ): Promise<ChallengeConsumption>;
  /** Marque l'appareil de la session comme vérifié (`public.mark_device_verified`). */
  markDeviceVerified(userId: string, sessionId: string): Promise<boolean>;
  /**
   * Le jeu actif du compte a-t-il sa sauvegarde (`public.active_key_backup_exists`) ?
   * Pourquoi par service_role : avant la vérification de l'appareil, la RLS
   * rend la sauvegarde invisible, et un second dépôt est refusé (42501) comme
   * une fenêtre close. `null` : panne.
   */
  activeKeyBackupExists(userId: string): Promise<boolean | null>;
  /**
   * Remet la sauvegarde chiffrée du jeu actif à l'appareil de la session
   * (3c-2). La base compte la remise par compte et la journalise.
   */
  deliverKeyBackup(userId: string, sessionId: string): Promise<BackupDeliveryResult>;
  /**
   * Réinitialise une inscription abandonnée depuis la session qui a prouvé
   * l'email (3c-2) ; toutes les conditions sont vérifiées en base.
   */
  resetAbandonedSignup(userId: string, sessionId: string): Promise<SignupResetResult>;
}

/** Port : fonctions crypto du serveur utiles aux clés. */
export interface ChallengeCrypto {
  /** Tire un défi de 32 octets. */
  generateDeviceChallenge(): Uint8Array;
  /** Vérifie la signature d'un défi par la clé publique active. */
  verifyDeviceChallenge(
    challenge: { userId: string; sessionId: string; challenge: Uint8Array },
    signature: unknown,
    signingPublicKey: Uint8Array,
  ): boolean;
}

/** Dépendances des cas d'usage des clés. */
export interface KeyDependencies {
  /** Dépendances de l'authentification (session, MFA, limites, journal). */
  readonly auth: AuthDependencies;
  /** Clés du compte, au nom de l'utilisateur (RLS). */
  readonly keys: KeyRepository;
  /** Défis et vérification de l'appareil (service_role). */
  readonly verification: DeviceVerification;
  /** Tirage et vérification des défis (`@lueur/crypto/server`). */
  readonly challengeCrypto: ChallengeCrypto;
}
