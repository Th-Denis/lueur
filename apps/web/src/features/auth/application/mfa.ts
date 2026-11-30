/**
 * Cas d'usage de la MFA TOTP (étape 3b-2) : étape MFA de la connexion (code
 * TOTP ou code de secours), activation et retrait depuis les réglages.
 *
 * Décisions (ADR 0008 et 0010, Thibaut, 2026-11-29) :
 * - activer ou retirer la MFA exige une authentification de PREMIER facteur
 *   (mot de passe, lien magique, code email…) de moins de 10 minutes ; un
 *   code TOTP ne « rajeunit » pas la session (une session volée pourrait
 *   enrôler son propre TOTP) ;
 * - à l'activation, 10 codes de secours sont générés côté serveur, montrés
 *   une seule fois ; seules leurs empreintes (BLAKE2b à clé) vont en base ;
 * - utiliser un code de secours retire le TOTP (API admin), le journalise et
 *   prévient le titulaire par email : un titulaire qui a perdu son
 *   application ne reste pas bloqué, et un tiers qui aurait volé un code ne
 *   peut pas s'en servir sans que le titulaire le sache ;
 * - seuls les facteurs enrôlés par notre parcours sont reconnus : un facteur
 *   vérifié absent du registre (ajouté directement auprès de Supabase Auth par
 *   une session volée) est supprimé à la connexion (et avant une
 *   réauthentification des réglages des appareils, 3d), journalisé et signalé
 *   par email ; il ne peut donc ni protéger le compte ni en bloquer le
 *   titulaire ;
 * - chaque code (TOTP ou de secours) est compté par IP et par compte
 *   (`mfa_verify`), AVANT la vérification ; un code de secours et un code
 *   TOTP partagent le même budget ;
 * - un code TOTP n'est présenté qu'une fois à GoTrue (`claimTotpCode`) :
 *   GoTrue accepterait sinon deux fois le même code pendant sa fenêtre
 *   (constaté en e2e ; ASVS 4.0.3, exigence 2.8.4).
 */
import {
  recoveryCodeInputSchema,
  totpEnrollmentInputSchema,
  totpVerificationInputSchema,
} from '@lueur/core';

import { reportTechnicalEvent } from '../../../server/observability/technical-events';
import { AttemptLimiterError } from '../../../server/security/attempt-limiter';
import type { AuthDependencies, RequestContext, TotpEnrollment, VerifiedSession } from './ports';
import { sendSecurityAlert, type SecurityAlert } from './security-alerts';

/**
 * Méthodes de premier facteur reconnues pour la fraîcheur : même liste fermée
 * que `private.request_is_recently_authenticated()` en base (ADR 0008). `totp`
 * et `recovery` (lien de réinitialisation, déjà borné à part) en sont exclus.
 */
const FIRST_FACTOR_METHODS = new Set(['password', 'otp', 'magiclink', 'oauth', 'sso/saml']);

/** Fraîcheur exigée pour activer ou retirer la MFA : 10 minutes. */
export const FIRST_FACTOR_FRESHNESS_MS = 10 * 60 * 1000;

/**
 * Indique si la session a été authentifiée par un premier facteur il y a
 * moins de 10 minutes.
 *
 * @param session - Session vérifiée.
 * @param now - Heure du serveur.
 * @returns `true` si l'opération sensible est permise.
 */
export function hasRecentFirstFactor(session: VerifiedSession, now: Date): boolean {
  return hasRecentMethod(session, now, FIRST_FACTOR_METHODS);
}

/**
 * Indique si la session a été authentifiée, il y a moins de 10 minutes, par
 * l'une des méthodes données.
 *
 * @param session - Session vérifiée.
 * @param now - Heure du serveur.
 * @param methods - Méthodes acceptées (claim `amr`).
 * @returns `true` si l'une d'elles est assez récente.
 */
