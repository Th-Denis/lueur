/**
 * Cas d'usage de l'amorçage des clés (étape 3c-1) : publication du premier
 * jeu de clés et de sa sauvegarde, défi de vérification de l'appareil.
 *
 * Parcours (ADR 0008 et 0011) :
 * 1. le navigateur génère les clés, la phrase et la sauvegarde chiffrée ;
 *    il garde les clés privées dans son coffre local (IndexedDB) ;
 * 2. `publishFirstKeySet` publie les clés PUBLIQUES et la sauvegarde
 *    CHIFFRÉE, sous RLS, pendant la fenêtre d'amorçage (1 h après la
 *    confirmation de l'email, appareil non vérifié) ;
 * 3. `requestDeviceChallenge` tire un défi (32 octets, 5 minutes, usage
 *    unique) lié au compte et à la session ;
 * 4. le navigateur le signe avec sa clé privée Ed25519 ;
 * 5. `completeDeviceVerification` consomme le défi AVANT de vérifier la
 *    signature (un essai faux « brûle » le défi), vérifie avec la clé
 *    publique active, puis marque l'appareil comme vérifié.
 *
 * Règles communes : identité tirée du JWT vérifié (N3), étape MFA revérifiée
 * (une action serveur s'appelle sans sa page), compteur `device_verification`
 * par IP puis par compte AVANT toute opération, refus fermé si le compteur
 * est indisponible.
 *
 * Résultats en liste fermée, sans détail de la base ni donnée sensible
 * (règle 5) : l'interface les traduit en messages fixes. Décisions :
 * ADR 0011.
 */
import { deviceChallengeResponseSchema, keyPublicationInputSchema } from '@lueur/core';

import { AttemptLimiterError } from '../../../server/security/attempt-limiter';
import { checkSecondFactor } from '../../auth/application/mfa';
import type { RequestContext, VerifiedSession } from '../../auth/application/ports';
import type { FirstKeySet, KeyDependencies } from './ports';

/** Refus communs aux trois opérations. */
type CommonRefusal =
  | { readonly outcome: 'not_signed_in' }
  | { readonly outcome: 'mfa_required' }
  | { readonly outcome: 'throttled' }
  | { readonly outcome: 'unavailable' };

/**
 * Contrôles communs : session vérifiée, étape MFA, réservation d'une tentative.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête.
 * @returns La session, ou le refus à renvoyer.
 * @throws {AttemptLimiterError} si le compteur est indisponible.
 */
async function authorize(
  dependencies: KeyDependencies,
  context: RequestContext,
): Promise<{ readonly session: VerifiedSession } | CommonRefusal> {
  const { auth } = dependencies;
  const session = await auth.authProvider.getVerifiedSession();
  if (session === null) {
    return { outcome: 'not_signed_in' };
  }
  const secondFactor = await checkSecondFactor(auth, session);
  if (secondFactor !== 'satisfied') {
    return { outcome: secondFactor === 'mfa_required' ? 'mfa_required' : 'unavailable' };
  }
  // IP d'abord, puis compte : un attaquant qui multiplie les comptes depuis
  // une même IP est arrêté par le premier compteur ; le second protège un
  // compte attaqué depuis plusieurs IP. Le compte est celui de la session
  // authentifiée : un tiers ne peut pas épuiser le compteur d'autrui.
  for (const [kind, subjectHash] of [
    ['ip', auth.hasher.hashAttemptSubject('ip', context.clientIp)],
    ['identifier', auth.hasher.hashAttemptSubject('account', session.userId)],
  ] as const) {
    if (!(await auth.limiter.consume('device_verification', kind, subjectHash)).allowed) {
      return { outcome: 'throttled' };
    }
  }
  return { session };
}

/**
 * Compare deux suites d'octets (clés publiques : aucune donnée secrète, la
 * comparaison n'a pas besoin d'être à temps constant).
 *
 * @param left - Premières valeurs.
 * @param right - Secondes valeurs.
 * @returns `true` si elles sont identiques.
 */
function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

/** Résultat de la publication du premier jeu de clés. */
export type PublishKeysOutcome =
  /** Clés et sauvegarde enregistrées (ou déjà enregistrées à l'identique). */
  | { readonly outcome: 'published' }
  | { readonly outcome: 'invalid_input' }
  /** Un AUTRE jeu de clés existe déjà : arrêter et alerter (premier jeu usurpé ?). */
  | { readonly outcome: 'key_set_exists' }
  /** Fenêtre d'amorçage close ou appareil vérifié existant (RLS). */
  | { readonly outcome: 'bootstrap_closed' }
  | CommonRefusal;

