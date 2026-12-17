'use server';

/**
 * Actions serveur de l'ajout d'un appareil par QR code (ADR 0047, PR B).
 *
 * Point d'entrée public, appelable avec n'importe quel corps : chaque entrée
 * est revalidée par Zod (règle 13) ; le compte et la session viennent du JWT
 * vérifié, jamais du client. Les résultats sont fermés : aucun message de la
 * base n'est renvoyé, et rien n'est journalisé (ni clé, ni enveloppe, ni
 * identifiant de transfert).
 */
import {
  bytesToBase64Url,
  deviceTransferJoinInputSchema,
  deviceTransferRefInputSchema,
  deviceTransferSealInputSchema,
  deviceTransferStartInputSchema,
} from '@lueur/core';

import { readRequestContext } from '../../auth/interface/composition';
import {
  cancelDeviceTransfer,
  deliverDeviceTransfer,
  joinDeviceTransfer,
  pollDeviceTransfer,
  sealDeviceTransfer,
  startDeviceTransfer,
  type DevicePlatform,
} from '../application/device-transfers';
import { createDeviceTransferDependencies } from './composition';

/** Refus communs, plus l'entrée invalide. */
type CommonReason = 'invalid' | 'not_signed_in' | 'mfa_required' | 'throttled' | 'unavailable';

/** Résultat de l'ouverture. */
export type StartTransferResult =
  | { readonly status: 'ok'; readonly transferId: string; readonly expiresAt: string }
  | {
      readonly status: 'error';
      readonly reason: CommonReason | 'no_keys' | 'already_verified';
    };

/**
 * Ouvre un transfert pour ce nouvel appareil.
 *
 * @param input - `{ targetPublicKey }` (base64url, 32 octets).
 * @returns L'identifiant et l'échéance du transfert, ou le motif du refus.
 * @throws {ServerConfigurationError} si la configuration est invalide.
 */
export async function startDeviceTransferAction(input: unknown): Promise<StartTransferResult> {
  const parsed = deviceTransferStartInputSchema.safeParse(input);
  if (!parsed.success) {
    return { status: 'error', reason: 'invalid' };
  }
  const result = await startDeviceTransfer(
    await createDeviceTransferDependencies(),
    await readRequestContext(),
    parsed.data.targetPublicKey,
  );
  return result.outcome === 'started'
    ? { status: 'ok', transferId: result.transferId, expiresAt: result.expiresAt }
    : { status: 'error', reason: result.outcome };
}

/** Résultat de la jonction. */
export type JoinTransferResult =
  | {
      readonly status: 'ok';
      readonly deviceName: string;
      readonly devicePlatform: DevicePlatform;
      readonly deviceCreatedAt: string;
    }
  | { readonly status: 'error'; readonly reason: CommonReason | 'not_found' | 'not_verified' };

/**
 * Rejoint, depuis cet appareil vérifié, le transfert lu dans un QR code.
 *
 * @param input - `{ transferId, targetPublicKey, sourcePublicKey }`.
 * @returns L'appareil à ajouter (nom, plateforme, date d'ajout), ou le motif.
 * @throws {ServerConfigurationError} si la configuration est invalide.
 */
export async function joinDeviceTransferAction(input: unknown): Promise<JoinTransferResult> {
  const parsed = deviceTransferJoinInputSchema.safeParse(input);
  if (!parsed.success) {
    return { status: 'error', reason: 'invalid' };
  }
  const result = await joinDeviceTransfer(
    await createDeviceTransferDependencies(),
    await readRequestContext(),
    parsed.data,
  );
  return result.outcome === 'joined'
    ? {
        status: 'ok',
        deviceName: result.deviceName,
        devicePlatform: result.devicePlatform,
        deviceCreatedAt: result.deviceCreatedAt,
      }
    : { status: 'error', reason: result.outcome };
}

/** Résultat de l'interrogation. */
export type PollTransferResult =
  | {
      readonly status: 'ok';
      /** Clé publique de la source (base64url), `null` avant la jonction. */
      readonly sourcePublicKey: string | null;
      readonly sealed: boolean;
    }
  | { readonly status: 'error'; readonly reason: CommonReason | 'not_found' };

/**
 * Lit l'état du transfert ouvert par ce nouvel appareil.
 *
 * @param input - `{ transferId }`.
 * @returns La clé de la source (une fois jointe) et l'état du dépôt.
 * @throws {ServerConfigurationError} si la configuration est invalide.
 */