function hasRecentMethod(
  session: VerifiedSession,
  now: Date,
  methods: ReadonlySet<string>,
): boolean {
  return session.authenticationMethods.some(
    (entry) =>
      methods.has(entry.method) &&
      now.getTime() - entry.at.getTime() <= FIRST_FACTOR_FRESHNESS_MS &&
      // Une date nettement dans le futur n'est pas une preuve ; 60 s d'avance
      // sont tolérées (horloges de GoTrue et du serveur web légèrement décalées).
      entry.at.getTime() <= now.getTime() + 60_000,
  );
}

/**
 * Méthodes qui permettent d'utiliser un code de secours : un premier facteur,
 * ou un lien de réinitialisation du mot de passe (`recovery`), qui prouve
 * l'accès à la boîte mail comme un lien magique. Sans `recovery`, un
 * titulaire qui a perdu à la fois son mot de passe et son application ne
 * pourrait jamais revenir.
 */
const RECOVERY_CODE_METHODS = new Set([...FIRST_FACTOR_METHODS, 'recovery']);

/** État de la MFA d'un compte, du point de vue de notre parcours. */
export interface MfaState {
  /** Facteur TOTP enrôlé par notre parcours (vérifié), ou `null`. */
  readonly knownFactorId: string | null;
  /** Facteurs vérifiés inconnus du registre. */
  readonly unknownFactorIds: readonly string[];
  /** Facteurs TOTP non vérifiés (activations abandonnées). */
  readonly unverifiedFactorIds: readonly string[];
}

/**
 * Lit l'état de la MFA du compte de la session.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param session - Session vérifiée.
 * @returns L'état, ou `null` si Supabase Auth ou le registre est indisponible.
 */
export async function readMfaState(
  dependencies: AuthDependencies,
  session: VerifiedSession,
): Promise<MfaState | null> {
  const factors = await dependencies.authProvider.listTotpFactors();
  if (factors === null) {
    return null;
  }
  const verified = factors.filter((factor) => factor.verified).map((factor) => factor.id);
  const unverifiedFactorIds = factors.filter((factor) => !factor.verified).map((f) => f.id);
  if (verified.length === 0) {
    return { knownFactorId: null, unknownFactorIds: [], unverifiedFactorIds };
  }
  const unknown = await dependencies.mfa.unknownVerifiedFactors(session.userId);
  if (unknown === null) {
    return null;
  }
  const unknownFactorIds = verified.filter((id) => unknown.includes(id));
  const knownFactorId = verified.find((id) => !unknown.includes(id)) ?? null;
  return { knownFactorId, unknownFactorIds, unverifiedFactorIds };
}

/**
 * Supprime les facteurs vérifiés inconnus du registre, les journalise
 * (`mfa_factor_removed`, un par facteur) et prévient le titulaire (un seul
 * email `unknown_mfa_factor_removed`).
 *
 * Appelée à la connexion (`evaluateMfaGate`), au début d'une activation de la
 * MFA et avant une réauthentification des réglages des appareils (3d, ADR
 * 0012, relecture N1). Pourquoi avant la réauthentification : la base exige le
 * TOTP dès qu'un facteur VÉRIFIÉ existe ; un facteur enrôlé par une session
 * volée empêcherait sinon le titulaire de déconnecter l'appareil volé.
 *
 * S'arrête au premier échec : les facteurs suivants ne sont pas tentés, mais
 * l'email part dès qu'un facteur a été retiré.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête.
 * @param session - Session vérifiée.
 * @param factorIds - Facteurs à supprimer (`MfaState.unknownFactorIds`).
 * @returns `true` si tous les facteurs ont été retirés (ou s'il n'y en avait
 *   aucun), `false` si une suppression a échoué (l'appelant refuse alors
 *   l'opération : refus fermé).
 * @example
 * ```ts
 * if (!(await removeUnknownFactors(deps, context, session, state.unknownFactorIds))) {
 *   return { outcome: 'unavailable' };
 * }
 * ```
 */
