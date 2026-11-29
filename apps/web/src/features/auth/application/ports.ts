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
  /** Change le mot de passe de la session courante. */
  updatePassword(password: string): Promise<'updated' | 'rejected' | 'unavailable'>;
  /**
   * Ferme la session courante (`local`) ou toutes les autres (`others`).
   * Renvoie `false` si le fournisseur n'a pas confirmé la fermeture.
   */
  signOut(scope: 'local' | 'others'): Promise<boolean>;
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
  /** Empreinte d'un sujet de compteur (email, IP, cookie d'appareil). */
  hashAttemptSubject(kind: 'email' | 'ip' | 'device-cookie', value: string): Uint8Array;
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
}
