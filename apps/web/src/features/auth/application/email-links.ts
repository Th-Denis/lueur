/**
 * Cas d'usage : demandes de lien par email (lien magique de connexion,
 * réinitialisation du mot de passe).
 *
 * Les deux suivent la même règle :
 * - limites par IP et par email, chaque demande réservée de façon atomique
 *   (ADR 0008 : 3 par heure et par identifiant, plafond de verrou d'1 h) ;
 * - durée plancher de 2,5 s (voir timing.ts) : l'envoi d'un email à un compte
 *   existant ne se distingue pas de son absence par le temps de réponse ;
 * - réponse TOUJOURS identique, que le compte existe ou non (règle 12) : on
 *   ne dit jamais « aucun compte avec cet email » ;
 * - le lien de connexion ne crée jamais de compte (`shouldCreateUser: false`
 *   côté fournisseur).
 *
 * Le verrouillage, lui, est annoncé (« réessayez plus tard ») : il frappe un
 * email sans compte exactement comme un email avec compte.
 *
 * Le lien envoyé utilise le flux PKCE : il ne s'ouvrira que dans le navigateur
 * qui a fait la demande (cookie vérificateur posé pendant l'appel à GoTrue,
 * d'où l'attente synchrone plutôt qu'un envoi après la réponse).
 */
import { emailOnlyInputSchema } from '@lueur/core';

import { AttemptLimiterError } from '../../../server/security/attempt-limiter';
import type { AuthDependencies, RequestContext } from './ports';
import { EMAIL_REQUEST_MINIMUM_MS, waitForMinimumDuration } from './timing';

/** Nature du lien demandé. */
export type EmailLinkKind = 'magic_link' | 'password_reset';

/** Résultat d'une demande de lien. */
export type EmailLinkOutcome =
  /** Demande prise en compte (réponse identique, compte existant ou non). */
  | { readonly outcome: 'requested' }
  | { readonly outcome: 'invalid_input' }
  | { readonly outcome: 'throttled' }
  | { readonly outcome: 'unavailable' };

/** Page où mène le lien, après l'échange du code PKCE. */
const NEXT_PAGE: Record<EmailLinkKind, string> = {
  magic_link: '/espace',
  password_reset: '/mot-de-passe/nouveau',
};

/**
 * Demande un lien magique ou un lien de réinitialisation.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP, adresse du site, heure du serveur.
 * @param kind - Nature du lien.
 * @param request - Données du formulaire (`email`).
 * @returns Le résultat, identique que le compte existe ou non, jamais avant 2,5 s.
 * @throws Les erreurs inattendues (autres que `AttemptLimiterError`, traduite
 *   en `unavailable`) sont propagées à l'appelant, après la durée
 *   plancher.
 * @example
 * ```ts
 * await requestEmailLink(dependencies, context, 'password_reset', { email });
 * ```
 */
export async function requestEmailLink(
  dependencies: AuthDependencies,
  context: RequestContext,
  kind: EmailLinkKind,
  request: { readonly email: unknown },
): Promise<EmailLinkOutcome> {
  const startedAt = dependencies.timing.now();
  try {
    return await attemptEmailLink(dependencies, context, kind, request);
  } finally {
    // Plancher appliqué aussi quand une exception remonte.
    await waitForMinimumDuration(dependencies.timing, startedAt, EMAIL_REQUEST_MINIMUM_MS);
  }
}

/**
 * Déroule la demande de lien, sans durée plancher (voir `requestEmailLink`).
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP, adresse du site, heure du serveur.
 * @param kind - Nature du lien.
 * @param request - Données du formulaire.
 * @returns Le résultat.
 */
async function attemptEmailLink(
  dependencies: AuthDependencies,
  context: RequestContext,
  kind: EmailLinkKind,
  request: { readonly email: unknown },
): Promise<EmailLinkOutcome> {
  const parsed = emailOnlyInputSchema.safeParse({ email: request.email });
  if (!parsed.success) {
    return { outcome: 'invalid_input' };
  }
  const { email } = parsed.data;
  const { limiter, hasher } = dependencies;

  try {
    const ipSubject = hasher.hashAttemptSubject('ip', context.clientIp);
    if (!(await limiter.consume(kind, 'ip', ipSubject)).allowed) {
      return { outcome: 'throttled' };
    }
    const emailSubject = hasher.hashAttemptSubject('email', email);
    if (!(await limiter.consume(kind, 'identifier', emailSubject)).allowed) {
      return { outcome: 'throttled' };
    }
  } catch (error) {
    if (error instanceof AttemptLimiterError) {
      return { outcome: 'unavailable' };
    }
    throw error;
  }

  const redirectTo = `${context.siteUrl}/auth/callback?next=${encodeURIComponent(NEXT_PAGE[kind])}`;
  const result =
    kind === 'magic_link'
      ? await dependencies.authProvider.sendMagicLink(email, redirectTo)
      : await dependencies.authProvider.sendPasswordReset(email, redirectTo);
  if (result === 'unavailable') {
    return { outcome: 'unavailable' };
  }

  if (kind === 'password_reset') {
    await dependencies.audit.record({
      event: 'password_reset_requested',
      actorId: null,
      targetId: null,
      ipHash: hasher.hashAuditIp(context.clientIp),
    });
  }
  return { outcome: 'requested' };
}
