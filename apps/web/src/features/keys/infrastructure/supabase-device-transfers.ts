/**
 * Magasin des transferts entre appareils (ADR 0047), adossé aux fonctions de
 * la migration `20261218090000_device_transfers` (service_role seulement).
 *
 * Les SQLSTATE de la base sont traduits en résultats fermés ; aucun message
 * de la base, aucune clé, enveloppe ni identifiant de transfert n'est
 * journalisé (règle 5) : seul un événement technique anonyme signale une
 * panne. Les formes renvoyées sont revalidées (défense en profondeur) :
 * jamais une clé ou une enveloppe de taille inattendue vers le navigateur.
 */
import 'server-only';

import { bytesToHex, hexToBytes, KEY_BACKUP_BYTES, PUBLIC_KEY_BYTES } from '@lueur/core';

import { reportTechnicalEvent } from '../../../server/observability/technical-events';
import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import type { PasskeyBackupStore } from '../application/passkey-backups';
import type { DevicePlatform, DeviceTransferStore } from '../application/device-transfers';

/**
 * Relit un bytea renvoyé par PostgREST (`\x` suivi d'hexadécimal).
 *
 * @param value - Valeur reçue.
 * @returns Les octets, ou `null` si la forme est inattendue.
 */
function fromPostgresBytea(value: unknown): Uint8Array | null {
  return typeof value === 'string' && value.startsWith('\\x') ? hexToBytes(value.slice(2)) : null;
}

/**
 * Écrit des octets en littéral bytea pour PostgREST.
 *
 * @param bytes - Octets.
 * @returns `\x` suivi de l'hexadécimal.
 */
function toPostgresBytea(bytes: Uint8Array): string {
  return `\\x${bytesToHex(bytes)}`;
}

/**
 * Seule ligne d'un résultat `returns table`, ou `null`.
 *
 * @param data - Données PostgREST.
 * @returns La ligne (objet), ou `null` si la forme est inattendue.
 */
function singleRow(data: unknown): Record<string, unknown> | null {
  const row: unknown = Array.isArray(data) && data.length === 1 ? data[0] : null;
  return typeof row === 'object' && row !== null ? (row as Record<string, unknown>) : null;
}

/** Signale une panne (anonyme) et renvoie l'échec. */
function failed(): { readonly status: 'failed' } {
  reportTechnicalEvent('error', 'key_store_unavailable');
  return { status: 'failed' };
}

/** Plateformes acceptées (enum `public.device_platform`). */
const PLATFORMS: ReadonlySet<string> = new Set(['web', 'ios', 'android']);

/**
 * Crée le magasin des transferts.
 *
 * Le jeu de clés actif se lit avec le client de l'UTILISATEUR, sous RLS
 * (service_role n'a aucun droit sur `user_keys`) : la lecture est reprise du
 * magasin des passkeys, qui la fait déjà.
 *
 * @param serviceClient - Client service_role (serveur seulement).
 * @param passkeys - Magasin des passkeys (lecture du jeu actif).
 * @returns Le magasin.
 */
