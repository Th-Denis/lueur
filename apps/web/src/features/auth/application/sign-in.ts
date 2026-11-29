/**
 * Cas d'usage : connexion par email et mot de passe.
 *
 * Ordre des vérifications (ADR 0008, specs 7 bis « verrouillage progressif ») :
 * 1. réservation ATOMIQUE d'une tentative pour l'IP (`consume`) : refus si
 *    l'IP est verrouillée, sinon la tentative est comptée ;
 * 2. réservation atomique pour l'identifiant : l'email (normalisé, haché),
 *    SAUF si l'appareil présente un cookie d'appareil connu valide pour ce
 *    compte ; on réserve alors sur le compteur propre à ce cookie (un cookie
 *    volé n'ouvre pas d'essais illimités). Pour 1 et 2, seule la réservation
 *    qui déclenche un verrou est journalisée (`sign_in_throttled`) ;
 * 3. tentative auprès de Supabase Auth ;
 * 4. échec : journalisé sans acteur (la tentative est déjà comptée) ;
 *    succès : compteurs de l'identifiant effacés, journal, nouveau cookie
 *    d'appareil, profil et appareil de la session.
 *
 * Pourquoi réserver AVANT l'appel à GoTrue (relecture de sécurité 3b, B2) :
 * lire le verrou puis compter après coup laisserait des centaines de requêtes
 * parallèles passer le contrôle pendant le calcul bcrypt.
 *
 * Durée : tout refus prend au moins 1 s (voir timing.ts), pour que la durée
 * ne trahisse pas l'existence du compte (bcrypt n'est calculé par GoTrue que
 * si le compte existe). Une connexion réussie n'attend pas : elle ne révèle
 * rien qu'un tiers ne sache déjà, puisqu'il faut le bon mot de passe.
 *
 * Aucune énumération (règle 12) : email inconnu, mot de passe faux et email
 * non confirmé donnent la même réponse ; les compteurs existent que le compte
 * existe ou non. Le verrouillage, lui, peut être annoncé : il frappe de la
 * même façon un email qui n'a pas de compte.
 *
 * Si le compteur de tentatives est indisponible, la connexion est refusée
 * (refus fermé) : sans compteur, la limite serait contournée.
 */
import { signInInputSchema } from '@lueur/core';

import { AttemptLimiterError } from '../../../server/security/attempt-limiter';
import { evaluateMfaGate } from './mfa';
import type { AuthDependencies, RequestContext } from './ports';
import { SIGN_IN_REFUSAL_MINIMUM_MS, waitForMinimumDuration } from './timing';

/** Durée de validité d'un cookie d'appareil connu : 90 jours. */
export const DEVICE_COOKIE_MAX_AGE_SECONDS = 90 * 24 * 60 * 60;

/** Données brutes du formulaire de connexion. */
export interface SignInRequest {
  readonly email: unknown;
  readonly password: unknown;
  readonly timezone: unknown;
  /** Valeur du cookie d'appareil connu, s'il est présent. */
  readonly deviceCookie: string | undefined;
  /** Nom lisible de l'appareil (navigateur et système). */
  readonly deviceName: string;
}

/** Résultat d'une connexion. */
export type SignInOutcome =
  | {
      readonly outcome: 'signed_in';
      /** Le compte doit encore choisir son pseudo. */
      readonly needsPseudo: boolean;
      /** La session doit encore passer l'étape MFA (code TOTP ou de secours). */
      readonly needsMfa: boolean;
      /** Nouveau cookie d'appareil connu à poser. */
      readonly deviceCookie: string;
    }
  /** Entrées invalides (format) : aucun appel au fournisseur. */
  | { readonly outcome: 'invalid_input' }
  /** Identifiants refusés (message générique). */
  | { readonly outcome: 'rejected' }
  /** Trop de tentatives : réessayer plus tard. */
  | { readonly outcome: 'throttled' }
  /** Plafond d'appareils atteint : la session a été refermée. */
  | { readonly outcome: 'device_limit_reached' }
  /** Service momentanément indisponible. */
  | { readonly outcome: 'unavailable' };

/**
 * Connecte un utilisateur par email et mot de passe.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP, adresse du site, heure du serveur.
 * @param request - Données du formulaire et cookie d'appareil.
 * @returns Le résultat, sans jamais distinguer un compte inexistant ; tout
 *   refus arrive au plus tôt 1 s après le début du traitement.
 * @throws Les erreurs inattendues (autres que `AttemptLimiterError`, traduite
 *   en `unavailable`) sont propagées à l'appelant, après la durée
 *   plancher.
 * @example
 * ```ts
 * const result = await signIn(dependencies, context, { email, password, timezone, deviceCookie, deviceName });
 * ```
 */
export async function signIn(
  dependencies: AuthDependencies,
  context: RequestContext,
  request: SignInRequest,
): Promise<SignInOutcome> {
  const startedAt = dependencies.timing.now();
  let outcome: SignInOutcome | undefined;
  try {
    outcome = await attemptSignIn(dependencies, context, request);
    return outcome;
  } finally {
    // Plancher appliqué aussi quand une exception remonte : une erreur
    // inattendue ne doit pas répondre plus vite qu'un refus ordinaire.
    if (outcome?.outcome !== 'signed_in') {
      await waitForMinimumDuration(dependencies.timing, startedAt, SIGN_IN_REFUSAL_MINIMUM_MS);
    }
  }
}

