/**
 * Adaptateurs des ports `KeyRepository` (client utilisateur, sous RLS) et
 * `DeviceVerification` (enveloppes service_role) de l'étape 3c-1.
 *
 * Pourquoi le client utilisateur pour les clés : la publication du premier
 * jeu passe par les politiques RLS d'amorçage (ADR 0008) ; la base décide,
 * d'après le JWT de la session, si la fenêtre est ouverte. Le serveur n'écrit
 * jamais de clé « à la place » de l'utilisateur.
 *
 * Correspondance des erreurs de la base :
 * - `42501` (RLS refusée) : fenêtre d'amorçage close ou appareil vérifié ;
 * - `23505` (unicité) : une clé publique ou un jeu actif existe déjà ;
 * - autre : panne. Aucun message de la base n'est relayé (règle 5).
 *
 * Les bytea voyagent en hexadécimal `\x…` (PostgREST).
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import { hexToBytes } from '@lueur/core';

import { reportTechnicalEvent } from '../../../server/observability/technical-events';
import { toPostgresBytea } from '../../../server/security/attempt-limiter';
import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import type {
  ChallengeConsumption,
  DeviceVerification,
  KeyRepository,
  KeyWriteResult,
} from '../application/ports';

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
 * Traduit l'erreur d'une écriture sous RLS.
 *
 * @param code - Code SQLSTATE renvoyé par PostgREST.
 * @returns Le résultat de l'écriture.
 */
function writeError(code: string | undefined): KeyWriteResult {
  if (code === '42501') {
    return 'refused';
  }
  if (code === '23505') {
    return 'conflict';
  }
  reportTechnicalEvent('error', 'key_store_unavailable');
  return 'failed';
}

/**
 * Crée l'adaptateur des clés (au nom de l'utilisateur).
 *
 * Le filtre `user_id` des requêtes n'est qu'une précision : c'est la RLS qui
 * limite la lecture et l'écriture au compte de la session.
 *
 * @param userClient - Client utilisateur (RLS appliquée).
 * @returns Le port `KeyRepository` ; une erreur renvoyée par la base donne
 *   `null` ou `failed` et un événement technique anonyme, jamais son message.
 */
export function createSupabaseKeyRepository(userClient: LueurSupabaseClient): KeyRepository {
  return {
    async getStatus(session) {
      const [keys, device] = await Promise.all([
        userClient
          .from('user_keys')
          .select('id, enc_public_key, sign_public_key')
          .eq('user_id', session.userId)
          .is('superseded_at', null)
          .maybeSingle(),
        userClient
          .from('devices')
          .select('verified_at')
          .eq('session_id', session.sessionId)
          .maybeSingle(),
      ]);
      if (keys.error !== null || device.error !== null) {
        reportTechnicalEvent('error', 'key_store_unavailable');
        return null;
      }
      const deviceVerified = (device.data?.verified_at ?? null) !== null;
      if (keys.data === null) {
        return {
          activeSigningPublicKey: null,
          activeEncryptionPublicKey: null,
          backupStored: false,
          deviceVerified,
        };
      }
      const signing = fromPostgresBytea(keys.data.sign_public_key);
      const encryption = fromPostgresBytea(keys.data.enc_public_key);
      if (signing === null || encryption === null) {
        reportTechnicalEvent('error', 'key_store_unavailable');
        return null;
      }
      // La sauvegarde n'est lisible que depuis un appareil vérifié (RLS) :
      // avant la vérification, une sauvegarde présente paraît absente, et
      // `backupStored` n'est fiable qu'après. Les décisions de l'amorçage ne
      // reposent donc pas sur ce champ : le cas d'usage interroge
      // `active_key_backup_exists` (service_role) après un refus 42501, et
      // 23505 est traité comme déjà écrit (voir insertBackup).
      const backup = await userClient
        .from('user_key_backups')
        .select('user_key_id')
        .eq('user_key_id', keys.data.id)
        .maybeSingle();
      if (backup.error !== null) {
        reportTechnicalEvent('error', 'key_store_unavailable');
        return null;
      }
      return {
        activeSigningPublicKey: signing,
        activeEncryptionPublicKey: encryption,
        backupStored: backup.data !== null,
        deviceVerified,
      };
    },

    async insertKeySet(session, keys) {
      const { error } = await userClient.from('user_keys').insert({
        user_id: session.userId,
        enc_public_key: toPostgresBytea(keys.encryptionPublicKey),
        sign_public_key: toPostgresBytea(keys.signingPublicKey),
      });
      return error === null ? 'written' : writeError(error.code);
    },

    async insertBackup(session, keys) {
      const active = await userClient
        .from('user_keys')
        .select('id')
        .eq('user_id', session.userId)
        .is('superseded_at', null)
        .maybeSingle();
      if (active.error !== null || active.data === null) {
        reportTechnicalEvent('error', 'key_store_unavailable');
        return 'failed';
      }
      const { error } = await userClient.from('user_key_backups').insert({
        user_key_id: active.data.id,
        encrypted_private_key_backup: toPostgresBytea(keys.backupEnvelope),
        kdf_params: keys.kdfParams,
      });
      if (error === null) {
        return 'written';
      }
      // 23505 : la sauvegarde existe déjà (nouvel essai) : rien à écrire.
      return error.code === '23505' ? 'written' : writeError(error.code);
    },
  };
}

