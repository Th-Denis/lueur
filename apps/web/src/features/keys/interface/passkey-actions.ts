'use server';

/**
 * Actions serveur des sauvegardes par passkey (ADR 0032, PR 2).
 *
 * Point d'entrée public, appelable avec n'importe quel corps : chaque entrée
 * est revalidée par Zod (règle 13), le compte et la session viennent du JWT
 * vérifié, jamais du client. Les résultats sont fermés : aucun message de la
 * base, aucune enveloppe ni identifiant n'est renvoyé ou journalisé.
 */
import { passkeyBackupInputSchema, passkeyRemovalInputSchema } from '@lueur/core';

import { readRequestContext } from '../../auth/interface/composition';
import {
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
