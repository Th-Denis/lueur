'use server';

/**
 * Actions serveur des clés : amorçage (étape 3c-1), restauration sur un
 * nouvel appareil et reprise d'une inscription abandonnée (étape 3c-2).
 *
 * Ces actions sont appelées par les composants clients des pages
 * « /bienvenue/cles » et « /bienvenue/reprise », avec des valeurs encodées en
 * base64url. Elles ne reçoivent jamais de clé privée ni la phrase de
 * récupération (règle 1) : seulement les clés publiques, la sauvegarde
 * chiffrée et la signature du défi ; elles ne renvoient que la sauvegarde
 * CHIFFRÉE. Protection CSRF native des actions serveur (Origin comparé à Host) ;
 * entrées revalidées par Zod dans les cas d'usage (règle 13).
 *
 * Pourquoi `input: unknown` : une action serveur est un point d'entrée HTTP
 * public, appelable avec n'importe quel corps ; le type déclaré n'engage pas
 * l'appelant, seule la validation Zod compte.
 *
 * Rien n'est journalisé ici ; les réponses sont des codes fermés, sans détail
 * de la base (règle 5).
 */
import { bytesToBase64Url } from '@lueur/core';

import { readRequestContext } from '../../auth/interface/composition';
import {
  deliverKeyBackupToDevice,
  reportUnrecognizedKeys,
  requestSignupResumeLink,
  restartAbandonedSignup,
} from '../application/key-recovery';
import {
  completeDeviceVerification,
  publishFirstKeySet,
  requestDeviceChallenge,
} from '../application/key-setup';
import { createKeyDependencies } from './composition';

/** Réponse d'une action, sans donnée sensible (codes fermés). */
export type KeyActionResult =
  | { readonly status: 'ok' }
  | {
      readonly status: 'error';
      /** Motif, dans une liste fermée, traduit en message par le client. */
      readonly reason:
        | 'invalid_input'
        | 'key_set_exists'
        | 'bootstrap_closed'
        | 'expired'
        | 'rejected'
        | 'no_keys'
        | 'no_backup'
        | 'not_allowed'
        | 'already_verified'
        | 'not_signed_in'
        | 'mfa_required'
        | 'throttled'
        | 'unavailable';
    };

/**
 * Publie le premier jeu de clés et sa sauvegarde chiffrée.
 *
 * @param input - Clés publiques, sauvegarde (base64url) et paramètres
 *   Argon2id (sel en hexadécimal).
 * @returns Le résultat, `ok` ou un motif de la liste fermée.
 * @throws {ServerConfigurationError} si la configuration du serveur est
 *   invalide ; toute autre erreur inattendue est propagée sans détail.
 */
export async function publishKeysAction(input: unknown): Promise<KeyActionResult> {
  const result = await publishFirstKeySet(
    await createKeyDependencies(),
    await readRequestContext(),
    input,
  );
  return result.outcome === 'published'
    ? { status: 'ok' }
    : { status: 'error', reason: result.outcome };
}

/** Défi à signer, encodé pour le client. */
export type ChallengeActionResult =
  | {
      readonly status: 'ok';
      readonly userId: string;
      readonly sessionId: string;
      readonly challenge: string;
    }
  | Extract<KeyActionResult, { status: 'error' }>;

/**
 * Demande un défi de vérification pour l'appareil de la session.
 *
 * Le compte et la session renvoyés sont ceux du JWT vérifié : le client en a
 * besoin pour signer le message canonique, et le serveur ne les relira
 * jamais depuis le client.
 *
 * @returns Le défi, ou le motif du refus (`already_verified` si l'appareil
 *   l'est déjà).
 * @throws {ServerConfigurationError} si la configuration du serveur est
 *   invalide.
 */
export async function requestChallengeAction(): Promise<ChallengeActionResult> {
  const result = await requestDeviceChallenge(
    await createKeyDependencies(),
    await readRequestContext(),
  );
  if (result.outcome !== 'issued') {
    return { status: 'error', reason: result.outcome };
  }
  return {
    status: 'ok',
    userId: result.challenge.userId,
    sessionId: result.challenge.sessionId,
    challenge: bytesToBase64Url(result.challenge.challenge),
  };
}

