/**
 * Cas d'usage de la gestion des appareils (étape 3d) : liste des appareils du
 * compte, réauthentification par le mot de passe sans nouvelle session, et
 * déconnexion d'un autre appareil.
 *
 * Contrôles, dans cet ordre, pour chaque opération :
 * 1. session vérifiée (identité tirée du JWT, jamais du corps de la requête,
 *    ADR 0008, N3) ;
 * 2. étape MFA revérifiée (`aal2` si le compte l'a activée) : une action
 *    serveur s'appelle sans passer par sa page (3b-2, D3) ;
 * 3. entrée validée par Zod (règle 13).
 *
 * Déconnecter un autre appareil : la décision appartient à la base (trigger
 * `private.devices_apply_rules`) : appareil courant vérifié, premier facteur
 * de moins de 10 minutes (claim `amr` OU preuve de réauthentification de la
 * session courante, ADR 0012), et `aal2` si MFA. Ce module ne fait que
 * traduire son refus en « réauthentification demandée ».
 *
 * Réauthentification (ADR 0012, « À faire en 3d » de l'ADR 0008) : sans elle,
 * l'utilisateur devait se reconnecter, ce qui crée une session, donc un
 * nouvel appareil (une place sur les 10 par 24 h) à vérifier par la phrase de
 * récupération. Ici, le mot de passe (et le code TOTP si MFA) ouvre une
 * session de PREUVE jetable ; la base la vérifie, la supprime et attache la
 * preuve à la session COURANTE. Chaque essai compte sur les compteurs de
 * connexion (`sign_in`) et de l'étape MFA (`mfa_verify`), AVANT l'appel à
 * Supabase Auth.
 */
import {
  DEFAULT_TIMEZONE,
  deviceRevocationInputSchema,
  reauthenticationInputSchema,
} from '@lueur/core';

import { reportTechnicalEvent } from '../../../server/observability/technical-events';
import { AttemptLimiterError } from '../../../server/security/attempt-limiter';
import { reserveSignInAttempts } from '../../auth/application/account-security';
import {
  checkSecondFactor,
  claimTotpCode,
  clearMfaAttempts,
  readMfaState,
  removeUnknownFactors,
  reserveMfaAttempt,
} from '../../auth/application/mfa';
import type { RequestContext, VerifiedSession } from '../../auth/application/ports';
import { sendSecurityAlert } from '../../auth/application/security-alerts';
import type { DeviceDependencies, DeviceSummary, ProofTotp } from './ports';

/** Refus communs aux opérations sur les appareils. */
export type DeviceRefusal =
  | { readonly outcome: 'not_signed_in' }
  | { readonly outcome: 'mfa_required' }
  | { readonly outcome: 'unavailable' };

/**
 * Session vérifiée et étape MFA satisfaite.
 *
 * @param dependencies - Ports d'infrastructure.
 * @returns La session, ou le refus à renvoyer (`unavailable` si l'état de la
 *   MFA ne peut pas être lu : refus fermé).
 */
async function requireDeviceSession(
  dependencies: DeviceDependencies,
): Promise<{ readonly session: VerifiedSession } | DeviceRefusal> {
  const session = await dependencies.auth.authProvider.getVerifiedSession();
  if (session === null) {
    return { outcome: 'not_signed_in' };
  }
  const secondFactor = await checkSecondFactor(dependencies.auth, session);
  if (secondFactor !== 'satisfied') {
    return { outcome: secondFactor === 'mfa_required' ? 'mfa_required' : 'unavailable' };
  }
  return { session };
}

/** Résultat de la lecture des appareils. */
export type DeviceListOutcome =
  | {
      readonly outcome: 'listed';
      readonly devices: readonly DeviceSummary[];
      /** Fuseau d'affichage (profil, ou fuseau par défaut s'il est illisible). */
      readonly timezone: string;
    }
  | DeviceRefusal;

/**
 * Liste les appareils actifs du compte.
 *
 * La RLS ne montre les autres appareils du compte qu'à un appareil vérifié ;
 * la page qui appelle ce cas d'usage l'exige déjà (garde des clés).
 *
 * @param dependencies - Ports d'infrastructure.
 * @returns Les appareils et le fuseau d'affichage, ou le refus (`unavailable`
 *   si la base ne répond pas).
 * @throws Toute erreur inattendue d'un port est propagée sans détail.
 * @example
 * ```ts
 * const result = await listAccountDevices(await createDeviceDependencies());
 * if (result.outcome === 'listed') render(result.devices, result.timezone);
 * ```
 */
export async function listAccountDevices(
  dependencies: DeviceDependencies,
): Promise<DeviceListOutcome> {
  const authorization = await requireDeviceSession(dependencies);
  if (!('session' in authorization)) {
    return authorization;
  }
  const [devices, timezone] = await Promise.all([
    dependencies.devices.listActive(authorization.session),
    dependencies.devices.readTimezone(authorization.session),
  ]);
  if (devices === null) {
    return { outcome: 'unavailable' };
  }
  // Un fuseau illisible ne gêne que l'affichage : fuseau par défaut.
  return { outcome: 'listed', devices, timezone: timezone ?? DEFAULT_TIMEZONE };
}

