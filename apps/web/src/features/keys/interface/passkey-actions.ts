'use server';

/**
 * Actions serveur des sauvegardes par passkey (ADR 0032) : gestion (PR 2)
 * et remise à un nouvel appareil (PR 3).
 *
 * Point d'entrée public, appelable avec n'importe quel corps : chaque entrée
 * est revalidée par Zod (règle 13), le compte et la session viennent du JWT
 * vérifié, jamais du client. Les résultats sont fermés : aucun message de la
 * base, aucune enveloppe ni identifiant n'est renvoyé ou journalisé.
 */
import { bytesToBase64Url, passkeyBackupInputSchema, passkeyRemovalInputSchema } from '@lueur/core';

import { readRequestContext } from '../../auth/interface/composition';
import {
  deliverPasskeyBackupToDevice,
  listPasskeyBackups,
  registerPasskeyBackup,
  removePasskeyBackup,
  type PasskeyBackupSummary,
} from '../application/passkey-backups';
import { createPasskeyDependencies } from './composition';

/** Résultat d'une écriture, fermé. */
export type PasskeyActionResult =
  | { readonly status: 'ok' }
  | {
      readonly status: 'error';
      readonly reason:
        | 'invalid'
        | 'stale_keys'
        | 'limit_reached'
        | 'not_verified'
        | 'not_signed_in'
        | 'mfa_required'
        | 'throttled'
        | 'unavailable';
    };

/**
 * Enregistre la sauvegarde par passkey chiffrée par le navigateur.
 *
 * @param input - `{ credentialId, envelope, signingPublicKey }` (base64url).
 * @returns `ok`, ou le motif du refus.
 * @throws {ServerConfigurationError} si la configuration est invalide.
 */
export async function registerPasskeyBackupAction(input: unknown): Promise<PasskeyActionResult> {
  const parsed = passkeyBackupInputSchema.safeParse(input);
  if (!parsed.success) {
    return { status: 'error', reason: 'invalid' };
  }
  const result = await registerPasskeyBackup(
    await createPasskeyDependencies(),
    await readRequestContext(),
    parsed.data,
  );
  return result.outcome === 'registered'
    ? { status: 'ok' }
    : { status: 'error', reason: result.outcome };
}

/**
 * Retire une passkey du compte.
 *
 * @param input - `{ credentialId }`.
 * @returns `ok` (aussi si elle n'existait pas), ou le motif du refus.
 * @throws {ServerConfigurationError} si la configuration est invalide.
 */
export async function removePasskeyBackupAction(input: unknown): Promise<PasskeyActionResult> {
  const parsed = passkeyRemovalInputSchema.safeParse(input);
  if (!parsed.success) {
    return { status: 'error', reason: 'invalid' };
  }
  const result = await removePasskeyBackup(
    await createPasskeyDependencies(),
    await readRequestContext(),
    parsed.data.credentialId,
  );
  return result.outcome === 'removed'
    ? { status: 'ok' }
    : { status: 'error', reason: result.outcome };
}

/** Résultat de la liste. */
export type PasskeyListResult =
  | { readonly status: 'ok'; readonly passkeys: readonly PasskeyBackupSummary[] }
  | {
      readonly status: 'error';
      readonly reason: 'not_verified' | 'not_signed_in' | 'mfa_required' | 'unavailable';
    };

/**
 * Liste les passkeys du compte (identifiants et dates, jamais d'enveloppe).
 *
 * @returns La liste, ou le motif du refus.
 * @throws {ServerConfigurationError} si la configuration est invalide.
 */
export async function listPasskeyBackupsAction(): Promise<PasskeyListResult> {
  const result = await listPasskeyBackups(await createPasskeyDependencies());
  return result.outcome === 'listed'
    ? { status: 'ok', passkeys: result.passkeys }
    : { status: 'error', reason: result.outcome };
}

/** Résultat de la remise par passkey. */
export type PasskeyDeliveryResult =
  | {
      readonly status: 'ok';
      /** Enveloppe chiffrée (base64url), illisible sans la passkey. */
      readonly envelope: string;
      /** Clé publique de signature du jeu actif (base64url), contrôle après déchiffrement. */
      readonly signingPublicKey: string;
      /** Clé publique de chiffrement du jeu actif (base64url), même contrôle. */
      readonly encryptionPublicKey: string;
    }
  | {
      readonly status: 'error';
      readonly reason:
        | 'invalid'
        | 'no_keys'
        | 'no_backup'
        | 'already_verified'
        | 'not_signed_in'
        | 'mfa_required'
        | 'throttled'
        | 'unavailable';
    };

/**
 * Remet l'enveloppe de la passkey utilisée à ce nouvel appareil (ADR 0032,
 * PR 3). Le titulaire est prévenu par email, comme pour la phrase.
 *
 * @param input - `{ credentialId }` de la passkey réellement utilisée.
 * @returns L'enveloppe et les clés publiques attendues, ou le motif du refus.
 * @throws {ServerConfigurationError} si la configuration est invalide.
 */
export async function deliverPasskeyBackupAction(input: unknown): Promise<PasskeyDeliveryResult> {
  // Même forme que le retrait (`{ credentialId }` seul, base64url borné) :
  // le schéma du retrait sert aussi ici.
  const parsed = passkeyRemovalInputSchema.safeParse(input);
  if (!parsed.success) {
    return { status: 'error', reason: 'invalid' };
  }
  const result = await deliverPasskeyBackupToDevice(
    await createPasskeyDependencies(),
    await readRequestContext(),
    parsed.data.credentialId,
  );
  if (result.outcome !== 'delivered') {
    return { status: 'error', reason: result.outcome };
  }
  return {
    status: 'ok',
    envelope: bytesToBase64Url(result.backup.envelope),
    signingPublicKey: bytesToBase64Url(result.backup.signingPublicKey),
    encryptionPublicKey: bytesToBase64Url(result.backup.encryptionPublicKey),
  };
}
