/**
 * Cas d'usage des réglages de sécurité (étape 3b-2) : changement du mot de
 * passe avec le mot de passe actuel, déconnexion de tous les appareils.
 *
 * Changement du mot de passe :
 * - le mot de passe actuel est vérifié par Supabase Auth
 *   (`require_current_password`) ; chaque essai est compté comme une
 *   tentative de connexion (IP et email du compte), AVANT l'appel : sinon les
 *   réglages ouvriraient un essai de mots de passe sans limite à qui tient une
 *   session ;
 * - limite connue de GoTrue (ADR 0010) : pour une session ouverte par lien
 *   magique ou code email, GoTrue ne vérifie pas le mot de passe actuel ;
 *   cette session prouve déjà l'accès à la boîte mail, qui permet de toute
 *   façon de réinitialiser le mot de passe ;
 * - le nouveau mot de passe est vérifié par Have I Been Pwned ;
 * - après le changement, toutes les AUTRES sessions sont fermées ; Supabase
 *   Auth envoie l'alerte « mot de passe changé ».
 *
 * `reserveSignInAttempts` est aussi utilisée par la réauthentification des
 * réglages des appareils (3d, `features/devices`).
 *
 * Déconnexion de tous les appareils : toutes les sessions sont fermées (y
 * compris la courante), l'événement est journalisé et le titulaire prévenu.
 *
 * Les deux opérations exigent l'étape MFA passée (`aal2`) si le compte l'a
 * activée : une action serveur est appelable sans la page qui la porte.
 */
import { passwordChangeInputSchema } from '@lueur/core';

import { reportTechnicalEvent } from '../../../server/observability/technical-events';
import { AttemptLimiterError } from '../../../server/security/attempt-limiter';
import { checkSecondFactor } from './mfa';
import type { AuthDependencies, RequestContext } from './ports';
import { sendSecurityAlert } from './security-alerts';

/**
 * Réserve une tentative de connexion par IP puis par email du compte, AVANT
 * de soumettre un mot de passe à Supabase Auth.
 *
 * Partagée par le changement du mot de passe (3b-2) et la réauthentification
 * des réglages (3d) : chaque mot de passe essayé depuis une session ouverte
 * est compté comme une connexion, sur les MÊMES compteurs. Pourquoi les
 * mêmes : un tiers qui tient une session ne doit pas gagner d'essais de mots
 * de passe en passant par les réglages plutôt que par la page de connexion.
 * Le verrou est journalisé (`sign_in_throttled`) au déclenchement seulement,
 * comme à la connexion.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête.
 * @param userId - Compte visé (cible de la ligne de journal).
 * @param emailSubject - Empreinte de l'email normalisé du compte (lu dans
 *   Supabase Auth, jamais dans la requête).
 * @returns `allowed`, ou `throttled` si l'IP ou le compte est verrouillé.
 * @throws {AttemptLimiterError} si le compteur est indisponible (l'appelant
 *   refuse alors l'opération : refus fermé).
 * @example
 * ```ts
 * if ((await reserveSignInAttempts(deps, context, userId, emailSubject)) === 'throttled') {
 *   return { outcome: 'throttled' };
 * }
 * ```
 */
export async function reserveSignInAttempts(
  dependencies: AuthDependencies,
  context: RequestContext,
  userId: string,
  emailSubject: Uint8Array,
): Promise<'allowed' | 'throttled'> {
  const { limiter, hasher, audit } = dependencies;
  for (const [kind, subjectHash] of [
    ['ip', hasher.hashAttemptSubject('ip', context.clientIp)],
    ['identifier', emailSubject],
  ] as const) {
    const { allowed, lockedUntil } = await limiter.consume('sign_in', kind, subjectHash);
    if (allowed && lockedUntil !== null) {
      await audit.record({
        event: 'sign_in_throttled',
        actorId: null,
        targetId: userId,
        ipHash: hasher.hashAuditIp(context.clientIp),
      });
    }
    if (!allowed) {
      return 'throttled';
    }
  }
  return 'allowed';
}

/** Résultat d'un changement de mot de passe. */
export type PasswordChangeOutcome =
  | { readonly outcome: 'updated'; readonly othersSignedOut: boolean }
  | { readonly outcome: 'invalid_input'; readonly message: string }
  | { readonly outcome: 'pwned_password' }
  /** Mot de passe actuel incorrect. */
  | { readonly outcome: 'rejected' }
  /** GoTrue exige une connexion plus récente. */
  | { readonly outcome: 'reauthentication_required' }
  /** Le compte a la MFA et la session ne l'a pas passée. */
  | { readonly outcome: 'mfa_required' }
  | { readonly outcome: 'throttled' }
  | { readonly outcome: 'not_signed_in' }
  | { readonly outcome: 'unavailable' };

/**
 * Change le mot de passe depuis les réglages.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP, heure du serveur.
 * @param request - Mot de passe actuel, nouveau mot de passe, confirmation.
 * @returns Le résultat.
 */
