/**
 * Cas d'usage de la récupération des clés (étape 3c-2) : ajout d'un appareil
 * par la phrase de récupération, et reprise d'une inscription abandonnée.
 *
 * 1. Nouvel appareil (navigateur sans les clés dans son coffre local) :
 *    `deliverKeyBackupToDevice` remet la sauvegarde CHIFFRÉE du jeu actif à
 *    l'appareil de la session ; le navigateur la déchiffre avec la phrase
 *    (jamais envoyée au serveur, règle 1), range les clés dans son coffre,
 *    puis prouve leur possession par le défi signé (3c-1). Le titulaire est
 *    prévenu par email dès que la base accepte la remise, avant que la
 *    sauvegarde parte vers le navigateur (choix B de Thibaut, 2026-11-29,
 *    précisé par la relecture 3c-2, N1), sans que l'envoi bloque.
 *    Pourquoi remettre la sauvegarde à toute session authentifiée (voie A,
 *    ADR 0008) : elle n'est déchiffrable qu'avec une phrase de 132 bits et
 *    Argon2id (ADR 0007) ; la remise est bornée (20 par 24 h et par IP ici,
 *    5 par 24 h et par compte en base) et journalisée. Exiger en plus un
 *    premier facteur de moins de 10 minutes a été écarté (choix A) : la
 *    session vient d'être ouverte, et la phrase reste la vraie preuve.
 * 1 bis. Clés publiées que le titulaire ne reconnaît pas (« Je n'ai jamais
 *    créé de phrase », N2) : `reportUnrecognizedKeys` l'alerte, puis
 *    l'interface propose le lien de reprise.
 * 2. Inscription abandonnée ou usurpée (aucun appareil jamais vérifié) :
 *    `requestSignupResumeLink` envoie un lien magique à l'adresse du compte ;
 *    la session ouverte par ce lien appelle `restartAbandonedSignup`, qui
 *    efface les clés jamais prouvées et rouvre la fenêtre pour CETTE session
 *    (`public.reset_abandoned_signup`, conditions vérifiées en base), puis
 *    prévient le titulaire. Depuis l'étape 8b-2 (ADR 0024, D1), la reprise est
 *    permise aussi pendant l'heure d'amorçage : le titulaire alerté efface
 *    aussitôt un jeu publié par un tiers, avant que celui-ci vérifie son
 *    appareil.
 *
 * Résultats en liste fermée, sans détail de la base ni donnée sensible
 * (règle 5). Décisions : ADR 0011 et ADR 0024.
 */
import { reportTechnicalEvent } from '../../../server/observability/technical-events';
import { AttemptLimiterError } from '../../../server/security/attempt-limiter';
import type { RequestContext } from '../../auth/application/ports';
import {
  authorizeKeyOperation,
  notifyAccountHolder,
  requireKeySession,
  type CommonRefusal,
} from './authorization';
import type { DeliveredKeyBackup, KeyDependencies } from './ports';

/** Page où mène le lien de reprise, après l'échange du code PKCE. */
export const SIGNUP_RESUME_PAGE = '/bienvenue/reprise';

/** Résultat de la remise de la sauvegarde à un nouvel appareil. */
export type DeliverBackupOutcome =
  | { readonly outcome: 'delivered'; readonly backup: DeliveredKeyBackup }
  /** Aucune clé publiée : rien à restaurer (créer les clés). */
  | { readonly outcome: 'no_keys' }
  /** Clés publiées sans sauvegarde (publication interrompue) : rien à restaurer. */
  | { readonly outcome: 'no_backup' }
  /** Appareil déjà vérifié : il a déjà les clés. */
  | { readonly outcome: 'already_verified' }
  | CommonRefusal;

/**
 * Remet la sauvegarde chiffrée du jeu actif à l'appareil de la session.
 *
 * Ordre : contrôles communs (compteur `key_backup_delivery` par IP), état des
 * clés, remise par la base (qui compte par compte et journalise
 * `key_backup_delivered`), puis email au titulaire, avant de rendre la
 * sauvegarde.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP, heure du serveur.
 * @returns La sauvegarde (enveloppe et paramètres Argon2id), ou la raison du
 *   refus ; `throttled` aussi quand la limite du compte est atteinte.
 * @throws Toute erreur inattendue d'un port est propagée (l'action serveur
 *   échoue sans détail) ; un compteur indisponible donne `unavailable`.
 * @example
 * ```ts
 * const result = await deliverKeyBackupToDevice(await createKeyDependencies(), context);
 * if (result.outcome === 'delivered') { envoyerAuNavigateur(result.backup); }
 * ```
 */