export async function removeUnknownFactors(
  dependencies: AuthDependencies,
  context: RequestContext,
  session: VerifiedSession,
  factorIds: readonly string[],
): Promise<boolean> {
  if (factorIds.length === 0) {
    return true;
  }
  const ipHash = dependencies.hasher.hashAuditIp(context.clientIp);
  let removed = 0;
  let complete = true;
  for (const factorId of factorIds) {
    if (!(await dependencies.administration.deleteFactor(session.userId, factorId))) {
      complete = false;
      break;
    }
    removed += 1;
    await dependencies.audit.record({
      event: 'mfa_factor_removed',
      actorId: null,
      targetId: session.userId,
      ipHash,
    });
  }
  // Prévenu dès qu'un facteur a été retiré, même si un autre a résisté.
  if (removed > 0) {
    await notify(dependencies, session.userId, 'unknown_mfa_factor_removed');
  }
  return complete;
}

/** Exigence du second facteur pour une opération des réglages. */
export type SecondFactorCheck = 'satisfied' | 'mfa_required' | 'unavailable';

/**
 * Vérifie qu'une session a passé l'étape MFA si le compte l'a activée.
 *
 * Pourquoi dans les cas d'usage et pas seulement dans les gardes de pages :
 * une action serveur reste appelable par POST sans afficher la page ; sans ce
 * contrôle, qui connaît le mot de passe mais pas le TOTP pourrait agir depuis
 * les réglages (relecture du test-writer, D3).
 *
 * @param dependencies - Ports d'infrastructure.
 * @param session - Session vérifiée.
 * @returns `satisfied` si la session est `aal2` ou si aucun facteur connu n'existe.
 */
export async function checkSecondFactor(
  dependencies: AuthDependencies,
  session: VerifiedSession,
): Promise<SecondFactorCheck> {
  if (session.assuranceLevel === 'aal2') {
    return 'satisfied';
  }
  const state = await readMfaState(dependencies, session);
  if (state === null) {
    return 'unavailable';
  }
  return state.knownFactorId === null ? 'satisfied' : 'mfa_required';
}

/**
 * Envoie un email de sécurité au titulaire (adresse lue dans Supabase Auth),
 * par le point d'envoi unique et plafonné `sendSecurityAlert` (ADR 0023, D1).
 *
 * @param dependencies - Ports d'infrastructure.
 * @param userId - Compte à prévenir.
 * @param notice - Événement.
 * @returns Une promesse résolue une fois l'envoi tenté ou écarté.
 * @throws Une erreur inattendue de l'API admin ou du compteur hors panne,
 *   propagée (voir `sendSecurityAlert`).
 */
async function notify(
  dependencies: AuthDependencies,
  userId: string,
  notice: SecurityAlert,
): Promise<void> {
  // Point d'envoi unique, plafonné par compte et par type (ADR 0023, D1).
  await sendSecurityAlert(dependencies, userId, notice);
}

/** Décision de l'étape MFA après un premier facteur. */
export type MfaGateOutcome = 'not_required' | 'required' | 'unavailable';

/**
 * Décide si la session doit passer l'étape MFA, après avoir retiré les
 * facteurs inconnus (connexion par mot de passe ou par lien email).
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête.
 * @param session - Session tout juste ouverte.
 * @returns `required` si un facteur connu existe et que la session est `aal1`.
 */
export async function evaluateMfaGate(
  dependencies: AuthDependencies,
  context: RequestContext,
  session: VerifiedSession,
): Promise<MfaGateOutcome> {
  const state = await readMfaState(dependencies, session);
  if (state === null) {
    return 'unavailable';
  }
  if (!(await removeUnknownFactors(dependencies, context, session, state.unknownFactorIds))) {
    return 'unavailable';
  }
  return state.knownFactorId !== null && session.assuranceLevel !== 'aal2'
    ? 'required'
    : 'not_required';
}