/** Résultat d'une réauthentification. */
export type ReauthenticationOutcome =
  | { readonly outcome: 'reauthenticated' }
  | { readonly outcome: 'invalid_input' }
  /** Le compte a la MFA : le code TOTP est exigé en plus du mot de passe. */
  | { readonly outcome: 'code_required' }
  /** Mot de passe ou code incorrect (indistincts), ou code déjà présenté. */
  | { readonly outcome: 'rejected' }
  | { readonly outcome: 'throttled' }
  | DeviceRefusal;

/**
 * Prouve le mot de passe (et le code TOTP si le compte a la MFA) et attache
 * une preuve de réauthentification, valable 10 minutes, à la session
 * courante, sans la remplacer.
 *
 * Ordre : contrôles communs, Zod, état de la MFA, email du compte (Supabase
 * Auth, jamais la requête), tentative réservée sur les compteurs de connexion
 * (`sign_in`) puis, si MFA, sur ceux de l'étape MFA (`mfa_verify`) et
 * réclamation du code (anti-rejeu, GoTrue acceptant un code rejoué) ;
 * ouverture de la session de preuve ; enfin la base vérifie cette session
 * (mot de passe, TOTP si MFA, moins de 10 minutes), la supprime et
 * enregistre la preuve. Pourquoi la base vérifie : elle ne croit pas le
 * serveur sur parole, et la règle de l'ADR 0008 (une session `aal2` ancienne
 * ne suffit pas, il faut un premier facteur frais ET le TOTP) reste aussi
 * stricte qu'avec une nouvelle connexion (relecture data-architect 3d).
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête.
 * @param input - Corps de la requête (`{ currentPassword, code? }`), non fiable.
 * @returns Le résultat ; `unavailable` si un port ne répond pas (refus fermé).
 * @throws Toute erreur inattendue d'un port, autre que la panne du compteur
 *   (`AttemptLimiterError`, traduite en `unavailable`), est propagée sans
 *   détail.
 * @example
 * ```ts
 * const result = await reauthenticateWithPassword(deps, context, {
 *   currentPassword,
 *   code, // exigé si le compte a la MFA (sinon `code_required`)
 * });
 * ```
 */
export async function reauthenticateWithPassword(
  dependencies: DeviceDependencies,
  context: RequestContext,
  input: unknown,
): Promise<ReauthenticationOutcome> {
  const authorization = await requireDeviceSession(dependencies);
  if (!('session' in authorization)) {
    return authorization;
  }
  const { session } = authorization;
  const parsed = reauthenticationInputSchema.safeParse(input);
  if (!parsed.success) {
    return { outcome: 'invalid_input' };
  }
  const { auth } = dependencies;
  const mfaState = await readMfaState(auth, session);
  if (mfaState === null) {
    return { outcome: 'unavailable' };
  }
  // Relecture de sécurité 3d, N1 : la base exige le TOTP dès qu'un facteur
  // VÉRIFIÉ existe, même inconnu de notre registre (enrôlé directement
  // auprès de GoTrue, par exemple par une session volée). On les retire
  // d'abord, comme à la connexion (ADR 0010) : sinon toute preuve serait
  // refusée et le titulaire ne pourrait plus déconnecter l'appareil volé.
  if (!(await removeUnknownFactors(auth, context, session, mfaState.unknownFactorIds))) {
    return { outcome: 'unavailable' };
  }
  const factorId = mfaState.knownFactorId;
  const code = parsed.data.code;
  if (factorId !== null && code === undefined) {
    // Rien n'est compté : aucun secret n'a été essayé.
    return { outcome: 'code_required' };
  }
  const email = await auth.administration.getEmail(session.userId);
  if (email === null) {
    return { outcome: 'unavailable' };
  }
  // Normalisé comme à la connexion, pour partager le même compteur.
  const normalizedEmail = email.trim().toLowerCase();
  const emailSubject = auth.hasher.hashAttemptSubject('email', normalizedEmail);
  const ipHash = auth.hasher.hashAuditIp(context.clientIp);
  try {
    if (
      (await reserveSignInAttempts(auth, context, session.userId, emailSubject)) === 'throttled'
    ) {
      return { outcome: 'throttled' };
    }
    let totp: ProofTotp | null = null;
    if (factorId !== null && code !== undefined) {
      if (!(await reserveMfaAttempt(auth, context, session))) {
        return { outcome: 'throttled' };
      }
      const claim = await claimTotpCode(auth, session, code);
      if (claim === 'failed') {
        return { outcome: 'unavailable' };
      }
      if (claim === 'replayed') {
        // Code déjà présenté : refusé comme un code faux, sans appel à GoTrue.
        await auth.audit.record({
          event: 'sign_in_failed',
          actorId: null,
          targetId: session.userId,
          ipHash,
        });
        return { outcome: 'rejected' };
      }
      totp = { factorId, code };
    }
    const proof = await dependencies.proofSessions.open(
      normalizedEmail,
      parsed.data.currentPassword,
      totp,
    );
    if (proof.outcome === 'rejected') {
      await auth.audit.record({
        event: 'sign_in_failed',
        actorId: null,
        targetId: session.userId,
        ipHash,
      });
      return { outcome: 'rejected' };
    }
    if (proof.outcome === 'unavailable') {
      return { outcome: 'unavailable' };
    }
    let recorded: Awaited<ReturnType<typeof dependencies.reauthentications.record>>;
    try {
      recorded = await dependencies.reauthentications.record(
        session.userId,
        session.sessionId,
        proof.proofSessionId,
      );
    } catch (error) {
      // Erreur inattendue : la session de preuve ne doit pas survivre.
      await proof.discard();
      throw error;
    }
    if (recorded !== 'recorded') {
      // La base supprime la session de preuve même quand elle la refuse ;
      // en cas de panne, elle peut rester ouverte. On la ferme donc dans les
      // deux cas (refus ou panne) : sans effet si la base l'a déjà supprimée
      // (supabase-js ignore la réponse « session introuvable » à la
      // déconnexion). Pas de ligne de journal sur un refus : le mot de passe
      // était juste, ce n'est pas un signal d'attaque, et la cause (panne,
      // course avec une déconnexion) n'est pas une décision de l'utilisateur.
      await proof.discard();
      return { outcome: 'unavailable' };
    }
  } catch (error) {
    if (error instanceof AttemptLimiterError) {
      return { outcome: 'unavailable' };
    }
    throw error;
  }
  // Preuve enregistrée : effacement des compteurs, comme après une connexion
  // réussie. Une panne ici ne doit pas faire échouer la preuve.
  try {
    await auth.limiter.clear('sign_in', emailSubject);
  } catch (error) {
    if (!(error instanceof AttemptLimiterError)) {
      throw error;
    }
    reportTechnicalEvent('warn', 'attempt_limiter_unavailable');
  }
  if (factorId !== null) {
    await clearMfaAttempts(auth, session);
  }
  // Relecture de sécurité 3d, N2 : une preuve obtenue est journalisée, car
  // elle précède une éventuelle déconnexion hostile des autres appareils.
  await auth.audit.record({
    event: 'sign_in_succeeded',
    actorId: session.userId,
    targetId: session.userId,
    ipHash,
  });
  return { outcome: 'reauthenticated' };
}