export async function deliverKeyBackupToDevice(
  dependencies: KeyDependencies,
  context: RequestContext,
): Promise<DeliverBackupOutcome> {
  try {
    const authorization = await authorizeKeyOperation(dependencies, context, 'key_backup_delivery');
    if (!('session' in authorization)) {
      return authorization;
    }
    const { session } = authorization;
    const status = await dependencies.keys.getStatus(session);
    if (status === null) {
      return { outcome: 'unavailable' };
    }
    if (status.activeSigningPublicKey === null) {
      return { outcome: 'no_keys' };
    }
    if (status.deviceVerified) {
      return { outcome: 'already_verified' };
    }
    const delivery = await dependencies.verification.deliverKeyBackup(
      session.userId,
      session.sessionId,
    );
    switch (delivery.status) {
      case 'delivered':
        // Email dès que la base a accepté (et journalisé) la remise, AVANT de
        // rendre la sauvegarde au navigateur (choix B, jamais bloquant).
        // Pourquoi après la base et non avant (relecture 3c-2, N1) : la limite
        // de 5 remises par 24 h et par compte borne aussi les emails ; un
        // tiers qui a le mot de passe ne peut pas inonder le titulaire depuis
        // de nombreuses IP, et l'email ne décrit jamais une remise refusée.
        await notifyAccountHolder(dependencies, session.userId, 'key_backup_delivered');
        return { outcome: 'delivered', backup: delivery.backup };
      case 'not_found':
        // L'appareil de la session existe (la session en a toujours un) : la
        // sauvegarde manque. Publication interrompue entre les deux écritures.
        return { outcome: 'no_backup' };
      case 'limit_reached':
        return { outcome: 'throttled' };
      case 'failed':
        return { outcome: 'unavailable' };
    }
  } catch (error) {
    if (error instanceof AttemptLimiterError) {
      return { outcome: 'unavailable' };
    }
    throw error;
  }
}

/** Résultat du signalement de clés non reconnues. */
export type ReportKeysOutcome =
  /** Titulaire alerté ; proposer le lien de reprise. */
  | { readonly outcome: 'reported' }
  /** Aucune clé publiée : rien à signaler (créer les clés). */
  | { readonly outcome: 'no_keys' }
  /** Appareil déjà vérifié. */
  | { readonly outcome: 'already_verified' }
  | CommonRefusal;

/**
 * Signale des clés publiées que le titulaire ne reconnaît pas.
 *
 * Cas visé (relecture 3c-2, N2) : un tiers qui a le mot de passe publie son
 * propre jeu avant que le titulaire n'ouvre la page des clés ; le titulaire,
 * qui n'a jamais reçu de phrase, voit l'écran de restauration. Sans cette
 * issue, il ne publierait jamais et l'alerte `key_set_conflict` ne partirait
 * pas. Rien n'est effacé ici : la reprise passe par le lien envoyé à
 * l'adresse du compte (`requestSignupResumeLink`), et la base la refuse si un
 * appareil a déjà été vérifié.
 *
 * Compteur `device_verification` (IP puis compte, 10 par 15 min), qui borne
 * aussi les emails.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête.
 * @returns `reported`, ou la raison du refus.
 * @throws Toute erreur inattendue d'un port est propagée ; un compteur
 *   indisponible donne `unavailable`.
 * @example
 * ```ts
 * const result = await reportUnrecognizedKeys(await createKeyDependencies(), context);
 * if (result.outcome === 'reported') { proposerLeLienDeReprise(); }
 * ```
 */
export async function reportUnrecognizedKeys(
  dependencies: KeyDependencies,
  context: RequestContext,
): Promise<ReportKeysOutcome> {
  try {
    const authorization = await authorizeKeyOperation(dependencies, context, 'device_verification');
    if (!('session' in authorization)) {
      return authorization;
    }
    const { session } = authorization;
    const status = await dependencies.keys.getStatus(session);
    if (status === null) {
      return { outcome: 'unavailable' };
    }
    if (status.activeSigningPublicKey === null) {
      return { outcome: 'no_keys' };
    }
    if (status.deviceVerified) {
      return { outcome: 'already_verified' };
    }
    reportTechnicalEvent('warn', 'key_set_conflict');
    await notifyAccountHolder(dependencies, session.userId, 'key_set_conflict');
    return { outcome: 'reported' };
  } catch (error) {
    if (error instanceof AttemptLimiterError) {
      return { outcome: 'unavailable' };
    }
    throw error;
  }
}

/** Résultat de la demande d'un lien de reprise. */
export type ResumeLinkOutcome =
  /** Lien envoyé à l'adresse du compte. */
  | { readonly outcome: 'requested' }
  /** Appareil déjà vérifié : l'inscription n'est pas abandonnée. */
  | { readonly outcome: 'already_verified' }
  | CommonRefusal;