/**
 * Réserve une tentative de code MFA (`mfa_verify`) pour l'IP puis pour le
 * compte, AVANT toute vérification du code.
 *
 * Partagée par l'étape MFA de la connexion, l'activation de la MFA et la
 * réauthentification des réglages des appareils (3d, ADR 0012) : un code TOTP
 * et un code de secours, d'où qu'ils viennent, consomment le MÊME budget, pour
 * qu'aucun parcours n'ouvre d'essais supplémentaires. Le verrou est journalisé
 * (`sign_in_throttled`) au déclenchement seulement.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête.
 * @param session - Session vérifiée (le compteur du compte porte sur son
 *   identifiant, jamais sur une donnée de la requête).
 * @returns `true` si la tentative est permise, `false` si l'IP ou le compte
 *   est verrouillé.
 * @throws {AttemptLimiterError} si le compteur est indisponible (l'appelant
 *   refuse alors l'opération : refus fermé).
 * @example
 * ```ts
 * if (!(await reserveMfaAttempt(deps, context, session))) {
 *   return { outcome: 'throttled' };
 * }
 * ```
 */
export async function reserveMfaAttempt(
  dependencies: AuthDependencies,
  context: RequestContext,
  session: VerifiedSession,
): Promise<boolean> {
  const { limiter, hasher, audit } = dependencies;
  const ipHash = hasher.hashAuditIp(context.clientIp);
  const subjects = [
    ['ip', hasher.hashAttemptSubject('ip', context.clientIp)],
    ['identifier', hasher.hashAttemptSubject('account', session.userId)],
  ] as const;
  for (const [kind, subjectHash] of subjects) {
    const { allowed, lockedUntil } = await limiter.consume('mfa_verify', kind, subjectHash);
    if (allowed && lockedUntil !== null) {
      // Journalisé au déclenchement seulement (comme la connexion).
      await audit.record({
        event: 'sign_in_throttled',
        actorId: null,
        targetId: session.userId,
        ipHash,
      });
    }
    if (!allowed) {
      return false;
    }
  }
  return true;
}

/**
 * Réclame un code TOTP avant de le transmettre à GoTrue (anti-rejeu).
 *
 * Pourquoi : GoTrue accepterait deux fois le même code pendant sa fenêtre
 * (ASVS 4.0.3, 2.8.4). Seule une empreinte à clé du code est enregistrée,
 * jamais le code. À appeler APRÈS `reserveMfaAttempt`, pour qu'un code rejoué
 * consomme quand même un essai. Utilisée aussi par la réauthentification des
 * réglages des appareils (3d), avant l'ouverture de la session de preuve.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param session - Session vérifiée.
 * @param code - Code à 6 chiffres, validé par Zod.
 * @returns `claimed` si le code peut être vérifié, `replayed` s'il a déjà été
 *   présenté (même faux ; l'appelant le refuse comme un code faux, sans
 *   appeler GoTrue), `failed` si le registre est indisponible (refus fermé).
 * @example
 * ```ts
 * const claim = await claimTotpCode(deps, session, code);
 * if (claim === 'failed') return { outcome: 'unavailable' };
 * if (claim === 'replayed') return { outcome: 'rejected' };
 * ```
 */
export async function claimTotpCode(
  dependencies: AuthDependencies,
  session: VerifiedSession,
  code: string,
): Promise<'claimed' | 'replayed' | 'failed'> {
  const codeHash = dependencies.hasher.hashTotpCode(session.userId, code);
  // Cas impossible après la validation Zod (6 chiffres) ; s'il survenait, le
  // code est refusé comme un code faux plutôt que transmis à GoTrue.
  if (codeHash === null) {
    return 'replayed';
  }
  return dependencies.mfa.claimTotpCode(session.userId, codeHash);
}