export async function changePassword(
  dependencies: AuthDependencies,
  context: RequestContext,
  request: {
    readonly currentPassword: unknown;
    readonly password: unknown;
    readonly confirmation: unknown;
  },
): Promise<PasswordChangeOutcome> {
  const session = await dependencies.authProvider.getVerifiedSession();
  if (session === null) {
    return { outcome: 'not_signed_in' };
  }
  const parsed = passwordChangeInputSchema.safeParse({
    currentPassword: request.currentPassword,
    password: request.password,
    confirmation: request.confirmation,
  });
  if (!parsed.success) {
    return {
      outcome: 'invalid_input',
      message: parsed.error.issues[0]?.message ?? 'Entrée invalide.',
    };
  }
  const secondFactor = await checkSecondFactor(dependencies, session);
  if (secondFactor !== 'satisfied') {
    return { outcome: secondFactor === 'mfa_required' ? 'mfa_required' : 'unavailable' };
  }
  const { limiter, hasher, audit } = dependencies;
  // L'email vient de Supabase Auth (jamais du formulaire), normalisé comme à
  // la connexion pour partager le même compteur.
  const email = await dependencies.administration.getEmail(session.userId);
  if (email === null) {
    return { outcome: 'unavailable' };
  }
  const emailSubject = hasher.hashAttemptSubject('email', email.trim().toLowerCase());
  const ipHash = hasher.hashAuditIp(context.clientIp);
  try {
    if (
      (await reserveSignInAttempts(dependencies, context, session.userId, emailSubject)) ===
      'throttled'
    ) {
      return { outcome: 'throttled' };
    }
    if ((await dependencies.pwnedPasswords.check(parsed.data.password)) === 'pwned') {
      return { outcome: 'pwned_password' };
    }
    const result = await dependencies.authProvider.updatePassword(
      parsed.data.password,
      parsed.data.currentPassword,
    );
    if (result === 'rejected') {
      await audit.record({
        event: 'sign_in_failed',
        actorId: null,
        targetId: session.userId,
        ipHash,
      });
      return { outcome: 'rejected' };
    }
    if (result !== 'updated') {
      return { outcome: result };
    }
  } catch (error) {
    if (error instanceof AttemptLimiterError) {
      return { outcome: 'unavailable' };
    }
    throw error;
  }
  // Le mot de passe est changé : l'effacement du compteur ne doit pas faire
  // sauter le journal ni la déconnexion des autres sessions (D1).
  try {
    await limiter.clear('sign_in', emailSubject);
  } catch (error) {
    if (!(error instanceof AttemptLimiterError)) {
      throw error;
    }
    reportTechnicalEvent('warn', 'attempt_limiter_unavailable');
  }
  await audit.record({
    event: 'password_changed',
    actorId: session.userId,
    targetId: session.userId,
    ipHash,
  });
  const othersSignedOut = await dependencies.authProvider.signOut('others');
  return { outcome: 'updated', othersSignedOut };
}

/** Résultat de la déconnexion de tous les appareils. */
export type SignOutEverywhereOutcome =
  | 'signed_out'
  | 'mfa_required'
  | 'not_signed_in'
  /** Supabase Auth n'a pas confirmé, ou l'état de la MFA est illisible. */
  | 'failed';

/**
 * Déconnecte toutes les sessions du compte, journalise et prévient le
 * titulaire par l'alerte `signed_out_everywhere`, plafonnée à 5 par 24 h
 * pour ce compte (`sendSecurityAlert`, ADR 0023, D1) : au-delà, la
 * déconnexion a lieu sans email.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête.
 * @returns Le résultat.
 * @throws Une erreur inattendue d'un port (API admin, compteur hors panne),
 *   propagée ; une panne du compteur des alertes n'empêche ni la
 *   déconnexion ni l'email (échec ouvert).
 */
export async function signOutEverywhere(
  dependencies: AuthDependencies,
  context: RequestContext,
): Promise<SignOutEverywhereOutcome> {
  const session = await dependencies.authProvider.getVerifiedSession();
  if (session === null) {
    return 'not_signed_in';
  }
  const secondFactor = await checkSecondFactor(dependencies, session);
  if (secondFactor !== 'satisfied') {
    return secondFactor === 'mfa_required' ? 'mfa_required' : 'failed';
  }
  // Adresse lue AVANT la déconnexion (l'API admin n'en dépend pas, mais on
  // garde un ordre simple : lire, agir, prévenir).
  const email = await dependencies.administration.getEmail(session.userId);
  const signedOut = await dependencies.authProvider.signOut('global');
  if (!signedOut) {
    return 'failed';
  }
  await dependencies.audit.record({
    event: 'sign_out',
    actorId: session.userId,
    targetId: session.userId,
    ipHash: dependencies.hasher.hashAuditIp(context.clientIp),
  });
  // Adresse lue avant la déconnexion, transmise telle quelle ; alerte
  // plafonnée par compte et par type (ADR 0023, D1).
  await sendSecurityAlert(dependencies, session.userId, 'signed_out_everywhere', email);
  return 'signed_out';
}
