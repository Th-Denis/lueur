/**
 * Cas d'usage liés à une session déjà ouverte : retour d'un lien reçu par
 * email (confirmation, lien magique, réinitialisation), nouveau mot de passe
 * après réinitialisation, choix du pseudo, déconnexion.
 *
 * Règle commune (ADR 0008, N3) : l'identité vient UNIQUEMENT de la session
 * vérifiée côté serveur (JWT dont la signature et l'expiration sont
 * contrôlées), jamais d'un champ du formulaire.
 */
import {
  DEFAULT_TIMEZONE,
  passwordResetInputSchema,
  pseudoInputSchema,
  timezoneSchema,
} from '@lueur/core';

import { AttemptLimiterError } from '../../../server/security/attempt-limiter';
import { checkSecondFactor, evaluateMfaGate, readMfaState } from './mfa';
import type { AuthDependencies, RequestContext, VerifiedSession } from './ports';

/**
 * Pages autorisées après un lien reçu par email.
 * Pourquoi une liste fermée : `next` vient de l'URL, donc du client ; sans
 * liste, le lien servirait de redirection ouverte vers un site tiers.
 *
 * - `/espace` : destination par défaut d'une connexion par lien magique ;
 * - `/mot-de-passe/nouveau` : lien de réinitialisation du mot de passe ;
 * - `/bienvenue/reprise` : lien de reprise d'une inscription abandonnée
 *   (3c-2, ADR 0011). La page n'efface rien à l'ouverture : la reprise est
 *   une action serveur déclenchée par un bouton.
 */
const ALLOWED_NEXT_PAGES = new Set(['/espace', '/mot-de-passe/nouveau', '/bienvenue/reprise']);

/** Page par défaut après une connexion. */
export const DEFAULT_NEXT_PAGE = '/espace';

/** Page de l'étape MFA de la connexion. */
export const MFA_PAGE = '/connexion/verification';

/**
 * Adresse de l'étape MFA, avec la page à ouvrir ensuite (liste fermée).
 *
 * @param next - Page demandée après la connexion.
 * @returns Par exemple « /connexion/verification?next=%2Fmot-de-passe%2Fnouveau ».
 */
export function mfaPageFor(next: string): string {
  const page = resolveNextPage(next);
  return page === DEFAULT_NEXT_PAGE ? MFA_PAGE : `${MFA_PAGE}?next=${encodeURIComponent(page)}`;
}

/**
 * Durée pendant laquelle une session ouverte par un lien de réinitialisation
 * permet de choisir un nouveau mot de passe : 10 minutes, comme la fraîcheur
 * exigée pour les opérations sensibles (ADR 0008).
 */
export const RECOVERY_WINDOW_MS = 10 * 60 * 1000;

/**
 * Renvoie la page de destination autorisée correspondant à `next`.
 *
 * @param next - Valeur du paramètre `next`, ou `null`.
 * @returns Une page de la liste fermée.
 */
export function resolveNextPage(next: string | null): string {
  return next !== null && ALLOWED_NEXT_PAGES.has(next) ? next : DEFAULT_NEXT_PAGE;
}

/** Résultat du retour d'un lien reçu par email. */
export type EmailCallbackOutcome =
  | { readonly outcome: 'signed_in'; readonly redirectTo: string }
  | { readonly outcome: 'invalid_link' }
  | { readonly outcome: 'device_limit_reached' }
  | { readonly outcome: 'unavailable' };

/**
 * Traite le retour d'un lien reçu par email (flux PKCE).
 *
 * Pourquoi PKCE : le lien ne suffit pas, il faut aussi le vérificateur gardé
 * dans un cookie du navigateur qui a fait la demande ; un lien intercepté
 * (boîte mail compromise, journal d'un proxy) ne s'ouvre pas ailleurs.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param request - Code PKCE, page demandée, nom de l'appareil.
 * @returns La page où rediriger, ou la raison de l'échec.
 */