/** Résultat d'une déconnexion d'appareil. */
export type DeviceRevocationOutcome =
  | { readonly outcome: 'revoked' }
  | { readonly outcome: 'invalid_input' }
  /** Appareil inconnu, d'un autre compte, déjà déconnecté, ou appareil courant. */
  | { readonly outcome: 'not_found' }
  /** La base exige une authentification plus récente (voir l'en-tête). */
  | { readonly outcome: 'reauthentication_required' }
  | DeviceRefusal;

/**
 * Déconnecte un autre appareil du compte, puis prévient le titulaire par
 * email (texte fixe, sans nom d'appareil ni lieu : règle 10).
 *
 * La base supprime la session de l'appareil (et ses refresh tokens) et
 * journalise la révocation ; l'appareil perd l'accès aux données tout de
 * suite (RLS), sans attendre l'expiration de son JWT.
 *
 * L'email `device_revoked` passe par `sendSecurityAlert` : au plus 5 par
 * 24 h pour ce compte (ADR 0023, D1) ; au-delà, la déconnexion a lieu sans
 * email (signalé `security_mail_capped`).
 *
 * @param dependencies - Ports d'infrastructure.
 * @param input - Corps de la requête (`{ deviceId }`), non fiable.
 * @returns Le résultat ; `unavailable` si la base ne répond pas. Un échec
 *   d'envoi de l'email, ou le plafond atteint, ne change pas le résultat (la
 *   déconnexion est faite).
 * @throws Toute erreur inattendue d'un port est propagée sans détail.
 * @example
 * ```ts
 * const result = await revokeOtherDevice(deps, { deviceId });
 * if (result.outcome === 'reauthentication_required') askForPassword();
 * ```
 */
export async function revokeOtherDevice(
  dependencies: DeviceDependencies,
  input: unknown,
): Promise<DeviceRevocationOutcome> {
  const authorization = await requireDeviceSession(dependencies);
  if (!('session' in authorization)) {
    return authorization;
  }
  const { session } = authorization;
  const parsed = deviceRevocationInputSchema.safeParse(input);
  if (!parsed.success) {
    return { outcome: 'invalid_input' };
  }
  const result = await dependencies.devices.revokeOther(session, parsed.data.deviceId);
  if (result === 'failed') {
    return { outcome: 'unavailable' };
  }
  if (result !== 'revoked') {
    return { outcome: result };
  }
  // L'alerte suit la base, jamais l'inverse : elle ne décrit qu'une
  // déconnexion réellement faite (même principe que la relecture 3c-2, N1).
  // Alerte plafonnée par compte et par type (ADR 0023, D1).
  await sendSecurityAlert(dependencies.auth, session.userId, 'device_revoked');
  return { outcome: 'revoked' };
}
