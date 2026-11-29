/**
 * Doublures des ports de l'authentification, pour les tests unitaires des cas
 * d'usage (jamais importées par le code livré).
 *
 * Principe : chaque doublure note ses appels dans un journal commun
 * (`calls`), dans l'ordre. Les tests vérifient ainsi l'ORDRE des contrôles de
 * sécurité (verrou avant fournisseur, comptage avant `set_pseudo`…) et
 * l'absence d'appel (refus sans contacter Supabase Auth), sans réseau ni base.
 *
 * Empreintes lisibles : la fausse fonction de hachage encode « nature:valeur »
 * en octets, et `describeSubject` les relit ; un test peut donc dire « le
 * compteur de l'email alice@… a été incrémenté » sans calcul cryptographique
 * (aucune primitive crypto hors de packages/crypto, règle 2).
 */
import { vi, type Mock } from 'vitest';

import { AttemptLimiterError } from '../../../server/security/attempt-limiter';
import type {
  AttemptAction,
  AttemptLimiter,
  AttemptSubjectKind,
} from '../../../server/security/attempt-limiter';
import type { SecurityMailer, SecurityNotice } from '../../../server/notifications/security-mailer';
import type { AuditLog, AuthAuditEntry } from '../../../server/security/audit-log';
import type {
  PwnedPasswordChecker,
  PwnedPasswordVerdict,
} from '../../../server/security/pwned-passwords';
import type { Timing } from './timing';
import type {
  AccountAdministration,
  AccountRepository,
  AccountSetupResult,
  AuthDependencies,
  AuthProvider,
  MfaRegistry,
  PasswordSignInResult,
  PseudoRegistry,
  RecoveryCodeConsumption,
  RequestContext,
  SetPseudoResult,
  SubjectHasher,
  TotpEnrollment,
  TotpFactor,
  VerifiedSession,
} from './ports';

/** Encodeur des fausses empreintes. */
const ENCODER = new TextEncoder();
/** Décodeur des fausses empreintes. */
const DECODER = new TextDecoder();

/**
 * Relit une fausse empreinte (« email:alice@exemple.test »).
 *
 * @param bytes - Empreinte produite par la fausse fonction de hachage.
 * @returns Le texte encodé.
 */
export function describeSubject(bytes: Uint8Array | null): string {
  return bytes === null ? 'null' : DECODER.decode(bytes);
}

/** Session vérifiée de test. */
export const TEST_SESSION: VerifiedSession = {
  userId: '0190f0f0-0000-7000-8000-000000000001',
  sessionId: '0190f0f0-0000-7000-8000-0000000000aa',
  authenticationMethods: [{ method: 'password', at: new Date('2026-12-01T09:00:00Z') }],
  assuranceLevel: 'aal1',
};

/** Facteur TOTP connu (enrôlé par notre parcours) des tests. */
export const KNOWN_FACTOR_ID = '0190f0f0-0000-7000-8000-0000000000f1';
/** Facteur TOTP vérifié inconnu du registre (enrôlé hors parcours). */
export const UNKNOWN_FACTOR_ID = '0190f0f0-0000-7000-8000-0000000000f2';
/** Facteur TOTP non vérifié (activation en cours ou abandonnée). */
export const PENDING_FACTOR_ID = '0190f0f0-0000-7000-8000-0000000000f3';
/** Email du compte de test, tel que lu par l'API admin. */
export const TEST_EMAIL = 'alice@exemple.test';
/** Saisie que la fausse fonction de hachage des codes de secours refuse. */
export const MALFORMED_RECOVERY_CODE = 'mal-forme';

/** Contexte de requête de test (heure du serveur fixe). */
export const TEST_CONTEXT: RequestContext = {
  clientIp: '203.0.113.7',
  siteUrl: 'https://lueur.example',
  now: new Date('2026-12-01T09:00:00Z'),
};