/**
 * Publie le premier jeu de clés publiques et la sauvegarde chiffrée.
 *
 * Idempotente : si le même jeu est déjà publié (nouvel essai après une panne
 * entre les deux écritures), seule la sauvegarde manquante est déposée ; sa
 * présence est vérifiée par `active_key_backup_exists` (service_role), car la
 * RLS la cache avant la vérification de l'appareil.
 *
 * Pourquoi ne pas vérifier l'appareil ici : la publication prouve seulement
 * que l'appareil connaît des clés PUBLIQUES ; la possession de la clé privée
 * est prouvée ensuite par le défi signé.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP, heure du serveur.
 * @param request - Champs du formulaire (base64url, revalidés par Zod).
 * @returns Le résultat ; `key_set_exists` si un AUTRE jeu est déjà publié.
 * @throws Toute erreur inattendue d'un port est propagée (l'action serveur
 *   échoue sans détail) ; un compteur indisponible donne `unavailable`.
 * @example
 * ```ts
 * const result = await publishFirstKeySet(await createKeyDependencies(), context, input);
 * if (result.outcome === 'key_set_exists') { alerterLeTitulaire(); }
 * ```
 */
export async function publishFirstKeySet(
  dependencies: KeyDependencies,
  context: RequestContext,
  request: unknown,
): Promise<PublishKeysOutcome> {
  try {
    const authorization = await authorize(dependencies, context);
    if (!('session' in authorization)) {
      return authorization;
    }
    const { session } = authorization;
    const parsed = keyPublicationInputSchema.safeParse(request);
    if (!parsed.success) {
      return { outcome: 'invalid_input' };
    }
    const keySet: FirstKeySet = parsed.data;
    const status = await dependencies.keys.getStatus(session);
    if (status === null) {
      return { outcome: 'unavailable' };
    }
    if (status.activeSigningPublicKey !== null) {
      const sameSet =
        sameBytes(status.activeSigningPublicKey, keySet.signingPublicKey) &&
        status.activeEncryptionPublicKey !== null &&
        sameBytes(status.activeEncryptionPublicKey, keySet.encryptionPublicKey);
      if (!sameSet) {
        return { outcome: 'key_set_exists' };
      }
      // Même jeu (nouvel essai après une panne) : la sauvegarde est-elle déjà
      // déposée ? La RLS la cache avant la vérification (relecture 3c-1, N2).
      const exists = await dependencies.verification.activeKeyBackupExists(session.userId);
      if (exists === null) {
        return { outcome: 'unavailable' };
      }
      if (exists) {
        return { outcome: 'published' };
      }
    } else {
      const inserted = await dependencies.keys.insertKeySet(session, keySet);
      if (inserted === 'refused') {
        return { outcome: 'bootstrap_closed' };
      }
      if (inserted === 'conflict') {
        return { outcome: 'key_set_exists' };
      }
      if (inserted === 'failed') {
        return { outcome: 'unavailable' };
      }
    }
    const backup = await dependencies.keys.insertBackup(session, keySet);
    switch (backup) {
      case 'written':
        return { outcome: 'published' };
      case 'refused': {
        // 42501 : fenêtre close, ou sauvegarde déposée entre-temps (requête
        // parallèle). Seule la base peut trancher.
        const exists = await dependencies.verification.activeKeyBackupExists(session.userId);
        if (exists === null) {
          return { outcome: 'unavailable' };
        }
        return { outcome: exists ? 'published' : 'bootstrap_closed' };
      }
      case 'conflict':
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

/** Défi à signer par le navigateur. */
export interface IssuedChallenge {
  /** Compte, tiré du JWT vérifié (renvoyé pour construire le message signé). */
  readonly userId: string;
  /** Session, tirée du JWT vérifié. */
  readonly sessionId: string;
  /** Valeur aléatoire de 32 octets, enregistrée en base pour 5 minutes. */
  readonly challenge: Uint8Array;
}

/** Résultat d'une demande de défi. */
export type RequestChallengeOutcome =
  | { readonly outcome: 'issued'; readonly challenge: IssuedChallenge }
  /** Aucune clé publiée : rien à prouver. */
  | { readonly outcome: 'no_keys' }
  /** Appareil déjà vérifié. */
  | { readonly outcome: 'already_verified' }
  | CommonRefusal;

/**
 * Tire et enregistre un défi de vérification pour l'appareil de la session.
 *
 * Un nouveau défi remplace le défi encore ouvert de la même session
 * (`issue_device_challenge`) : redemander un défi n'en accumule pas.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP, heure du serveur.
 * @returns Le défi, ou la raison du refus.
 * @throws Toute erreur inattendue d'un port est propagée ; un compteur
 *   indisponible donne `unavailable`.
 */
export async function requestDeviceChallenge(
  dependencies: KeyDependencies,
  context: RequestContext,
): Promise<RequestChallengeOutcome> {
  try {
    const authorization = await authorize(dependencies, context);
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
    const challenge = dependencies.challengeCrypto.generateDeviceChallenge();
    if (
      !(await dependencies.verification.issueChallenge(
        session.userId,
        session.sessionId,
        challenge,
      ))
    ) {
      return { outcome: 'unavailable' };
    }
    return {
      outcome: 'issued',
      challenge: { userId: session.userId, sessionId: session.sessionId, challenge },
    };
  } catch (error) {
    if (error instanceof AttemptLimiterError) {
      return { outcome: 'unavailable' };
    }
    throw error;
  }
}

/** Résultat de la vérification de l'appareil. */
export type CompleteVerificationOutcome =
  | { readonly outcome: 'verified' }
  | { readonly outcome: 'invalid_input' }
  /** Défi inconnu, déjà servi, expiré ou d'une autre session : en redemander un. */
  | { readonly outcome: 'expired' }
  /** Signature fausse : l'appareil ne détient pas la clé active. */
  | { readonly outcome: 'rejected' }
  | { readonly outcome: 'no_keys' }
  | CommonRefusal;

/**
 * Vérifie la signature du défi et marque l'appareil comme vérifié.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP, heure du serveur.
 * @param request - Défi et signature (base64url, revalidés par Zod).
 * @returns Le résultat : `expired` si le défi n'est plus consommable,
 *   `rejected` si la signature ne vérifie pas avec la clé active.
 * @throws Toute erreur inattendue d'un port est propagée ; un compteur
 *   indisponible donne `unavailable`.
 * @example
 * ```ts
 * const result = await completeDeviceVerification(dependencies, context, { challenge, signature });
 * ```
 */
export async function completeDeviceVerification(
  dependencies: KeyDependencies,
  context: RequestContext,
  request: unknown,
): Promise<CompleteVerificationOutcome> {
  try {
    const authorization = await authorize(dependencies, context);
    if (!('session' in authorization)) {
      return authorization;
    }
    const { session } = authorization;
    const parsed = deviceChallengeResponseSchema.safeParse(request);
    if (!parsed.success) {
      return { outcome: 'invalid_input' };
    }
    const { challenge, signature } = parsed.data;
    // Consommé AVANT la vérification : un défi ne sert qu'à un seul essai.
    const consumption = await dependencies.verification.consumeChallenge(
      session.userId,
      session.sessionId,
      challenge,
    );
    if (consumption === 'failed') {
      return { outcome: 'unavailable' };
    }
    if (consumption === 'invalid') {
      return { outcome: 'expired' };
    }
    const status = await dependencies.keys.getStatus(session);
    if (status === null) {
      return { outcome: 'unavailable' };
    }
    if (status.activeSigningPublicKey === null) {
      return { outcome: 'no_keys' };
    }
    // Compte et session tirés du JWT vérifié, jamais du client.
    const valid = dependencies.challengeCrypto.verifyDeviceChallenge(
      { userId: session.userId, sessionId: session.sessionId, challenge },
      signature,
      status.activeSigningPublicKey,
    );
    if (!valid) {
      return { outcome: 'rejected' };
    }
    if (!(await dependencies.verification.markDeviceVerified(session.userId, session.sessionId))) {
      return { outcome: 'unavailable' };
    }
    // Compteur du compte effacé après un succès (pas celui de l'IP) : le
    // titulaire qui vient de prouver sa clé n'a pas à subir ses essais passés.
    try {
      await dependencies.auth.limiter.clear(
        'device_verification',
        dependencies.auth.hasher.hashAttemptSubject('account', session.userId),
      );
    } catch (error) {
      // L'appareil est vérifié : l'effacement du compteur n'est qu'un confort.
      if (!(error instanceof AttemptLimiterError)) {
        throw error;
      }
    }
    return { outcome: 'verified' };
  } catch (error) {
    if (error instanceof AttemptLimiterError) {
      return { outcome: 'unavailable' };
    }
    throw error;
  }
}