export async function completeEmailCallback(
  dependencies: AuthDependencies,
  context: RequestContext,
  request: {
    readonly code: string | null;
    readonly next: string | null;
    readonly deviceName: string;
  },
): Promise<EmailCallbackOutcome> {
  if (request.code === null || request.code.length === 0 || request.code.length > 512) {
    return { outcome: 'invalid_link' };
  }
  const session = await dependencies.authProvider.exchangeCodeForSession(request.code);
  if (session === null) {
    return { outcome: 'invalid_link' };
  }

  // Fuseau : celui enregistré à l'inscription, revalidé (métadonnées
  // modifiables par l'utilisateur), sinon le fuseau par défaut.
  const timezone = timezoneSchema.parse(
    (await dependencies.authProvider.getSignUpTimezone()) ?? DEFAULT_TIMEZONE,
  );
  const setup = await dependencies.accounts.setUpSession({
    session,
    timezone,
    deviceName: request.deviceName,
  });
  if (setup !== 'ready') {
    await dependencies.authProvider.signOut('local');
    return { outcome: setup === 'device_limit_reached' ? 'device_limit_reached' : 'unavailable' };
  }

  const next = resolveNextPage(request.next);
  // Étape MFA (3b-2) : un lien reçu par email ne contourne pas le second
  // facteur ; refus fermé si l'état de la MFA est inconnu.
  const gate = await evaluateMfaGate(dependencies, context, session);
  if (gate === 'unavailable') {
    await dependencies.authProvider.signOut('local');
    return { outcome: 'unavailable' };
  }
  if (gate === 'required') {
    return { outcome: 'signed_in', redirectTo: mfaPageFor(next) };
  }
  if (
    next === DEFAULT_NEXT_PAGE &&
    (await dependencies.accounts.getPseudo(session.userId)) === null
  ) {
    return { outcome: 'signed_in', redirectTo: '/bienvenue' };
  }
  return { outcome: 'signed_in', redirectTo: next };
}

/**
 * Indique si la session a été ouverte par un lien de réinitialisation il y a
 * moins de 10 minutes.
 *
 * @param session - Session vérifiée.
 * @param now - Heure du serveur.
 * @returns `true` si un nouveau mot de passe peut être choisi sans l'ancien.
 */
export function isRecentRecoverySession(session: VerifiedSession, now: Date): boolean {
  return session.authenticationMethods.some(
    (method) =>
      method.method === 'recovery' && now.getTime() - method.at.getTime() <= RECOVERY_WINDOW_MS,
  );
}

/** Résultat du choix d'un nouveau mot de passe. */
export type PasswordResetOutcome =
  /** Changé ; `othersSignedOut` est faux si GoTrue n'a pas confirmé la fermeture des autres sessions. */
  | { readonly outcome: 'updated'; readonly othersSignedOut: boolean }
  | { readonly outcome: 'invalid_input'; readonly message: string }
  | { readonly outcome: 'pwned_password' }
  /** Pas de session de réinitialisation récente : refaire une demande. */
  | { readonly outcome: 'not_allowed' }
  /** Le compte a la MFA : passer d'abord l'étape MFA. */
  | { readonly outcome: 'mfa_required' }
  | { readonly outcome: 'unavailable' };

/**
 * Enregistre un nouveau mot de passe après un lien de réinitialisation.
 *
 * Pourquoi exiger une session de réinitialisation récente : sans ce contrôle,
 * cette page permettrait à quiconque tient une session ouverte (appareil
 * prêté, cookie volé) de changer le mot de passe sans connaître l'ancien. Le
 * changement depuis les réglages, avec le mot de passe actuel, vient en 3b-2.
 * Côté GoTrue, `require_current_password` est activé, mais ne s'applique pas
 * à une session ouverte par un lien de réinitialisation : ce contrôle-ci est
 * donc le seul qui borne cette page (ADR 0009).
 *
 * Après le changement, toutes les AUTRES sessions sont fermées : un tiers qui
 * avait pris le compte en est exclu.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP, adresse du site, heure du serveur.
 * @param request - Nouveau mot de passe et confirmation.
 * @returns Le résultat.
 */
export async function completePasswordReset(
  dependencies: AuthDependencies,
  context: RequestContext,
  request: { readonly password: unknown; readonly confirmation: unknown },
): Promise<PasswordResetOutcome> {
  const session = await dependencies.authProvider.getVerifiedSession();
  if (session === null || !isRecentRecoverySession(session, context.now)) {
    return { outcome: 'not_allowed' };
  }
  // Un lien de réinitialisation prouve l'accès à la boîte mail, pas au second
  // facteur : avec la MFA active, la session doit être `aal2` (étape 3b-2).
  if (session.assuranceLevel !== 'aal2') {
    const state = await readMfaState(dependencies, session);
    if (state === null) {
      return { outcome: 'unavailable' };
    }
    if (state.knownFactorId !== null) {
      return { outcome: 'mfa_required' };
    }
  }
  const parsed = passwordResetInputSchema.safeParse({
    password: request.password,
    confirmation: request.confirmation,
  });
  if (!parsed.success) {
    return {
      outcome: 'invalid_input',
      message: parsed.error.issues[0]?.message ?? 'Entrée invalide.',
    };
  }
  if ((await dependencies.pwnedPasswords.check(parsed.data.password)) === 'pwned') {
    return { outcome: 'pwned_password' };
  }
  const result = await dependencies.authProvider.updatePassword(parsed.data.password);
  if (result === 'rejected') {
    return { outcome: 'not_allowed' };
  }
  if (result === 'unavailable') {
    return { outcome: 'unavailable' };
  }
  await dependencies.audit.record({
    event: 'password_changed',
    actorId: session.userId,
    targetId: session.userId,
    ipHash: dependencies.hasher.hashAuditIp(context.clientIp),
  });
  // Résultat remonté (relecture 3b, N10) : l'utilisateur ne doit pas croire
  // un tiers exclu si la déconnexion des autres sessions a échoué.
  const othersSignedOut = await dependencies.authProvider.signOut('others');
  return { outcome: 'updated', othersSignedOut };
}