/**
 * Efface le compteur `mfa_verify` du compte après un code accepté (étape MFA,
 * activation, ou preuve de réauthentification enregistrée en 3d).
 *
 * Seul le compteur du compte est effacé ; celui de l'IP n'est pas touché et
 * expire de lui-même.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param session - Session vérifiée.
 * @returns Une promesse résolue une fois l'effacement tenté ; une panne du
 *   compteur est seulement signalée (`attempt_limiter_unavailable`).
 * @throws Toute erreur autre que `AttemptLimiterError` est propagée sans
 *   détail.
 * @example
 * ```ts
 * await clearMfaAttempts(deps, session);
 * ```
 */
export async function clearMfaAttempts(
  dependencies: AuthDependencies,
  session: VerifiedSession,
): Promise<void> {
  // Sans effet sur la sécurité si l'effacement échoue (le compteur expire de
  // lui-même) : l'opération, déjà faite, ne doit pas être annoncée en échec
  // (relecture du test-writer, D2 : codes de secours jamais montrés).
  try {
    await dependencies.limiter.clear(
      'mfa_verify',
      dependencies.hasher.hashAttemptSubject('account', session.userId),
    );
  } catch (error) {
    if (!(error instanceof AttemptLimiterError)) {
      throw error;
    }
    reportTechnicalEvent('warn', 'attempt_limiter_unavailable');
  }
}

/** Résultat d'un code saisi à l'étape MFA de la connexion. */
export type MfaSignInOutcome =
  /** Code accepté : la session est `aal2`. */
  | { readonly outcome: 'verified'; readonly needsPseudo: boolean }
  /** Code de secours accepté : le TOTP a été retiré, la session reste `aal1`. */
  | { readonly outcome: 'recovered' }
  /** Aucun facteur connu : l'étape MFA n'a pas lieu d'être. */
  | { readonly outcome: 'not_required' }
  | { readonly outcome: 'invalid_input' }
  | { readonly outcome: 'rejected' }
  | { readonly outcome: 'throttled' }
  /** Session absente, ou trop ancienne pour un code de secours. */
  | { readonly outcome: 'not_signed_in' }
  | { readonly outcome: 'unavailable' };

/**
 * Vérifie un code TOTP à l'étape MFA de la connexion.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP, heure du serveur.
 * @param request - Code saisi.
 * @returns Le résultat.
 */
export async function verifyTotpAtSignIn(
  dependencies: AuthDependencies,
  context: RequestContext,
  request: { readonly code: unknown },
): Promise<MfaSignInOutcome> {
  const session = await dependencies.authProvider.getVerifiedSession();
  if (session === null) {
    return { outcome: 'not_signed_in' };
  }
  const parsed = totpVerificationInputSchema.safeParse({ code: request.code });
  if (!parsed.success) {
    return { outcome: 'invalid_input' };
  }
  try {
    const state = await readMfaState(dependencies, session);
    if (state === null) {
      return { outcome: 'unavailable' };
    }
    if (state.knownFactorId === null || session.assuranceLevel === 'aal2') {
      return { outcome: 'not_required' };
    }
    if (!(await reserveMfaAttempt(dependencies, context, session))) {
      return { outcome: 'throttled' };
    }
    const claim = await claimTotpCode(dependencies, session, parsed.data.code);
    if (claim === 'failed') {
      return { outcome: 'unavailable' };
    }
    // Code rejoué : refusé comme un code faux, sans appel à GoTrue.
    const result =
      claim === 'replayed'
        ? 'rejected'
        : await dependencies.authProvider.verifyTotp(state.knownFactorId, parsed.data.code);
    if (result === 'rejected') {
      await dependencies.audit.record({
        event: 'sign_in_failed',
        actorId: null,
        targetId: session.userId,
        ipHash: dependencies.hasher.hashAuditIp(context.clientIp),
      });
      return { outcome: 'rejected' };
    }
    if (result === 'unavailable') {
      return { outcome: 'unavailable' };
    }
    await clearMfaAttempts(dependencies, session);
    return {
      outcome: 'verified',
      needsPseudo: (await dependencies.accounts.getPseudo(session.userId)) === null,
    };
  } catch (error) {
    if (error instanceof AttemptLimiterError) {
      // Refus fermé : sans compteur, pas de vérification.
      return { outcome: 'unavailable' };
    }
    throw error;
  }
}

