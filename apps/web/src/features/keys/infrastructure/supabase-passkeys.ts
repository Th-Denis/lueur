/**
 * Magasin des sauvegardes par passkey (ADR 0032), adossé aux fonctions de
 * la migration `20261210090000_passkey_backups` (service_role seulement) ;
 * `remove_passkey_backup` renvoie un booléen depuis la migration
 * `20261211090000_passkey_remove_returns_found` (retrait atomique, PR 3).
 *
 * Les SQLSTATE et le HINT de la base sont traduits en résultats fermés ;
 * aucun message de la base, aucune enveloppe ni aucun identifiant de
 * passkey n'est journalisé (règle 5) : seul un événement technique anonyme
 * signale une panne.
 */
import 'server-only';

import { bytesToHex, hexToBytes, KEY_BACKUP_BYTES } from '@lueur/core';

import { reportTechnicalEvent } from '../../../server/observability/technical-events';
import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import type {
  PasskeyBackupStore,
  PasskeyBackupSummary,
  PasskeyWriteResult,
} from '../application/passkey-backups';

/** HINT stable de la base : déjà 5 passkeys pour ce compte. */
export const PASSKEY_LIMIT_DATABASE_HINT = 'lueur_passkey_backup_limit';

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
 * Traduit l'erreur d'une écriture (enregistrement ou retrait).
 *
 * @param error - Erreur PostgREST (code SQLSTATE et HINT).
 * @returns Le résultat fermé.
 */
function writeError(error: { code?: string; hint?: string | null }): PasskeyWriteResult {
  switch (error.code) {
    case '42501':
      return 'forbidden';
    case '40001':
      return 'stale_keys';
    case '23514':
      // Comparaison stricte du HINT : sans lui, c'est la limite de débit.
      return error.hint === PASSKEY_LIMIT_DATABASE_HINT ? 'limit_reached' : 'throttled';
    default:
      reportTechnicalEvent('error', 'key_store_unavailable');
      return 'failed';
  }
}

/**
 * Crée le magasin des passkeys.
 *
 * Deux clients : les fonctions des passkeys sont réservées à service_role ;
 * le jeu de clés actif se lit avec le client de l'UTILISATEUR, sous RLS,
 * comme `supabase-keys.ts` (service_role n'a aucun droit sur `user_keys`).
 *
 * @param serviceClient - Client service_role (serveur seulement).
 * @param userClient - Client de la session (RLS).
 * @returns Le magasin.
 */
export function createSupabasePasskeyStore(
  serviceClient: LueurSupabaseClient,
  userClient: LueurSupabaseClient,
): PasskeyBackupStore {
  return {
    async activeKeySet(userId) {
      const { data, error } = await userClient
        .from('user_keys')
        .select('id, sign_public_key')
        .eq('user_id', userId)
        .is('superseded_at', null)
        .maybeSingle();
      if (error !== null) {
        reportTechnicalEvent('error', 'key_store_unavailable');
        return 'failed';
      }
      if (data === null) {
        return null;
      }
      const signingPublicKey = fromPostgresBytea(data.sign_public_key);
      if (signingPublicKey === null) {
        reportTechnicalEvent('error', 'key_store_unavailable');
        return 'failed';
      }
      return { id: data.id, signingPublicKey };
    },

    async register(userId, sessionId, credentialId, envelope, userKeyId) {
      const { error } = await serviceClient.rpc('register_passkey_backup', {
        p_user_id: userId,
        p_session_id: sessionId,
        p_credential_id: credentialId,
        p_envelope: `\\x${bytesToHex(envelope)}`,
        p_user_key_id: userKeyId,
      });
      return error === null ? 'ok' : writeError(error);
    },

    async remove(userId, sessionId, credentialId) {
      // La base dit elle-même si CET appel a supprimé une ligne (même
      // transaction que le DELETE, ligne verrouillée) : seul ce cas déclenche
      // l'email d'alerte (relecture 0032, N1).
      const { data, error } = await serviceClient.rpc('remove_passkey_backup', {
        p_user_id: userId,
        p_session_id: sessionId,
        p_credential_id: credentialId,
      });
      if (error !== null) {
        const result = writeError(error);
        if (result === 'forbidden' || result === 'throttled' || result === 'failed') {
          return result;
        }
        // Réponse inattendue pour un retrait : panne signalée, sans détail.
        reportTechnicalEvent('error', 'key_store_unavailable');
        return 'failed';
      }
      // Comparaison stricte à `true` sur une valeur non typée : une réponse
      // inattendue (texte, nombre, tableau) ne vaut jamais « supprimé ».
      const removed: unknown = data;
      return removed === true ? 'removed' : 'absent';
    },

    async deliver(userId, sessionId, credentialId) {
      const { data, error } = await serviceClient.rpc('deliver_passkey_backup', {
        p_user_id: userId,
        p_session_id: sessionId,
        p_credential_id: credentialId,
      });
      if (error !== null) {
        // P0002 : appareil introuvable ou aucune sauvegarde pour cette
        // passkey ; 23514 : limite de remises (commune avec la phrase).
        if (error.code === 'P0002') {
          return { status: 'not_found' };
        }
        if (error.code === '23514') {
          return { status: 'limit_reached' };
        }
        reportTechnicalEvent('error', 'key_store_unavailable');
        return { status: 'failed' };
      }
      // Forme revalidée (défense en profondeur) : jamais une enveloppe de
      // taille inattendue vers le navigateur.
      const row: unknown = Array.isArray(data) && data.length === 1 ? data[0] : null;
      const envelope =
        typeof row === 'object' && row !== null && 'envelope' in row
          ? fromPostgresBytea(row.envelope)
          : null;
      if (envelope?.length !== KEY_BACKUP_BYTES) {
        reportTechnicalEvent('error', 'key_store_unavailable');
        return { status: 'failed' };
      }
      return { status: 'delivered', envelope };
    },

    async list(userId, sessionId) {
      const { data, error } = await serviceClient.rpc('list_passkey_backups', {
        p_user_id: userId,
        p_session_id: sessionId,
      });
      if (error !== null) {
        if (error.code === '42501') {
          return 'forbidden';
        }
        reportTechnicalEvent('error', 'key_store_unavailable');
        return 'failed';
      }
      const rows: unknown[] = Array.isArray(data) ? data : [];
      const passkeys: PasskeyBackupSummary[] = [];
      for (const row of rows) {
        // Forme revalidée (défense en profondeur), sans jamais d'enveloppe.
        if (
          typeof row === 'object' &&
          row !== null &&
          'credential_id' in row &&
          typeof row.credential_id === 'string' &&
          'created_at' in row &&
          typeof row.created_at === 'string' &&
          'for_active_key_set' in row &&
          typeof row.for_active_key_set === 'boolean'
        ) {
          const lastUsed = 'last_used_at' in row ? row.last_used_at : null;
          passkeys.push({
            credentialId: row.credential_id,
            createdAt: row.created_at,
            lastUsedAt: typeof lastUsed === 'string' ? lastUsed : null,
            forActiveKeySet: row.for_active_key_set,
          });
        }
      }
      return passkeys;
    },
  };
}