/**
 * Envoie la signature du défi ; l'appareil devient vérifié si elle est valide.
 *
 * @param input - Défi et signature (base64url).
 * @returns Le résultat, `ok` ou un motif de la liste fermée.
 * @throws {ServerConfigurationError} si la configuration du serveur est
 *   invalide.
 */
export async function verifyDeviceAction(input: unknown): Promise<KeyActionResult> {
  const result = await completeDeviceVerification(
    await createKeyDependencies(),
    await readRequestContext(),
    input,
  );
  return result.outcome === 'verified'
    ? { status: 'ok' }
    : { status: 'error', reason: result.outcome };
}

/** Sauvegarde chiffrée remise au navigateur, encodée pour le client. */
export type BackupActionResult =
  | {
      readonly status: 'ok';
      /** Enveloppe chiffrée v1 (base64url), illisible sans la phrase. */
      readonly envelope: string;
      /** Paramètres Argon2id (sel en hexadécimal). */
      readonly kdfParams: {
        readonly algorithm: 'argon2id13';
        readonly opsLimit: number;
        readonly memLimitBytes: number;
        readonly salt: string;
      };
    }
  | Extract<KeyActionResult, { status: 'error' }>;

/**
 * Remet la sauvegarde chiffrée du jeu actif à l'appareil de la session
 * (nouvel appareil, étape 3c-2). Le titulaire est prévenu par email.
 *
 * @returns La sauvegarde chiffrée, ou le motif du refus.
 * @throws {ServerConfigurationError} si la configuration du serveur est
 *   invalide.
 */
export async function deliverBackupAction(): Promise<BackupActionResult> {
  const result = await deliverKeyBackupToDevice(
    await createKeyDependencies(),
    await readRequestContext(),
  );
  if (result.outcome !== 'delivered') {
    return { status: 'error', reason: result.outcome };
  }
  return {
    status: 'ok',
    envelope: bytesToBase64Url(result.backup.envelope),
    kdfParams: result.backup.kdfParams,
  };
}

/**
 * Envoie un lien de reprise à l'adresse du compte (inscription abandonnée).
 *
 * @returns `ok` si le lien est parti, ou le motif du refus.
 * @throws {ServerConfigurationError} si la configuration du serveur est
 *   invalide.
 */
export async function requestResumeLinkAction(): Promise<KeyActionResult> {
  const result = await requestSignupResumeLink(
    await createKeyDependencies(),
    await readRequestContext(),
  );
  return result.outcome === 'requested'
    ? { status: 'ok' }
    : { status: 'error', reason: result.outcome };
}

/**
 * Reprend l'inscription depuis la session ouverte par le lien de reprise :
 * efface les clés jamais prouvées et rouvre la création des clés.
 *
 * @returns `ok` si l'inscription est reprise, ou le motif du refus
 *   (`not_allowed` : lien trop ancien, ou inscription non abandonnée).
 * @throws {ServerConfigurationError} si la configuration du serveur est
 *   invalide.
 */
export async function restartSignupAction(): Promise<KeyActionResult> {
  const result = await restartAbandonedSignup(
    await createKeyDependencies(),
    await readRequestContext(),
  );
  return result.outcome === 'restarted'
    ? { status: 'ok' }
    : { status: 'error', reason: result.outcome };
}

/**
 * Signale des clés publiées que le titulaire ne reconnaît pas (« Je n'ai
 * jamais créé de phrase ») : email d'alerte au titulaire.
 *
 * @returns `ok` si le signalement est fait, ou le motif du refus.
 * @throws {ServerConfigurationError} si la configuration du serveur est
 *   invalide.
 */
export async function reportUnrecognizedKeysAction(): Promise<KeyActionResult> {
  const result = await reportUnrecognizedKeys(
    await createKeyDependencies(),
    await readRequestContext(),
  );
  return result.outcome === 'reported'
    ? { status: 'ok' }
    : { status: 'error', reason: result.outcome };
}