/**
 * Utilise un code de secours à l'étape MFA de la connexion : le code est
 * consommé, le TOTP retiré, l'événement journalisé et le titulaire prévenu.
 *
 * Pourquoi exiger un premier facteur de moins de 10 minutes : l'usage d'un
 * code est destructeur (il retire la MFA) ; il doit suivre de près la
 * connexion qu'il complète.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP, heure du serveur.
 * @param request - Code de secours saisi.
 * @returns Le résultat.
 */
export async function redeemRecoveryCodeAtSignIn(
  dependencies: AuthDependencies,
  context: RequestContext,
  request: { readonly code: unknown },
): Promise<MfaSignInOutcome> {
  const session = await dependencies.authProvider.getVerifiedSession();
  if (session === null || !hasRecentMethod(session, context.now, RECOVERY_CODE_METHODS)) {
    return { outcome: 'not_signed_in' };
  }
  const parsed = recoveryCodeInputSchema.safeParse({ code: request.code });
  if (!parsed.success) {
    return { outcome: 'invalid_input' };
  }
  const ipHash = dependencies.hasher.hashAuditIp(context.clientIp);
  try {
    const state = await readMfaState(dependencies, session);
    if (state === null) {
      return { outcome: 'unavailable' };
    }
    if (state.knownFactorId === null || session.assuranceLevel === 'aal2') {
      return { outcome: 'not_required' };
    }
    if (!(await reserveMfaAttempt(dependencies, context, session))) {
      return { outcome: 'throttled' };
    }
    // Une saisie mal formée compte comme un code faux (tentative déjà réservée).
    const codeHash = dependencies.hasher.hashMfaRecoveryCode(session.userId, parsed.data.code);
    const consumption =
      codeHash === null
        ? ({ outcome: 'not_found' } as const)
        : await dependencies.mfa.consumeRecoveryCode(session.userId, codeHash);
    if (consumption.outcome === 'failed') {
      return { outcome: 'unavailable' };
    }
    if (consumption.outcome === 'not_found') {
      await dependencies.audit.record({
        event: 'sign_in_failed',
        actorId: null,
        targetId: session.userId,
        ipHash,
      });
      return { outcome: 'rejected' };
    }
    // Le code est consommé (et journalisé par la base, `mfa_recovery_code_used`).
    // Si le retrait du facteur échoue ici, ce code est perdu : le titulaire
    // réessaie avec un autre (risque accepté, ADR 0010).
    if (!(await dependencies.administration.deleteFactor(session.userId, consumption.factorId))) {
      return { outcome: 'unavailable' };
    }
    await dependencies.audit.record({
      event: 'mfa_factor_removed',
      actorId: session.userId,
      targetId: session.userId,
      ipHash,
    });
    await notify(dependencies, session.userId, 'mfa_recovery_code_used');
    await clearMfaAttempts(dependencies, session);
    // Claims recalculés : le compte n'a plus de facteur.
    await dependencies.authProvider.refreshSession();
    return { outcome: 'recovered' };
  } catch (error) {
    if (error instanceof AttemptLimiterError) {
      return { outcome: 'unavailable' };
    }
    throw error;
  }
}

/** Résultat du début d'une activation de la MFA. */
export type StartTotpEnrollmentOutcome =
  | { readonly outcome: 'started'; readonly enrollment: TotpEnrollment }
  | { readonly outcome: 'already_enabled' }
  /** Premier facteur trop ancien : se reconnecter puis réessayer. */
  | { readonly outcome: 'reauthentication_required' }
  | { readonly outcome: 'not_signed_in' }
  | { readonly outcome: 'unavailable' };