/**
 * Crée l'adaptateur des défis de vérification (service_role).
 *
 * Pourquoi service_role : `private.device_challenges` n'a aucun droit pour
 * les rôles de l'API, et `mark_device_verified` ne doit jamais être appelée
 * par un client. Le compte et la session passés aux enveloppes viennent
 * toujours du JWT vérifié par le cas d'usage.
 *
 * @param serviceClient - Client service_role, sans session.
 * @returns Le port `DeviceVerification` ; une erreur renvoyée par la base
 *   donne `false`, `failed` ou `null` et un événement technique anonyme,
 *   jamais son message.
 */
export function createSupabaseDeviceVerification(
  serviceClient: LueurSupabaseClient,
): DeviceVerification {
  return {
    async issueChallenge(userId, sessionId, challenge) {
      const { error } = await serviceClient.rpc('issue_device_challenge', {
        p_user_id: userId,
        p_session_id: sessionId,
        p_challenge: toPostgresBytea(challenge),
      });
      if (error !== null) {
        reportTechnicalEvent('error', 'key_store_unavailable');
        return false;
      }
      return true;
    },

    async consumeChallenge(userId, sessionId, challenge): Promise<ChallengeConsumption> {
      const { data, error } = await serviceClient.rpc('consume_device_challenge', {
        p_user_id: userId,
        p_session_id: sessionId,
        p_challenge: toPostgresBytea(challenge),
      });
      // Forme vérifiée : seul un vrai booléen est interprété, toute autre
      // réponse est une panne (refus fermé), jamais un « consommé ».
      const value: unknown = data;
      if (error !== null || typeof value !== 'boolean') {
        reportTechnicalEvent('error', 'key_store_unavailable');
        return 'failed';
      }
      return value ? 'consumed' : 'invalid';
    },

    async activeKeyBackupExists(userId) {
      const { data, error } = await serviceClient.rpc('active_key_backup_exists', {
        p_user_id: userId,
      });
      const value: unknown = data;
      if (error !== null || typeof value !== 'boolean') {
        reportTechnicalEvent('error', 'key_store_unavailable');
        return null;
      }
      return value;
    },

    async markDeviceVerified(userId, sessionId) {
      const { error } = await serviceClient.rpc('mark_device_verified', {
        p_user_id: userId,
        p_session_id: sessionId,
      });
      if (error !== null) {
        reportTechnicalEvent('error', 'key_store_unavailable');
        return false;
      }
      return true;
    },
  };
}