/** Résultat d'un choix de pseudo. */
export type ChoosePseudoOutcome =
  | { readonly outcome: 'set' }
  | { readonly outcome: 'invalid_input'; readonly message: string }
  /** Pseudo pris ou gelé (même réponse, règle 12). */
  | { readonly outcome: 'unavailable_pseudo' }
  /** Format refusé par la base ou limite de changements atteinte. */
  | { readonly outcome: 'rejected' }
  | { readonly outcome: 'throttled' }
  | { readonly outcome: 'not_signed_in' }
  /** Le compte a la MFA et la session ne l'a pas passée. */
  | { readonly outcome: 'mfa_required' }
  | { readonly outcome: 'unavailable' };

/**
 * Choisit le pseudo du compte de la session.
 *
 * Chaque tentative est comptée pour l'IP AVANT l'appel, dans sa propre
 * transaction (ADR 0008, « À faire en 3b ») : `set_pseudo` ne compte que les
 * changements réussis, et sans ce compteur on pourrait sonder la liste des
 * pseudos existants.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP, adresse du site, heure du serveur.
 * @param request - Pseudo saisi.
 * @returns Le résultat.
 */
export async function choosePseudo(
  dependencies: AuthDependencies,
  context: RequestContext,
  request: { readonly pseudo: unknown },
): Promise<ChoosePseudoOutcome> {
  const session = await dependencies.authProvider.getVerifiedSession();
  if (session === null) {
    return { outcome: 'not_signed_in' };
  }
  // Une action serveur s'appelle sans sa page : l'étape MFA est revérifiée
  // ici (relecture 3b-2, N1).
  const secondFactor = await checkSecondFactor(dependencies, session);
  if (secondFactor !== 'satisfied') {
    return { outcome: secondFactor === 'mfa_required' ? 'mfa_required' : 'unavailable' };
  }
  const parsed = pseudoInputSchema.safeParse({ pseudo: request.pseudo });
  if (!parsed.success) {
    return {
      outcome: 'invalid_input',
      message: parsed.error.issues[0]?.message ?? 'Pseudo invalide.',
    };
  }
  const ipSubject = dependencies.hasher.hashAttemptSubject('ip', context.clientIp);
  try {
    // Réservation atomique, dans sa propre transaction, avant set_pseudo.
    if (!(await dependencies.limiter.consume('pseudo_change', 'ip', ipSubject)).allowed) {
      return { outcome: 'throttled' };
    }
  } catch (error) {
    if (error instanceof AttemptLimiterError) {
      return { outcome: 'unavailable' };
    }
    throw error;
  }

  const result = await dependencies.pseudos.setPseudo(session, parsed.data.pseudo);
  switch (result) {
    case 'set':
      return { outcome: 'set' };
    case 'unavailable':
      return { outcome: 'unavailable_pseudo' };
    case 'rejected':
      return { outcome: 'rejected' };
    case 'failed':
      return { outcome: 'unavailable' };
  }
}

/**
 * Déconnecte la session courante et le journalise.
 *
 * La ligne de l'appareil est détachée par la base (clé étrangère vers
 * `auth.sessions`, ON DELETE SET NULL) : l'appareil n'ouvre plus rien.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP, adresse du site, heure du serveur.
 */
export async function signOutCurrentSession(
  dependencies: AuthDependencies,
  context: RequestContext,
): Promise<void> {
  const session = await dependencies.authProvider.getVerifiedSession();
  await dependencies.authProvider.signOut('local');
  if (session !== null) {
    await dependencies.audit.record({
      event: 'sign_out',
      actorId: session.userId,
      targetId: session.userId,
      ipHash: dependencies.hasher.hashAuditIp(context.clientIp),
    });
  }
}