/** Réglages des doublures, modifiables par chaque test. */
export interface DoubleSettings {
  /** Sujets verrouillés : clé « action/nature/sujet décodé ». */
  locked: Set<string>;
  /** Sujets dont la prochaine tentative, permise, déclenche le verrou. */
  lockTriggered: Set<string>;
  /** Opération du compteur qui lève `AttemptLimiterError`, s'il y en a une. */
  limiterFailsOn: 'consume' | 'clear' | null;
  /** Résultat de la déconnexion. */
  signOutResult: boolean;
  /** Résultat de la connexion par mot de passe. */
  signInResult: PasswordSignInResult;
  /** Résultat des envois d'email. */
  emailResult: 'requested' | 'unavailable';
  /** Session de l'échange de code PKCE. */
  exchangedSession: VerifiedSession | null;
  /** Session courante. */
  currentSession: VerifiedSession | null;
  /** Fuseau des métadonnées d'inscription. */
  signUpTimezone: string | null;
  /** Résultat du changement de mot de passe. */
  updatePasswordResult: 'updated' | 'rejected' | 'reauthentication_required' | 'unavailable';
  /** Facteurs TOTP du compte (`null` : panne). */
  totpFactors: readonly TotpFactor[] | null;
  /** Facteurs vérifiés inconnus du registre (`null` : panne). */
  unknownFactors: readonly string[] | null;
  /** Résultat de la création d'un facteur. */
  enrollment: TotpEnrollment | null;
  /** Résultat de la vérification d'un code TOTP. */
  verifyTotpResult: 'verified' | 'rejected' | 'unavailable';
  /** Résultat du retrait d'un facteur par l'utilisateur. */
  unenrollResult: boolean;
  /** Résultat de la suppression d'un facteur par l'API admin. */
  deleteFactorResult: boolean;
  /** Email lu par l'API admin. */
  email: string | null;
  /** Résultat de l'enregistrement d'un enrôlement. */
  registerResult: boolean;
  /** Résultat de la consommation d'un code de secours. */
  consumeResult: RecoveryCodeConsumption;
  /** Codes de secours restants. */
  remainingCodes: number | null;
  /** Résultat de la réclamation d'un code TOTP (anti-rejeu). */
  claimResult: 'claimed' | 'replayed' | 'failed';
  /** Codes générés par la fausse fonction. */
  generatedCodes: string[];
  /** Résultat de la mise en place du compte. */
  setupResult: AccountSetupResult;
  /** Pseudo du compte. */
  pseudo: string | null;
  /** Résultat de `set_pseudo`. */
  setPseudoResult: SetPseudoResult;
  /** Verdict Have I Been Pwned. */
  pwnedVerdict: PwnedPasswordVerdict;
  /** Cookies d'appareil valides : jeton → identifiant de cookie, pour un email donné. */
  validDeviceCookies: Map<string, { cookieId: string; email: string }>;
}

/** Doublures assemblées et journal des appels. */
export interface AuthDoubles {
  /** Dépendances à passer au cas d'usage. */
  readonly dependencies: AuthDependencies;
  /** Réglages (modifiables avant l'appel). */
  readonly settings: DoubleSettings;
  /** Journal ordonné des appels, sous forme lisible. */
  readonly calls: string[];
  /** Entrées écrites dans le journal de sécurité. */
  readonly auditEntries: AuthAuditEntry[];
  /** Fournisseur d'authentification (fonctions espionnées). */
  readonly authProvider: Mocked<AuthProvider>;
  /** Profil et appareil (fonctions espionnées). */
  readonly accounts: Mocked<AccountRepository>;
  /** Choix du pseudo (fonction espionnée). */
  readonly pseudos: Mocked<PseudoRegistry>;
  /** Have I Been Pwned (fonction espionnée). */
  readonly pwnedPasswords: Mocked<PwnedPasswordChecker>;
  /** API admin (fonctions espionnées). */
  readonly administration: Mocked<AccountAdministration>;
  /** Registre MFA (fonctions espionnées). */
  readonly mfa: Mocked<MfaRegistry>;
  /** Emails envoyés : destinataire et événement. */
  readonly sentMails: { to: string; notice: SecurityNotice }[];
  /** Durées demandées à `timing.sleep`, dans l'ordre. */
  readonly sleeps: number[];
  /** Fait avancer l'horloge simulée (traitement « lent »). */
  readonly advanceClock: (milliseconds: number) => void;
}

/** Port dont chaque méthode est remplacée par une fonction espionnée de Vitest. */
export type Mocked<T> = {
  [K in keyof T]: T[K] extends (...args: infer Args) => infer Result
    ? Mock<(...args: Args) => Result>
    : T[K];
};

/**
 * Clé d'un sujet verrouillé.
 *
 * @param action - Opération.
 * @param kind - Nature du sujet.
 * @param subject - Sujet décodé (« email:… », « ip:… », « device-cookie:… »).
 * @returns La clé de `settings.locked`.
 */
export function lockKey(action: AttemptAction, kind: AttemptSubjectKind, subject: string): string {
  return `${action}/${kind}/${subject}`;
}

/**
 * Crée un jeu complet de doublures, réglées par défaut sur le cas nominal.
 *
 * @returns Doublures, réglages et journal.
 */
