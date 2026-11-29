/**
 * Ports de la couche application de l'authentification : interfaces que les
 * cas d'usage appellent, implémentées par la couche infrastructure
 * (Supabase Auth, enveloppes RPC, Have I Been Pwned, libsodium).
 *
 * Pourquoi des ports : les cas d'usage (règles de sécurité, ordre des
 * vérifications, réponses sans énumération) se testent en unitaire avec des
 * doublures, sans base ni réseau ; l'infrastructure se teste en e2e.
 */
import type { AttemptLimiter } from '../../../server/security/attempt-limiter';
import type { AuditLog } from '../../../server/security/audit-log';
import type { SecurityMailer } from '../../../server/notifications/security-mailer';
import type { PwnedPasswordChecker } from '../../../server/security/pwned-passwords';
import type { Timing } from './timing';

/** Session vérifiée côté serveur (signature et expiration du JWT contrôlées). */
export interface VerifiedSession {
  /** Identifiant du compte (claim `sub`). */
  readonly userId: string;
  /** Identifiant de la session GoTrue (claim `session_id`). */
  readonly sessionId: string;
  /**
   * Méthodes d'authentification de la session et leur date (claim `amr`),
   * par exemple `password`, `otp`, `magiclink`, `recovery`, `totp`.
   */
  readonly authenticationMethods: readonly AuthenticationMethod[];
  /**
   * Niveau d'assurance de la session (claim `aal`) : `aal2` après un code
   * TOTP vérifié, `aal1` sinon.
   */
  readonly assuranceLevel: 'aal1' | 'aal2';
}

/** Méthode d'authentification d'une session (claim `amr`). */
export interface AuthenticationMethod {
  /** Nom de la méthode, tel qu'écrit par GoTrue. */
  readonly method: string;
  /** Date de l'authentification par cette méthode. */
  readonly at: Date;
}

/** Résultat d'une connexion par mot de passe auprès du fournisseur. */
export type PasswordSignInResult =
  | { readonly outcome: 'signed_in'; readonly session: VerifiedSession }
  /** Email inconnu, mot de passe faux ou email non confirmé : indistincts (règle 12). */
  | { readonly outcome: 'rejected' }
  /** Panne ou limite du fournisseur. */
  | { readonly outcome: 'unavailable' };

/** Facteur TOTP du compte de la session. */
export interface TotpFactor {
  /** Identifiant du facteur (UUID en minuscules). */
  readonly id: string;
  /** `true` une fois le premier code vérifié. */
  readonly verified: boolean;
}

/** Facteur TOTP en cours d'activation (à afficher une seule fois). */
export interface TotpEnrollment {
  /** Identifiant du facteur, non vérifié. */
  readonly factorId: string;
  /** QR code au format SVG (texte), à afficher en image. */
  readonly qrCodeSvg: string;
  /** Secret, à saisir à la main si le QR code ne peut pas être lu. */
  readonly secret: string;
}

/** Port : fournisseur d'authentification (Supabase Auth, GoTrue). */
export interface AuthProvider {
  /** Crée un compte et envoie l'email de confirmation (réponse muette sur l'existence). */
  signUp(input: {
    email: string;
    password: string;
    timezone: string;
    redirectTo: string;
  }): Promise<'requested' | 'unavailable'>;
  /** Connexion par mot de passe ; pose les cookies de session en cas de succès. */
  signInWithPassword(email: string, password: string): Promise<PasswordSignInResult>;
  /** Envoie un lien magique à un compte existant (sans en créer). */
  sendMagicLink(email: string, redirectTo: string): Promise<'requested' | 'unavailable'>;
  /** Envoie un lien de réinitialisation du mot de passe. */
  sendPasswordReset(email: string, redirectTo: string): Promise<'requested' | 'unavailable'>;
  /** Échange le code PKCE d'un lien reçu par email contre une session. */
  exchangeCodeForSession(code: string): Promise<VerifiedSession | null>;
  /** Session courante, vérifiée côté serveur, ou `null`. */
  getVerifiedSession(): Promise<VerifiedSession | null>;
  /** Fuseau enregistré à l'inscription dans les métadonnées du compte, s'il existe. */
  getSignUpTimezone(): Promise<string | null>;
  /**
   * Change le mot de passe de la session courante. Avec `currentPassword`,
   * GoTrue vérifie aussi le mot de passe actuel (`require_current_password`).
   * `reauthentication_required` : GoTrue exige une connexion plus récente
   * (`secure_password_change`).
   */
  updatePassword(
    password: string,
    currentPassword?: string,
  ): Promise<'updated' | 'rejected' | 'reauthentication_required' | 'unavailable'>;
  /**
   * Ferme la session courante (`local`), toutes les autres (`others`) ou
   * toutes (`global`). Renvoie `false` si le fournisseur n'a pas confirmé.
   */
  signOut(scope: 'local' | 'others' | 'global'): Promise<boolean>;
  /** Facteurs TOTP du compte (vérifiés ou non), ou `null` en cas de panne. */
  listTotpFactors(): Promise<readonly TotpFactor[] | null>;
  /** Crée un facteur TOTP non vérifié, ou `null` en cas d'échec. */
  enrollTotp(): Promise<TotpEnrollment | null>;
  /**
   * Vérifie un code TOTP pour un facteur ; en cas de succès, la session passe
   * en `aal2` (nouveaux cookies) et un facteur non vérifié devient vérifié.
   */
  verifyTotp(factorId: string, code: string): Promise<'verified' | 'rejected' | 'unavailable'>;
  /** Retire un facteur du compte (`aal2` exigé par GoTrue s'il est vérifié). */
  unenrollFactor(factorId: string): Promise<boolean>;
  /** Renouvelle la session (claims `aal` et `amr` recalculés), ou `null`. */
  refreshSession(): Promise<VerifiedSession | null>;
}

