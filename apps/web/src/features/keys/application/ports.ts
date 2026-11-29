/**
 * Ports de la couche application des clés (étape 3c-1) : état des clés du
 * compte, publication du premier jeu, défis de vérification de l'appareil.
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