/**
 * Réserve une tentative et journalise le déclenchement d'un verrou.
 *
 * Pourquoi ne journaliser que le déclenchement (relecture 3b, N3) : écrire une
 * ligne par requête refusée permettrait d'inonder le journal, conservé un an.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param kind - Nature du sujet.
 * @param subjectHash - Empreinte du sujet.
 * @param ipHash - Empreinte de l'IP pour le journal.
 * @returns `true` si la tentative est permise.
 */
async function reserveSignInAttempt(
  dependencies: AuthDependencies,
  kind: 'ip' | 'identifier',
  subjectHash: Uint8Array,
  ipHash: Uint8Array,
): Promise<boolean> {
  const { allowed, lockedUntil } = await dependencies.limiter.consume('sign_in', kind, subjectHash);
  if (allowed && lockedUntil !== null) {
    await dependencies.audit.record({
      event: 'sign_in_throttled',
      actorId: null,
      targetId: null,
      ipHash,
    });
  }
  return allowed;
}

/**
 * Déroule la connexion, sans durée plancher (voir `signIn`).
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP, adresse du site, heure du serveur.
 * @param request - Données du formulaire et cookie d'appareil.
 * @returns Le résultat.
 */
async function attemptSignIn(
  dependencies: AuthDependencies,
  context: RequestContext,
  request: SignInRequest,
): Promise<SignInOutcome> {
  const parsed = signInInputSchema.safeParse({
    email: request.email,
    password: request.password,
    timezone: request.timezone,
  });
  if (!parsed.success) {
    return { outcome: 'invalid_input' };
  }
  const { email, password, timezone } = parsed.data;
  const { limiter, audit, hasher } = dependencies;
  const nowSeconds = Math.floor(context.now.getTime() / 1000);
  const ipSubject = hasher.hashAttemptSubject('ip', context.clientIp);
  const ipHash = hasher.hashAuditIp(context.clientIp);
  const emailSubject = hasher.hashAttemptSubject('email', email);

  try {
    // 1. Réservation pour l'IP.
    if (!(await reserveSignInAttempt(dependencies, 'ip', ipSubject, ipHash))) {
      return { outcome: 'throttled' };
    }

    // 2. Réservation pour l'identifiant, ou pour le cookie d'appareil connu.
    const cookie =
      request.deviceCookie === undefined
        ? ({ valid: false } as const)
        : hasher.verifyDeviceCookie(
            request.deviceCookie,
            emailSubject,
            nowSeconds,
            DEVICE_COOKIE_MAX_AGE_SECONDS,
          );
    const identifierSubject = cookie.valid
      ? hasher.hashAttemptSubject('device-cookie', cookie.cookieId)
      : emailSubject;
    if (!(await reserveSignInAttempt(dependencies, 'identifier', identifierSubject, ipHash))) {
      return { outcome: 'throttled' };
    }

    // 3. Tentative auprès du fournisseur.
    const result = await dependencies.authProvider.signInWithPassword(email, password);
    if (result.outcome === 'unavailable') {
      return { outcome: 'unavailable' };
    }
    if (result.outcome === 'rejected') {
      await audit.record({ event: 'sign_in_failed', actorId: null, targetId: null, ipHash });
      return { outcome: 'rejected' };
    }

    // 4. Succès : compteurs de l'identifiant effacés (email ET cookie).
    const { session } = result;
    try {
      await limiter.clear('sign_in', emailSubject);
      if (cookie.valid) {
        await limiter.clear('sign_in', identifierSubject);
      }
    } catch (error) {
      // La session est déjà ouverte (cookies posés) : on la referme avant de
      // répondre « indisponible », pour ne pas laisser une session sans
      // appareil (défaut trouvé par le test-writer).
      await dependencies.authProvider.signOut('local');
      throw error;
    }
    await audit.record({
      event: 'sign_in_succeeded',
      actorId: session.userId,
      targetId: session.userId,
      ipHash,
    });

    const setup = await dependencies.accounts.setUpSession({
      session,
      timezone,
      deviceName: request.deviceName,
    });
    if (setup !== 'ready') {
      // Une session sans appareil n'ouvre aucune donnée sensible, mais on la
      // referme pour ne pas laisser un état incohérent.
      await dependencies.authProvider.signOut('local');
      return { outcome: setup === 'device_limit_reached' ? 'device_limit_reached' : 'unavailable' };
    }

    // Étape MFA (étape 3b-2) : facteurs inconnus retirés, puis décision.
    // Sans réponse, refus fermé : on ne sait pas si un second facteur est dû.
    const gate = await evaluateMfaGate(dependencies, context, session);
    if (gate === 'unavailable') {
      await dependencies.authProvider.signOut('local');
      return { outcome: 'unavailable' };
    }

    return {
      outcome: 'signed_in',
      needsPseudo: (await dependencies.accounts.getPseudo(session.userId)) === null,
      needsMfa: gate === 'required',
      deviceCookie: hasher.issueDeviceCookie(emailSubject, nowSeconds),
    };
  } catch (error) {
    if (error instanceof AttemptLimiterError) {
      // Refus fermé : sans compteur, pas de connexion.
      return { outcome: 'unavailable' };
    }
    throw error;
  }
}