/** Port : opérations d'administration de Supabase Auth (service_role). */
export interface AccountAdministration {
  /** Adresse email du compte, lue dans Supabase Auth, ou `null`. */
  getEmail(userId: string): Promise<string | null>;
  /**
   * Supprime un facteur MFA du compte, sans exiger `aal2` (usage d'un code de
   * secours, facteur inconnu). Renvoie `false` en cas d'échec.
   */
  deleteFactor(userId: string, factorId: string): Promise<boolean>;
}

/** Résultat de la consommation d'un code de secours. */
export type RecoveryCodeConsumption =
  | { readonly outcome: 'consumed'; readonly factorId: string }
  | { readonly outcome: 'not_found' }
  | { readonly outcome: 'failed' };

/**
 * Port : registre des facteurs MFA enrôlés par notre parcours, et de leurs
 * codes de secours (enveloppes RPC service_role). Seules des empreintes de
 * codes y circulent. `null` ou `failed` : registre indisponible.
 */
export interface MfaRegistry {
  /** Enregistre un facteur vérifié et les empreintes de ses 10 codes. */
  registerEnrollment(
    userId: string,
    factorId: string,
    codeHashes: readonly Uint8Array[],
  ): Promise<boolean>;
  /**
   * Consomme un code de secours (usage unique) : renvoie le facteur qu'il
   * protège, ou `not_found` si aucun code inutilisé ne correspond.
   */
  consumeRecoveryCode(userId: string, codeHash: Uint8Array): Promise<RecoveryCodeConsumption>;
  /** Facteurs vérifiés du compte absents du registre (enrôlés hors parcours). */
  unknownVerifiedFactors(userId: string): Promise<readonly string[] | null>;
  /** Nombre de codes de secours encore utilisables. */
  remainingRecoveryCodes(userId: string): Promise<number | null>;
  /**
   * Réclame un code TOTP avant de le transmettre à GoTrue (anti-rejeu, ASVS
   * 2.8.4) : `replayed` si ce code a déjà été présenté pour ce compte dans
   * les 3 dernières minutes.
   */
  claimTotpCode(userId: string, codeHash: Uint8Array): Promise<'claimed' | 'replayed' | 'failed'>;
}

/** Résultat de la mise en place du compte pour une nouvelle session. */
export type AccountSetupResult = 'ready' | 'device_limit_reached' | 'failed';

/** Port : profil et appareil du compte, écrits au nom de l'utilisateur (RLS). */
export interface AccountRepository {
  /**
   * Crée le profil s'il n'existe pas, puis enregistre l'appareil de la session
   * (une session = un appareil, ADR 0008), si ce n'est pas déjà fait.
   */
  setUpSession(input: {
    session: VerifiedSession;
    timezone: string;
    deviceName: string;
  }): Promise<AccountSetupResult>;
  /** Pseudo du compte, ou `null` s'il n'est pas encore choisi. */
  getPseudo(userId: string): Promise<string | null>;
}

/** Résultat d'un choix de pseudo. */
export type SetPseudoResult = 'set' | 'unavailable' | 'rejected' | 'failed';

/** Port : choix du pseudo par `public.set_pseudo` (service_role). */
export interface PseudoRegistry {
  /** Fixe le pseudo du compte de la session. */
  setPseudo(session: VerifiedSession, pseudo: string): Promise<SetPseudoResult>;
}

/** Port : fonctions crypto du serveur nécessaires aux cas d'usage. */
export interface SubjectHasher {
  /** Empreinte d'un sujet de compteur (email, IP, cookie d'appareil, compte). */
  hashAttemptSubject(kind: 'email' | 'ip' | 'device-cookie' | 'account', value: string): Uint8Array;
  /** Empreinte de l'IP pour le journal. */
  hashAuditIp(ip: string): Uint8Array;
  /** Émet un cookie d'appareil connu. */
  issueDeviceCookie(emailSubjectHash: Uint8Array, nowSeconds: number): string;
  /** Vérifie un cookie d'appareil connu. */
  verifyDeviceCookie(
    token: string,
    emailSubjectHash: Uint8Array,
    nowSeconds: number,
    maxAgeSeconds: number,
  ): { readonly valid: true; readonly cookieId: string } | { readonly valid: false };
  /** Génère les 10 codes de secours d'une activation de la MFA. */
  generateMfaRecoveryCodes(): string[];
  /** Empreinte d'un code de secours pour un compte, ou `null` si mal formé. */
  hashMfaRecoveryCode(userId: string, input: unknown): Uint8Array | null;
  /** Empreinte d'un code TOTP présenté (anti-rejeu), ou `null` si mal formé. */
  hashTotpCode(userId: string, code: unknown): Uint8Array | null;
}

/** Contexte de la requête, établi par la couche interface. */
export interface RequestContext {
  /** Sujet IP normalisé (`unknown` si inconnu). */
  readonly clientIp: string;
  /** Adresse publique du site (base des liens envoyés par email). */
  readonly siteUrl: string;
  /** Heure du serveur. */
  readonly now: Date;
}

/** Dépendances communes des cas d'usage d'authentification. */
export interface AuthDependencies {
  readonly authProvider: AuthProvider;
  readonly accounts: AccountRepository;
  readonly pseudos: PseudoRegistry;
  readonly limiter: AttemptLimiter;
  readonly audit: AuditLog;
  readonly pwnedPasswords: PwnedPasswordChecker;
  readonly hasher: SubjectHasher;
  /** Horloge des durées plancher (anti-énumération par le temps). */
  readonly timing: Timing;
  readonly administration: AccountAdministration;
  readonly mfa: MfaRegistry;
  readonly mailer: SecurityMailer;
}
