/**
 * Contrôle d'accès commun aux opérations sur les clés (étapes 3c-1 et 3c-2).
 *
 * Chaque action serveur des clés commence par les mêmes contrôles, dans cet
 * ordre :
 * 1. session vérifiée (identité tirée du JWT, jamais du corps de la requête,
 *    ADR 0008, N3) ;
 * 2. étape MFA revérifiée : une action serveur s'appelle sans passer par sa
 *    page (3b-2) ;
 * 3. réservation d'une tentative dans le compteur de l'opération, AVANT toute
 *    opération ; refus fermé si le compteur est indisponible.
 *
 * Pourquoi un module à part : la publication des clés, le défi, la remise de
 * la sauvegarde et la reprise d'une inscription abandonnée partagent ces
 * contrôles ; seuls les compteurs diffèrent.
 */
import { checkSecondFactor } from '../../auth/application/mfa';
import type { RequestContext, VerifiedSession } from '../../auth/application/ports';
import { sendSecurityAlert, type SecurityAlert } from '../../auth/application/security-alerts';
import type { KeyDependencies } from './ports';

/** Refus communs à toutes les opérations sur les clés. */
export type CommonRefusal =
  | { readonly outcome: 'not_signed_in' }
  | { readonly outcome: 'mfa_required' }
  | { readonly outcome: 'throttled' }
  | { readonly outcome: 'unavailable' };

/**
 * Compteur réservé par l'opération :
 * - `device_verification` : par IP puis par compte (publication des clés,
 *   défi, réponse au défi, reprise d'une inscription abandonnée) ;
 * - `key_backup_delivery` : par IP seulement, le compteur par compte étant
 *   tenu en base par `public.deliver_key_backup` (5 remises par 24 h), qui ne
 *   laisse pas l'action serveur le gonfler ni l'effacer.
 */
export type KeyOperationCounter =
  | 'device_verification'
  | 'key_backup_delivery'
  // Ajout et retrait d'une passkey (ADR 0032) : par IP ici, par compte en base.
  | 'passkey_backup_change'
  // Ajout d'un appareil par QR code (ADR 0047) : par IP ici ; ouvertures et
  // jonctions aussi par compte en base.
  | 'device_transfer'
  | 'device_transfer_poll';

/**
 * Session vérifiée et étape MFA satisfaite, sans réserver de tentative.
 *
 * Pour les opérations qui comptent leurs essais avec un autre compteur que
 * ceux des clés (demande de lien par email : compteur `magic_link`).
 *
 * @param dependencies - Ports d'infrastructure.
 * @returns La session, ou le refus à renvoyer (`unavailable` si l'état de la
 *   MFA ne peut pas être lu : refus fermé).
 * @throws Toute erreur inattendue d'un port est propagée.
 */
export async function requireKeySession(
  dependencies: KeyDependencies,
): Promise<
  | { readonly session: VerifiedSession }
  | Extract<CommonRefusal, { outcome: 'not_signed_in' | 'mfa_required' | 'unavailable' }>
> {
  const { auth } = dependencies;
  const session = await auth.authProvider.getVerifiedSession();
  if (session === null) {
    return { outcome: 'not_signed_in' };
  }
  const secondFactor = await checkSecondFactor(auth, session);
  if (secondFactor !== 'satisfied') {
    return { outcome: secondFactor === 'mfa_required' ? 'mfa_required' : 'unavailable' };
  }
  return { session };
}

/**
 * Contrôles communs : session vérifiée, étape MFA, réservation d'une tentative.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête.
 * @param counter - Compteur de l'opération (voir `KeyOperationCounter`).
 * @returns La session, ou le refus à renvoyer.
 * @throws {AttemptLimiterError} si le compteur est indisponible (l'appelant
 *   le traduit en `unavailable`).
 * @example
 * ```ts
 * const authorization = await authorizeKeyOperation(dependencies, context, 'device_verification');
 * if (!('session' in authorization)) return authorization;
 * ```
 */
export async function authorizeKeyOperation(
  dependencies: KeyDependencies,
  context: RequestContext,
  counter: KeyOperationCounter,
): Promise<{ readonly session: VerifiedSession } | CommonRefusal> {
  const { auth } = dependencies;
  const signedIn = await requireKeySession(dependencies);
  if (!('session' in signedIn)) {
    return signedIn;
  }
  const { session } = signedIn;
  // IP d'abord, puis compte : un attaquant qui multiplie les comptes depuis
  // une même IP est arrêté par le premier compteur ; le second protège un
  // compte attaqué depuis plusieurs IP. Le compte est celui de la session
  // authentifiée : un tiers ne peut pas épuiser le compteur d'autrui.
  const attempts =
    counter === 'device_verification'
      ? ([
          ['ip', auth.hasher.hashAttemptSubject('ip', context.clientIp)],
          ['identifier', auth.hasher.hashAttemptSubject('account', session.userId)],
        ] as const)
      : ([['ip', auth.hasher.hashAttemptSubject('ip', context.clientIp)]] as const);
  for (const [kind, subjectHash] of attempts) {
    if (!(await auth.limiter.consume(counter, kind, subjectHash)).allowed) {
      return { outcome: 'throttled' };
    }
  }
  return { session };
}

/**
 * Prévient le titulaire par un email de sécurité sans contenu (règle 10).
 *
 * Ne bloque jamais l'opération (décision de Thibaut du 2026-11-29, choix B) :
 * une panne SMTP est signalée par le mailer (`security_mail_unavailable`,
 * sans adresse) et l'opération continue. L'adresse est lue dans Supabase Auth
 * par l'API admin, jamais dans la requête.
 *
 * Depuis l'étape 8b-1 (ADR 0023, D1), l'envoi passe par `sendSecurityAlert` :
 * plafond de 5 alertes par 24 h par compte et par type (`key_set_conflict`,
 * `signup_reset`), sauf `key_backup_delivered`, jamais plafonnée ici (déjà
 * bornée en base par remise). Plafond atteint : rien n'est envoyé, signalé
 * `security_mail_capped` ; compteur en panne : l'alerte part (échec ouvert).
 *
 * @param dependencies - Ports d'infrastructure.
 * @param userId - Compte à prévenir, tiré de la session vérifiée.
 * @param notice - Alerte à signaler (texte fixe).
 * @returns Une promesse résolue une fois l'envoi tenté ou écarté ; rien n'est
 *   envoyé si l'adresse du compte ne peut pas être lue ou si le plafond est
 *   atteint.
 * @throws Une erreur inattendue de l'API admin, ou du compteur hors panne
 *   (`AttemptLimiterError` est absorbée : échec ouvert), propagée ; le
 *   mailer, lui, ne lève jamais.
 * @example
 * ```ts
 * await notifyAccountHolder(dependencies, session.userId, 'key_backup_delivered');
 * ```
 */
export async function notifyAccountHolder(
  dependencies: KeyDependencies,
  userId: string,
  notice: SecurityAlert,
): Promise<void> {
  // Point d'envoi unique, plafonné par compte et par type (ADR 0023, D1) ;
  // une adresse illisible y est signalée comme une panne d'envoi.
  await sendSecurityAlert(dependencies.auth, userId, notice);
}