export async function pollDeviceTransferAction(input: unknown): Promise<PollTransferResult> {
  const parsed = deviceTransferRefInputSchema.safeParse(input);
  if (!parsed.success) {
    return { status: 'error', reason: 'invalid' };
  }
  const result = await pollDeviceTransfer(
    await createDeviceTransferDependencies(),
    await readRequestContext(),
    parsed.data.transferId,
  );
  if (result.outcome !== 'pending') {
    return { status: 'error', reason: result.outcome };
  }
  return {
    status: 'ok',
    sourcePublicKey:
      result.sourcePublicKey === null ? null : bytesToBase64Url(result.sourcePublicKey),
    sealed: result.sealed,
  };
}

/** Résultat du dépôt. */
export type SealTransferResult =
  | { readonly status: 'ok' }
  | {
      readonly status: 'error';
      readonly reason: CommonReason | 'stale_keys' | 'not_found' | 'not_verified';
    };

/**
 * Dépose l'enveloppe chiffrée par cet appareil vérifié.
 *
 * @param input - `{ transferId, envelope, signingPublicKey }`.
 * @returns `ok`, ou le motif du refus.
 * @throws {ServerConfigurationError} si la configuration est invalide.
 */
export async function sealDeviceTransferAction(input: unknown): Promise<SealTransferResult> {
  const parsed = deviceTransferSealInputSchema.safeParse(input);
  if (!parsed.success) {
    return { status: 'error', reason: 'invalid' };
  }
  const result = await sealDeviceTransfer(
    await createDeviceTransferDependencies(),
    await readRequestContext(),
    parsed.data,
  );
  return result.outcome === 'sealed'
    ? { status: 'ok' }
    : { status: 'error', reason: result.outcome };
}

/** Résultat de la relève. */
export type DeliverTransferResult =
  | {
      readonly status: 'ok';
      /** Enveloppe chiffrée (base64url), illisible sans la clé éphémère. */
      readonly envelope: string;
      /** Clés publiques du jeu actif (base64url) : contrôle après ouverture. */
      readonly signingPublicKey: string;
      readonly encryptionPublicKey: string;
    }
  | {
      readonly status: 'error';
      readonly reason: CommonReason | 'no_keys' | 'already_verified' | 'not_found' | 'stale_keys';
    };

/**
 * Relève l'enveloppe déposée pour ce nouvel appareil. L'interface ne
 * l'appelle qu'après « Les codes sont identiques » sur cet appareil.
 *
 * @param input - `{ transferId }`.
 * @returns L'enveloppe et les clés publiques attendues, ou le motif.
 * @throws {ServerConfigurationError} si la configuration est invalide.
 */
export async function deliverDeviceTransferAction(input: unknown): Promise<DeliverTransferResult> {
  const parsed = deviceTransferRefInputSchema.safeParse(input);
  if (!parsed.success) {
    return { status: 'error', reason: 'invalid' };
  }
  const result = await deliverDeviceTransfer(
    await createDeviceTransferDependencies(),
    await readRequestContext(),
    parsed.data.transferId,
  );
  if (result.outcome !== 'delivered') {
    return { status: 'error', reason: result.outcome };
  }
  return {
    status: 'ok',
    envelope: bytesToBase64Url(result.envelope),
    signingPublicKey: bytesToBase64Url(result.signingPublicKey),
    encryptionPublicKey: bytesToBase64Url(result.encryptionPublicKey),
  };
}

/** Résultat de l'annulation. */
export type CancelTransferResult =
  { readonly status: 'ok' } | { readonly status: 'error'; readonly reason: CommonReason };

/**
 * Annule un transfert (codes différents, abandon) ; même réponse qu'il y ait
 * eu un transfert ou non.
 *
 * @param input - `{ transferId }`.
 * @returns `ok`, ou un refus commun.
 * @throws {ServerConfigurationError} si la configuration est invalide.
 */
export async function cancelDeviceTransferAction(input: unknown): Promise<CancelTransferResult> {
  const parsed = deviceTransferRefInputSchema.safeParse(input);
  if (!parsed.success) {
    return { status: 'error', reason: 'invalid' };
  }
  const result = await cancelDeviceTransfer(
    await createDeviceTransferDependencies(),
    await readRequestContext(),
    parsed.data.transferId,
  );
  return result.outcome === 'cancelled'
    ? { status: 'ok' }
    : { status: 'error', reason: result.outcome };
}
