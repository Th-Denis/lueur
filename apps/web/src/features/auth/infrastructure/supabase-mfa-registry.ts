/**
 * Adaptateur du port `MfaRegistry` vers les enveloppes RPC de la migration
 * `mfa_recovery_codes` (service_role, côté serveur uniquement, règle 4).
 *
 * Seules des empreintes (BLAKE2b à clé, 32 octets) traversent cet
 * adaptateur : celles des codes de secours (clé `mfa-recovery-code`) et celles
 * des codes TOTP réclamés contre le rejeu (clé `totp-replay`). Les codes en
 * clair ne quittent jamais la mémoire du serveur ; les codes de secours ne
 * sont montrés qu'une fois à l'utilisateur.
 *
 * Toute erreur de la base donne « indisponible » (`false`, `null` ou
 * `failed`), sans aucun détail relayé ni journalisé (règle 5) : seul un code
 * technique anonyme est émis.
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import { reportTechnicalEvent } from '../../../server/observability/technical-events';
import { toPostgresBytea } from '../../../server/security/attempt-limiter';
import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import type { MfaRegistry } from '../application/ports';

/** Expression d'un UUID renvoyé par la base. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Signale une panne du registre.
 */
function reportUnavailable(): void {
  reportTechnicalEvent('error', 'mfa_registry_unavailable');
}

/**
 * Crée l'adaptateur du registre MFA.
 *
 * @param serviceClient - Client service_role, sans session.
 * @returns Le port `MfaRegistry`.
 */
export function createSupabaseMfaRegistry(serviceClient: LueurSupabaseClient): MfaRegistry {
  return {
    async registerEnrollment(userId, factorId, codeHashes) {
      const { error } = await serviceClient.rpc('register_mfa_enrollment', {
        p_user_id: userId,
        p_factor_id: factorId,
        p_code_hashes: codeHashes.map(toPostgresBytea),
      });
      if (error !== null) {
        reportUnavailable();
        return false;
      }
      return true;
    },

    async consumeRecoveryCode(userId, codeHash) {
      const { data, error } = await serviceClient.rpc('consume_mfa_recovery_code', {
        p_user_id: userId,
        p_code_hash: toPostgresBytea(codeHash),
      });
      if (error !== null) {
        reportUnavailable();
        return { outcome: 'failed' };
      }
      // NULL : aucun code inutilisé ne correspond (code faux ou déjà servi).
      const value: unknown = data;
      if (value === null) {
        return { outcome: 'not_found' };
      }
      if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
        reportUnavailable();
        return { outcome: 'failed' };
      }
      return { outcome: 'consumed', factorId: value.toLowerCase() };
    },

    async unknownVerifiedFactors(userId) {
      const { data, error } = await serviceClient.rpc('unknown_verified_mfa_factors', {
        p_user_id: userId,
      });
      if (error !== null || !Array.isArray(data)) {
        reportUnavailable();
        return null;
      }
      const ids: string[] = [];
      for (const value of data as unknown[]) {
        if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
          reportUnavailable();
          return null;
        }
        ids.push(value.toLowerCase());
      }
      return ids;
    },

    async claimTotpCode(userId, codeHash) {
      const { data, error } = await serviceClient.rpc('claim_totp_code', {
        p_user_id: userId,
        p_code_hash: toPostgresBytea(codeHash),
      });
      const value: unknown = data;
      if (error !== null || typeof value !== 'boolean') {
        reportUnavailable();
        return 'failed';
      }
      // true : code jamais présenté pour ce compte dans la fenêtre.
      return value ? 'claimed' : 'replayed';
    },

    async remainingRecoveryCodes(userId) {
      const { data, error } = await serviceClient.rpc('remaining_mfa_recovery_codes', {
        p_user_id: userId,
      });
      if (error !== null || typeof data !== 'number') {
        reportUnavailable();
        return null;
      }
      return data;
    },
  };
}