/**
 * Commence l'activation de la MFA : nettoie les activations abandonnées et
 * les facteurs inconnus, puis crée un facteur TOTP non vérifié.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP, heure du serveur.
 * @returns Le QR code et le secret à afficher, ou la raison du refus.
 */
export async function startTotpEnrollment(
  dependencies: AuthDependencies,
  context: RequestContext,
): Promise<StartTotpEnrollmentOutcome> {
  const session = await dependencies.authProvider.getVerifiedSession();
  if (session === null) {
    return { outcome: 'not_signed_in' };
  }
  if (!hasRecentFirstFactor(session, context.now)) {
    return { outcome: 'reauthentication_required' };
  }
  const state = await readMfaState(dependencies, session);
  if (state === null) {
    return { outcome: 'unavailable' };
  }
  if (state.knownFactorId !== null) {
    return { outcome: 'already_enabled' };
  }
  // Un facteur vérifié inconnu ferait exiger `aal2` par GoTrue pour enrôler.
  if (!(await removeUnknownFactors(dependencies, context, session, state.unknownFactorIds))) {
    return { outcome: 'unavailable' };
  }
  // Activations abandonnées : retirées (GoTrue le permet en aal1 pour un
  // facteur non vérifié), pour ne pas atteindre la limite de facteurs.
  for (const factorId of state.unverifiedFactorIds) {
    if (!(await dependencies.authProvider.unenrollFactor(factorId))) {
      return { outcome: 'unavailable' };
    }
  }
  const enrollment = await dependencies.authProvider.enrollTotp();
  return enrollment === null ? { outcome: 'unavailable' } : { outcome: 'started', enrollment };
}

/** Résultat de la confirmation d'une activation. */
export type ConfirmTotpEnrollmentOutcome =
  /** MFA active ; codes de secours à montrer UNE seule fois. */
  | { readonly outcome: 'enabled'; readonly recoveryCodes: readonly string[] }
  | { readonly outcome: 'invalid_input' }
  | { readonly outcome: 'rejected' }
  /** Facteur inconnu, déjà vérifié ou d'un autre compte : recommencer. */
  | { readonly outcome: 'expired' }
  | { readonly outcome: 'throttled' }
  | { readonly outcome: 'reauthentication_required' }
  | { readonly outcome: 'not_signed_in' }
  | { readonly outcome: 'unavailable' };

/**
 * Confirme l'activation de la MFA par un premier code de l'application, puis
 * génère et enregistre les codes de secours.
 *
 * Si l'enregistrement des codes échoue, le facteur tout juste vérifié est
 * retiré : un TOTP sans codes de secours ne serait pas reconnu par notre
 * parcours (il serait supprimé à la connexion suivante).
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP, heure du serveur.
 * @param request - Facteur en cours d'activation et code saisi.
 * @returns Les codes de secours, ou la raison du refus.
 */