export function createAuthDoubles(): AuthDoubles {
  const calls: string[] = [];
  const auditEntries: AuthAuditEntry[] = [];
  const settings: DoubleSettings = {
    locked: new Set(),
    lockTriggered: new Set(),
    limiterFailsOn: null,
    signOutResult: true,
    signInResult: { outcome: 'signed_in', session: TEST_SESSION },
    emailResult: 'requested',
    exchangedSession: TEST_SESSION,
    currentSession: TEST_SESSION,
    signUpTimezone: 'Europe/Paris',
    updatePasswordResult: 'updated',
    setupResult: 'ready',
    pseudo: 'alice',
    setPseudoResult: 'set',
    pwnedVerdict: 'not_found',
    validDeviceCookies: new Map(),
    totpFactors: [],
    unknownFactors: [],
    enrollment: { factorId: PENDING_FACTOR_ID, qrCodeSvg: '<svg/>', secret: 'SECRET' },
    verifyTotpResult: 'verified',
    unenrollResult: true,
    deleteFactorResult: true,
    email: TEST_EMAIL,
    registerResult: true,
    consumeResult: { outcome: 'consumed', factorId: KNOWN_FACTOR_ID },
    remainingCodes: 10,
    claimResult: 'claimed',
    generatedCodes: Array.from({ length: 10 }, (_, index) => `CODE-${String(index)}`),
  };

  const limiter: AttemptLimiter = {
    consume(action, kind, subjectHash) {
      const subject = describeSubject(subjectHash);
      calls.push(`limiter.consume ${action}/${kind}/${subject}`);
      if (settings.limiterFailsOn === 'consume') {
        return Promise.reject(new AttemptLimiterError());
      }
      const key = lockKey(action, kind, subject);
      const locked = settings.locked.has(key);
      const triggers = !locked && settings.lockTriggered.has(key);
      return Promise.resolve({
        allowed: !locked,
        lockedUntil: locked || triggers ? new Date('2026-12-01T09:15:00Z') : null,
      });
    },
    clear(action, subjectHash) {
      calls.push(`limiter.clear ${action}/${describeSubject(subjectHash)}`);
      if (settings.limiterFailsOn === 'clear') {
        return Promise.reject(new AttemptLimiterError());
      }
      return Promise.resolve();
    },
  };

  const audit: AuditLog = {
    record(entry) {
      calls.push(`audit ${entry.event}`);
      auditEntries.push(entry);
      return Promise.resolve();
    },
  };

  const hasher: SubjectHasher = {
    hashAttemptSubject: (kind, value) => ENCODER.encode(`${kind}:${value}`),
    hashAuditIp: (ip) => ENCODER.encode(`audit-ip:${ip}`),
    issueDeviceCookie: (emailSubjectHash, nowSeconds) =>
      `cookie(${describeSubject(emailSubjectHash)}@${String(nowSeconds)})`,
    verifyDeviceCookie: (token, emailSubjectHash) => {
      calls.push('hasher.verifyDeviceCookie');
      const known = settings.validDeviceCookies.get(token);
      return known !== undefined && `email:${known.email}` === describeSubject(emailSubjectHash)
        ? { valid: true, cookieId: known.cookieId }
        : { valid: false };
    },
    generateMfaRecoveryCodes: () => {
      calls.push('hasher.generateMfaRecoveryCodes');
      return [...settings.generatedCodes];
    },
    hashTotpCode: (userId, code) =>
      typeof code === 'string' && /^\d{6}$/.test(code)
        ? ENCODER.encode(`totp:${userId}:${code}`)
        : null,
    // Fausse empreinte lisible ; la saisie MALFORMED_RECOVERY_CODE donne null.
    hashMfaRecoveryCode: (userId, input) =>
      input === MALFORMED_RECOVERY_CODE
        ? null
        : ENCODER.encode(`recovery:${userId}:${String(input)}`),
  };

  /**
   * Fonction espionnée qui note son nom dans le journal, puis renvoie le
   * résultat réglé dans `settings` au moment de l'appel.
   *
   * @param name - Nom de la méthode, tel qu'écrit dans le journal.
   * @param result - Lecture du résultat réglé.
   * @returns La fonction espionnée.
   */
  function tracked<F extends (...args: never[]) => Promise<unknown>>(
    name: string,
    result: () => Awaited<ReturnType<F>>,
  ): Mock<F> {
    const implementation = (() => {
      calls.push(name);
      return Promise.resolve(result());
    }) as unknown as F;
    return vi.fn(implementation);
  }

  const authProvider: Mocked<AuthProvider> = {
    signUp: tracked<AuthProvider['signUp']>('auth.signUp', () => settings.emailResult),
    signInWithPassword: tracked<AuthProvider['signInWithPassword']>(
      'auth.signInWithPassword',
      () => settings.signInResult,
    ),
    sendMagicLink: tracked<AuthProvider['sendMagicLink']>(
      'auth.sendMagicLink',
      () => settings.emailResult,
    ),
    sendPasswordReset: tracked<AuthProvider['sendPasswordReset']>(
      'auth.sendPasswordReset',
      () => settings.emailResult,
    ),
    exchangeCodeForSession: tracked<AuthProvider['exchangeCodeForSession']>(
      'auth.exchangeCodeForSession',
      () => settings.exchangedSession,
    ),
    getVerifiedSession: tracked<AuthProvider['getVerifiedSession']>(
      'auth.getVerifiedSession',
      () => settings.currentSession,
    ),
    getSignUpTimezone: tracked<AuthProvider['getSignUpTimezone']>(
      'auth.getSignUpTimezone',
      () => settings.signUpTimezone,
    ),
    updatePassword: tracked<AuthProvider['updatePassword']>(
      'auth.updatePassword',
      () => settings.updatePasswordResult,
    ),
    signOut: tracked<AuthProvider['signOut']>('auth.signOut', () => settings.signOutResult),
    listTotpFactors: tracked<AuthProvider['listTotpFactors']>(
      'auth.listTotpFactors',
      () => settings.totpFactors,
    ),
    enrollTotp: tracked<AuthProvider['enrollTotp']>('auth.enrollTotp', () => settings.enrollment),
    verifyTotp: tracked<AuthProvider['verifyTotp']>(
      'auth.verifyTotp',
      () => settings.verifyTotpResult,
    ),
    unenrollFactor: tracked<AuthProvider['unenrollFactor']>(
      'auth.unenrollFactor',
      () => settings.unenrollResult,
    ),
    refreshSession: tracked<AuthProvider['refreshSession']>(
      'auth.refreshSession',
      () => settings.currentSession,
    ),
  };

  const administration: Mocked<AccountAdministration> = {
    getEmail: tracked<AccountAdministration['getEmail']>('admin.getEmail', () => settings.email),
    deleteFactor: tracked<AccountAdministration['deleteFactor']>(
      'admin.deleteFactor',
      () => settings.deleteFactorResult,
    ),
  };

  const mfa: Mocked<MfaRegistry> = {
    registerEnrollment: tracked<MfaRegistry['registerEnrollment']>(
      'mfa.registerEnrollment',
      () => settings.registerResult,
    ),
    consumeRecoveryCode: tracked<MfaRegistry['consumeRecoveryCode']>(
      'mfa.consumeRecoveryCode',
      () => settings.consumeResult,
    ),
    unknownVerifiedFactors: tracked<MfaRegistry['unknownVerifiedFactors']>(
      'mfa.unknownVerifiedFactors',
      () => settings.unknownFactors,
    ),
    remainingRecoveryCodes: tracked<MfaRegistry['remainingRecoveryCodes']>(
      'mfa.remainingRecoveryCodes',
      () => settings.remainingCodes,
    ),
    claimTotpCode: tracked<MfaRegistry['claimTotpCode']>(
      'mfa.claimTotpCode',
      () => settings.claimResult,
    ),
  };

  const sentMails: { to: string; notice: SecurityNotice }[] = [];
  const mailer: SecurityMailer = {
    send(to, notice) {
      calls.push(`mail ${notice}`);
      sentMails.push({ to, notice });
      return Promise.resolve(true);
    },
  };

  const accounts: Mocked<AccountRepository> = {
    setUpSession: tracked<AccountRepository['setUpSession']>(
      'accounts.setUpSession',
      () => settings.setupResult,
    ),
    getPseudo: tracked<AccountRepository['getPseudo']>('accounts.getPseudo', () => settings.pseudo),
  };

  const pseudos: Mocked<PseudoRegistry> = {
    setPseudo: tracked<PseudoRegistry['setPseudo']>(
      'pseudos.setPseudo',
      () => settings.setPseudoResult,
    ),
  };

  const pwnedPasswords: Mocked<PwnedPasswordChecker> = {
    check: tracked<PwnedPasswordChecker['check']>('hibp.check', () => settings.pwnedVerdict),
  };

  // Horloge simulée : `sleep` avance l'horloge au lieu d'attendre (aucune
  // dépendance à l'heure réelle, aucun délai dans les tests).
  let clock = 0;
  const sleeps: number[] = [];
  const timing: Timing = {
    now: () => clock,
    sleep: (milliseconds) => {
      calls.push(`timing.sleep ${String(milliseconds)}`);
      sleeps.push(milliseconds);
      clock += milliseconds;
      return Promise.resolve();
    },
    reportFloorExceeded: () => {
      calls.push('timing.floorExceeded');
    },
  };

  return {
    dependencies: {
      authProvider,
      accounts,
      pseudos,
      limiter,
      audit,
      pwnedPasswords,
      hasher,
      timing,
      administration,
      mfa,
      mailer,
    },
    sleeps,
    advanceClock: (milliseconds: number) => {
      clock += milliseconds;
    },
    settings,
    calls,
    auditEntries,
    authProvider,
    accounts,
    pseudos,
    pwnedPasswords,
    administration,
    mfa,
    sentMails,
  };
}