/**
 * Envoie un lien magique de reprise à l'adresse du compte de la session.
 *
 * Pourquoi un lien par email, et pas un simple bouton : effacer les clés d'un
 * compte doit exiger plus que le mot de passe (un tiers qui l'aurait volé ne
 * doit pas pouvoir rouvrir l'inscription pour y publier ses propres clés).
 * L'adresse est lue dans Supabase Auth, jamais dans la requête : le lien ne
 * peut partir que vers le titulaire. Compteur `magic_link`, par IP puis par
 * email, comme une demande de lien depuis la page de connexion.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP, adresse du site.
 * @returns `requested`, ou la raison du refus.
 * @throws Toute erreur inattendue d'un port est propagée ; un compteur
 *   indisponible donne `unavailable`.
 */
export async function requestSignupResumeLink(
  dependencies: KeyDependencies,
  context: RequestContext,
): Promise<ResumeLinkOutcome> {
  try {
    const signedIn = await requireKeySession(dependencies);
    if (!('session' in signedIn)) {
      return signedIn;
    }
    const { session } = signedIn;
    const { auth } = dependencies;
    // Compteur par IP AVANT toute lecture (base, API admin) : une session ne
    // peut pas les déclencher sans limite. Le compteur par email suit la
    // lecture de l'adresse, qu'il lui faut.
    const ipSubject = auth.hasher.hashAttemptSubject('ip', context.clientIp);
    if (!(await auth.limiter.consume('magic_link', 'ip', ipSubject)).allowed) {
      return { outcome: 'throttled' };
    }
    const status = await dependencies.keys.getStatus(session);
    if (status === null) {
      return { outcome: 'unavailable' };
    }
    if (status.deviceVerified) {
      return { outcome: 'already_verified' };
    }
    const email = await auth.administration.getEmail(session.userId);
    if (email === null) {
      return { outcome: 'unavailable' };
    }
    const emailSubject = auth.hasher.hashAttemptSubject('email', email);
    if (!(await auth.limiter.consume('magic_link', 'identifier', emailSubject)).allowed) {
      return { outcome: 'throttled' };
    }
    const redirectTo = `${context.siteUrl}/auth/callback?next=${encodeURIComponent(SIGNUP_RESUME_PAGE)}`;
    const sent = await auth.authProvider.sendMagicLink(email, redirectTo);
    return sent === 'requested' ? { outcome: 'requested' } : { outcome: 'unavailable' };
  } catch (error) {
    if (error instanceof AttemptLimiterError) {
      return { outcome: 'unavailable' };
    }
    throw error;
  }
}

/** Résultat de la reprise d'une inscription abandonnée. */
export type RestartSignupOutcome =
  /** Clés effacées, fenêtre rouverte pour cette session : créer de nouvelles clés. */
  | { readonly outcome: 'restarted' }
  /**
   * Refus de la base, sans distinction : lien de plus de 10 minutes, session
   * ouverte autrement que par le lien, ou appareil déjà vérifié. Une fenêtre
   * d'amorçage encore ouverte n'est plus un refus (étape 8b-2, ADR 0024, D1).
   */
  | { readonly outcome: 'not_allowed' }
  | CommonRefusal;

/**
 * Reprend une inscription abandonnée depuis la session ouverte par le lien.
 *
 * Toutes les conditions sont vérifiées par `public.reset_abandoned_signup`
 * (preuve par email de moins de 10 minutes sur CETTE session, aucun
 * appareil jamais vérifié ; depuis l'étape 8b-2, ADR 0024, D1, la reprise
 * est permise même pendant l'heure d'amorçage, pour que le titulaire efface
 * aussitôt un jeu publié par un tiers) : l'action serveur ne décide rien
 * sur la foi du client. Compteur `device_verification` (IP puis compte).
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP, heure du serveur.
 * @returns `restarted`, ou la raison du refus.
 * @throws Toute erreur inattendue d'un port est propagée ; un compteur
 *   indisponible donne `unavailable`.
 * @example
 * ```ts
 * const result = await restartAbandonedSignup(await createKeyDependencies(), context);
 * if (result.outcome === 'restarted') { redirect('/bienvenue/cles'); }
 * ```
 */
export async function restartAbandonedSignup(
  dependencies: KeyDependencies,
  context: RequestContext,
): Promise<RestartSignupOutcome> {
  try {
    const authorization = await authorizeKeyOperation(dependencies, context, 'device_verification');
    if (!('session' in authorization)) {
      return authorization;
    }
    const { session } = authorization;
    const reset = await dependencies.verification.resetAbandonedSignup(
      session.userId,
      session.sessionId,
    );
    if (reset === 'refused') {
      return { outcome: 'not_allowed' };
    }
    if (reset === 'failed') {
      return { outcome: 'unavailable' };
    }
    await notifyAccountHolder(dependencies, session.userId, 'signup_reset');
    return { outcome: 'restarted' };
  } catch (error) {
    if (error instanceof AttemptLimiterError) {
      return { outcome: 'unavailable' };
    }
    throw error;
  }
}
