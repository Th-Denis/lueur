/**
 * Cas d'usage : inscription par email et mot de passe.
 *
 * Étapes :
 * 1. validation Zod (email normalisé, mot de passe de 12 caractères à
 *    72 octets, fuseau du navigateur) ;
 * 2. limites : réservation atomique d'une tentative pour l'IP puis pour
 *    l'email (une inscription n'a pas d'« échec » : on compte toutes les
 *    demandes, et un succès n'efface rien ; le verrou par email peut
 *    atteindre 24 h, plafond de `sign_up` en base, ADR 0008) ;
 * 3. Have I Been Pwned : un mot de passe connu des fuites est refusé ; si le
 *    service est injoignable, refus OUVERT (décision de Thibaut, ADR 0009) ;
 * 4. demande à Supabase Auth, qui envoie l'email de confirmation.
 *
 * Durée : la réponse ne part jamais avant 2,5 s (voir timing.ts), pour que
 * l'envoi d'un email (compte nouveau) ne se distingue pas de son absence.
 *
 * Aucune énumération (règle 12) : la réponse est toujours « si l'adresse est
 * valide, un email vous a été envoyé », que le compte existe déjà ou non
 * (GoTrue, avec la confirmation par email activée, ne révèle pas non plus
 * l'existence du compte).
 *
 * Limite assumée (relecture 3b, N2 ; ADR 0009) : GoTrue voit l'IP du serveur
 * Next.js, et sa limite par IP `sign_in_sign_ups` agit donc comme un plafond
 * global. Un 429 de GoTrue est rendu muet comme tout refus (réponse
 * « email envoyé ») : l'inscription n'a alors pas lieu, sans que l'utilisateur
 * le sache.
 */
import { signUpInputSchema } from '@lueur/core';

import { AttemptLimiterError } from '../../../server/security/attempt-limiter';
import type { AuthDependencies, RequestContext } from './ports';
import { EMAIL_REQUEST_MINIMUM_MS, waitForMinimumDuration } from './timing';

/** Données brutes du formulaire d'inscription. */
export interface SignUpRequest {
  readonly email: unknown;
  readonly password: unknown;
  readonly timezone: unknown;
}

/** Résultat d'une inscription. */
export type SignUpOutcome =
  /** Demande transmise (ou compte existant : réponse identique). */
  | { readonly outcome: 'requested' }
  /** Entrées invalides, avec le message du premier problème (jamais la valeur). */
  | {
      readonly outcome: 'invalid_input';
      readonly field: 'email' | 'password';
      readonly message: string;
    }
  /** Mot de passe présent dans une fuite connue. */
  | { readonly outcome: 'pwned_password' }
  /** Trop de demandes : réessayer plus tard. */
  | { readonly outcome: 'throttled' }
  /** Service momentanément indisponible. */
  | { readonly outcome: 'unavailable' };

/**
 * Inscrit un utilisateur.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP, adresse du site, heure du serveur.
 * @param request - Données du formulaire.
 * @returns Le résultat, identique que le compte existe ou non, jamais avant 2,5 s.
 * @throws Les erreurs inattendues (autres que `AttemptLimiterError`, traduite
 *   en `unavailable`) sont propagées à l'appelant, après la durée
 *   plancher.
 * @example
 * ```ts
 * const result = await signUp(dependencies, context, { email, password, timezone });
 * ```
 */
export async function signUp(
  dependencies: AuthDependencies,
  context: RequestContext,
  request: SignUpRequest,
): Promise<SignUpOutcome> {
  // Repère mutable : remis à l'heure après Have I Been Pwned, dont la latence
  // ne dépend pas du compte mais consommerait le budget du plancher
  // (relecture 3b, 2e passe, N1).
  const floor = { startedAt: dependencies.timing.now() };
  try {
    return await attemptSignUp(dependencies, context, request, floor);
  } finally {
    // Plancher appliqué aussi quand une exception remonte.
    await waitForMinimumDuration(dependencies.timing, floor.startedAt, EMAIL_REQUEST_MINIMUM_MS);
  }
}

/**
 * Déroule l'inscription, sans durée plancher (voir `signUp`).
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP, adresse du site, heure du serveur.
 * @param request - Données du formulaire.
 * @param floor - Début du plancher, avancé après Have I Been Pwned.
 * @returns Le résultat.
 */
async function attemptSignUp(
  dependencies: AuthDependencies,
  context: RequestContext,
  request: SignUpRequest,
  floor: { startedAt: number },
): Promise<SignUpOutcome> {
  const parsed = signUpInputSchema.safeParse({
    email: request.email,
    password: request.password,
    timezone: request.timezone,
  });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      outcome: 'invalid_input',
      field: issue?.path[0] === 'password' ? 'password' : 'email',
      message: issue?.message ?? 'Entrée invalide.',
    };
  }
  const { email, password, timezone } = parsed.data;
  const { limiter, hasher } = dependencies;

  try {
    const ipSubject = hasher.hashAttemptSubject('ip', context.clientIp);
    if (!(await limiter.consume('sign_up', 'ip', ipSubject)).allowed) {
      return { outcome: 'throttled' };
    }
    const emailSubject = hasher.hashAttemptSubject('email', email);
    if (!(await limiter.consume('sign_up', 'identifier', emailSubject)).allowed) {
      return { outcome: 'throttled' };
    }
  } catch (error) {
    if (error instanceof AttemptLimiterError) {
      return { outcome: 'unavailable' };
    }
    throw error;
  }

  if ((await dependencies.pwnedPasswords.check(password)) === 'pwned') {
    return { outcome: 'pwned_password' };
  }
  floor.startedAt = dependencies.timing.now();

  const result = await dependencies.authProvider.signUp({
    email,
    password,
    timezone,
    redirectTo: `${context.siteUrl}/auth/callback`,
  });
  if (result === 'unavailable') {
    return { outcome: 'unavailable' };
  }
  // Journal : l'inscription n'a pas encore d'identifiant de compte connu ici
  // (GoTrue ne le révèle pas, pour ne pas trahir un compte existant).
  await dependencies.audit.record({
    event: 'sign_up',
    actorId: null,
    targetId: null,
    ipHash: hasher.hashAuditIp(context.clientIp),
  });
  return { outcome: 'requested' };
}