export async function confirmTotpEnrollment(
  dependencies: AuthDependencies,
  context: RequestContext,
  request: { readonly factorId: unknown; readonly code: unknown },
): Promise<ConfirmTotpEnrollmentOutcome> {
  const session = await dependencies.authProvider.getVerifiedSession();
  if (session === null) {
    return { outcome: 'not_signed_in' };
  }
  if (!hasRecentFirstFactor(session, context.now)) {
    return { outcome: 'reauthentication_required' };
  }
  const parsed = totpEnrollmentInputSchema.safeParse({
    factorId: request.factorId,
    code: request.code,
  });
  if (!parsed.success) {
    return { outcome: 'invalid_input' };
  }
  const { factorId, code } = parsed.data;
  try {
    const state = await readMfaState(dependencies, session);
    if (state === null) {
      return { outcome: 'unavailable' };
    }
    // L'identifiant vient du formulaire : il doit désigner un facteur NON
    // vérifié du compte de la session. Et le compte ne doit pas déjà avoir un
    // facteur connu : `register_mfa_enrollment` remplacerait l'enrôlement
    // précédent sans le dire (défense en profondeur, relecture 3b-2, N3 ; GoTrue
    // exige de plus `aal2` pour enrôler quand un facteur vérifié existe).
    if (state.knownFactorId !== null || !state.unverifiedFactorIds.includes(factorId)) {
      return { outcome: 'expired' };
    }
    if (!(await reserveMfaAttempt(dependencies, context, session))) {
      return { outcome: 'throttled' };
    }
    const claim = await claimTotpCode(dependencies, session, code);
    if (claim === 'failed') {
      return { outcome: 'unavailable' };
    }
    const result =
      claim === 'replayed'
        ? 'rejected'
        : await dependencies.authProvider.verifyTotp(factorId, code);
    if (result !== 'verified') {
      return { outcome: result };
    }
    const recoveryCodes = dependencies.hasher.generateMfaRecoveryCodes();
    const codeHashes = recoveryCodes.map((recoveryCode) =>
      dependencies.hasher.hashMfaRecoveryCode(session.userId, recoveryCode),
    );
    const registered =
      codeHashes.every((hash) => hash !== null) &&
      (await dependencies.mfa.registerEnrollment(session.userId, factorId, codeHashes));
    if (!registered) {
      // La session est `aal2` : GoTrue accepte de retirer le facteur vérifié.
      // S'il refuse, le facteur reste hors registre et sera supprimé à la
      // connexion suivante (avec l'email « facteur inconnu retiré »).
      if (!(await dependencies.authProvider.unenrollFactor(factorId))) {
        reportTechnicalEvent('error', 'mfa_registry_unavailable');
      }
      return { outcome: 'unavailable' };
    }
    await clearMfaAttempts(dependencies, session);
    return { outcome: 'enabled', recoveryCodes };
  } catch (error) {
    if (error instanceof AttemptLimiterError) {
      return { outcome: 'unavailable' };
    }
    throw error;
  }
}

/** Résultat du retrait de la MFA. */
export type DisableTotpOutcome =
  | { readonly outcome: 'disabled' }
  | { readonly outcome: 'not_enabled' }
  /** Premier facteur trop ancien, ou session non `aal2`. */
  | { readonly outcome: 'reauthentication_required' }
  | { readonly outcome: 'not_signed_in' }
  | { readonly outcome: 'unavailable' };

/**
 * Retire la MFA depuis les réglages (session `aal2` et premier facteur de
 * moins de 10 minutes). Les codes de secours disparaissent avec le facteur
 * (clé étrangère en cascade) ; Supabase Auth envoie l'alerte de retrait.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP, heure du serveur.
 * @returns Le résultat.
 */
export async function disableTotp(
  dependencies: AuthDependencies,
  context: RequestContext,
): Promise<DisableTotpOutcome> {
  const session = await dependencies.authProvider.getVerifiedSession();
  if (session === null) {
    return { outcome: 'not_signed_in' };
  }
  if (session.assuranceLevel !== 'aal2' || !hasRecentFirstFactor(session, context.now)) {
    return { outcome: 'reauthentication_required' };
  }
  const state = await readMfaState(dependencies, session);
  if (state === null) {
    return { outcome: 'unavailable' };
  }
  if (state.knownFactorId === null) {
    return { outcome: 'not_enabled' };
  }
  if (!(await dependencies.authProvider.unenrollFactor(state.knownFactorId))) {
    return { outcome: 'unavailable' };
  }
  await dependencies.audit.record({
    event: 'mfa_factor_removed',
    actorId: session.userId,
    targetId: session.userId,
    ipHash: dependencies.hasher.hashAuditIp(context.clientIp),
  });
  // GoTrue a ramené les sessions en aal1 : claims recalculés.
  await dependencies.authProvider.refreshSession();
  return { outcome: 'disabled' };
}