export function createSupabaseDeviceTransferStore(
  serviceClient: LueurSupabaseClient,
  passkeys: Pick<PasskeyBackupStore, 'activeKeySet'>,
): DeviceTransferStore {
  return {
    activeKeySet: (userId) => passkeys.activeKeySet(userId),

    async start(userId, sessionId, targetPublicKey) {
      const { data, error } = await serviceClient.rpc('start_device_transfer', {
        p_user_id: userId,
        p_session_id: sessionId,
        p_target_public_key: toPostgresBytea(targetPublicKey),
      });
      if (error !== null) {
        // 42501 : appareil déjà vérifié ; P0002 : appareil introuvable
        // (révoqué, session close) ; 23514 : trop d'ouvertures (compte).
        if (error.code === '42501' || error.code === 'P0002') {
          return { status: 'forbidden' };
        }
        if (error.code === '23514') {
          return { status: 'throttled' };
        }
        return failed();
      }
      const row = singleRow(data);
      if (typeof row?.['transfer_id'] !== 'string' || typeof row['expires_at'] !== 'string') {
        return failed();
      }
      return { status: 'started', transferId: row['transfer_id'], expiresAt: row['expires_at'] };
    },

    async join(userId, sessionId, transferId, targetPublicKey, sourcePublicKey) {
      const { data, error } = await serviceClient.rpc('join_device_transfer', {
        p_user_id: userId,
        p_session_id: sessionId,
        p_transfer_id: transferId,
        p_target_public_key: toPostgresBytea(targetPublicKey),
        p_source_public_key: toPostgresBytea(sourcePublicKey),
      });
      if (error !== null) {
        if (error.code === '42501') {
          return { status: 'forbidden' };
        }
        if (error.code === 'P0002') {
          return { status: 'not_found' };
        }
        if (error.code === '23514') {
          return { status: 'throttled' };
        }
        return failed();
      }
      const row = singleRow(data);
      const platform = row?.['target_device_platform'];
      if (
        typeof row?.['target_device_name'] !== 'string' ||
        typeof platform !== 'string' ||
        !PLATFORMS.has(platform) ||
        typeof row['target_device_created_at'] !== 'string' ||
        typeof row['expires_at'] !== 'string'
      ) {
        return failed();
      }
      return {
        status: 'joined',
        deviceName: row['target_device_name'],
        devicePlatform: platform as DevicePlatform,
        deviceCreatedAt: row['target_device_created_at'],
        expiresAt: row['expires_at'],
      };
    },

    async poll(userId, sessionId, transferId) {
      const { data, error } = await serviceClient.rpc('poll_device_transfer', {
        p_user_id: userId,
        p_session_id: sessionId,
        p_transfer_id: transferId,
      });
      if (error !== null) {
        return error.code === 'P0002' ? { status: 'not_found' } : failed();
      }
      const row = singleRow(data);
      if (row === null || typeof row['sealed'] !== 'boolean') {
        return failed();
      }
      if (row['source_public_key'] === null) {
        return { status: 'pending', sourcePublicKey: null, sealed: row['sealed'] };
      }
      const sourcePublicKey = fromPostgresBytea(row['source_public_key']);
      if (sourcePublicKey?.length !== PUBLIC_KEY_BYTES) {
        return failed();
      }
      return { status: 'pending', sourcePublicKey, sealed: row['sealed'] };
    },

    async seal(userId, sessionId, transferId, envelope, userKeyId) {
      const { error } = await serviceClient.rpc('seal_device_transfer', {
        p_user_id: userId,
        p_session_id: sessionId,
        p_transfer_id: transferId,
        p_envelope: toPostgresBytea(envelope),
        p_user_key_id: userKeyId,
      });
      if (error === null) {
        return 'sealed';
      }
      switch (error.code) {
        case '42501':
          return 'forbidden';
        case 'P0002':
          return 'not_found';
        case '40001':
          return 'stale_keys';
        default:
          failed();
          return 'failed';
      }
    },

    async deliver(userId, sessionId, transferId) {
      const { data, error } = await serviceClient.rpc('deliver_device_transfer', {
        p_user_id: userId,
        p_session_id: sessionId,
        p_transfer_id: transferId,
      });
      if (error !== null) {
        switch (error.code) {
          case 'P0002':
            return { status: 'not_found' };
          case '23514':
            return { status: 'limit_reached' };
          case '40001':
            return { status: 'stale_keys' };
          default:
            return failed();
        }
      }
      const envelope = fromPostgresBytea(singleRow(data)?.['envelope']);
      if (envelope?.length !== KEY_BACKUP_BYTES) {
        return failed();
      }
      return { status: 'delivered', envelope };
    },

    async cancel(userId, sessionId, transferId) {
      const { data, error } = await serviceClient.rpc('cancel_device_transfer', {
        p_user_id: userId,
        p_session_id: sessionId,
        p_transfer_id: transferId,
      });
      if (error !== null) {
        // P0002 : appareil introuvable (session close) : rien à annuler.
        if (error.code === 'P0002') {
          return false;
        }
        failed();
        return 'failed';
      }
      return data;
    },
  };
}
