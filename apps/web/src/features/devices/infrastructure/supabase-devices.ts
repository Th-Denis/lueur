/**
 * Adaptateurs des ports de la gestion des appareils (étape 3d) :
 * - `DeviceRegistry` : client UTILISATEUR, sous RLS. La base décide seule de
 *   la déconnexion d'un autre appareil (trigger `private.devices_apply_rules`) ;
 *   le serveur ne révoque jamais un appareil « à la place » de l'utilisateur ;
 * - `ReauthenticationRecorder` : enveloppe service_role
 *   `public.record_session_reauthentication`, qui vérifie la session de
 *   preuve, la supprime et attache la preuve à la session courante ;
 * - `ProofSessionOpener` : client anonyme isolé (`createEphemeralSupabaseClient`)
 *   qui ouvre la session de preuve (ADR 0012).
 *
 * Correspondance des erreurs de la base : `42501` (trigger) → réauthentification
 * demandée ; `false` (preuve refusée par la base) → refus neutre ; erreur →
 * panne, signalée par un code technique sans donnée. Aucun message de la base
 * ni de Supabase Auth n'est relayé (règle 5).
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import type { AuthError } from '@supabase/supabase-js';
import { z } from 'zod';

import { reportTechnicalEvent } from '../../../server/observability/technical-events';
import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import { isExpectedSessionToken } from '../../../server/supabase/session-token';
import type {
  DeviceRegistry,
  DeviceRevocationResult,
  DeviceSummary,
  ProofSessionOpener,
  ProofSessionResult,
  ReauthenticationRecorder,
  ReauthenticationRecordResult,
} from '../application/ports';

/**
 * Colonnes lues. Le jeton push n'est jamais lu ; `session_id` l'est seulement
 * pour calculer `current` et ne sort pas de ce module.
 */
const DEVICE_COLUMNS = 'id, name, platform, created_at, last_seen_at, verified_at, session_id';

/**
 * Adaptateur `DeviceRegistry` sur le client utilisateur.
 *
 * @param userClient - Client Supabase de la requête (JWT de l'utilisateur).
 * @returns Le registre des appareils.
 * @example
 * ```ts
 * const registry = createSupabaseDeviceRegistry(await createUserSupabaseClient());
 * const result = await registry.revokeOther(session, deviceId);
 * ```
 */
export function createSupabaseDeviceRegistry(userClient: LueurSupabaseClient): DeviceRegistry {
  return {
    async listActive(session) {
      // Actifs = non révoqués ET liés à une session : un appareil détaché
      // (déconnexion, expiration) ne peut plus servir (ADR 0008).
      const { data, error } = await userClient
        .from('devices')
        .select(DEVICE_COLUMNS)
        .eq('user_id', session.userId)
        .is('revoked_at', null)
        .not('session_id', 'is', null)
        .order('last_seen_at', { ascending: false })
        .limit(50);
      if (error !== null) {
        reportTechnicalEvent('error', 'device_store_unavailable');
        return null;
      }
      return data.map((row): DeviceSummary => ({
        id: row.id,
        name: row.name,
        platform: row.platform,
        createdAt: new Date(row.created_at),
        lastSeenAt: new Date(row.last_seen_at),
        verified: row.verified_at !== null,
        current: row.session_id === session.sessionId,
      }));
    },

    async readTimezone(session) {
      const { data, error } = await userClient
        .from('profiles')
        .select('timezone')
        .eq('user_id', session.userId)
        .maybeSingle();
      if (error !== null || data === null) {
        return null;
      }
      return data.timezone;
    },

    async revokeOther(session, deviceId): Promise<DeviceRevocationResult> {
      // Le filtre `neq(session_id)` écarte l'appareil courant : se déconnecter
      // soi-même passe par « Se déconnecter » (case « Appareil partagé »).
      // La date envoyée est remplacée par l'heure du serveur (trigger).
      const { data, error } = await userClient
        .from('devices')
        .update({ revoked_at: new Date().toISOString() })
        .eq('id', deviceId)
        .eq('user_id', session.userId)
        .is('revoked_at', null)
        .not('session_id', 'is', null)
        .neq('session_id', session.sessionId)
        .select('id');
      if (error !== null) {
        if (error.code === '42501') {
          return 'reauthentication_required';
        }
        reportTechnicalEvent('error', 'device_store_unavailable');
        return 'failed';
      }
      return data.length === 1 ? 'revoked' : 'not_found';
    },
  };
}

/**
 * Adaptateur `ReauthenticationRecorder` sur le client service_role.
 *
 * @param serviceClient - Client service_role (enveloppe RPC seulement).
 * @returns L'enregistreur de preuves de réauthentification.
 */
export function createSupabaseReauthenticationRecorder(
  serviceClient: LueurSupabaseClient,
): ReauthenticationRecorder {
  return {
    async record(userId, sessionId, proofSessionId): Promise<ReauthenticationRecordResult> {
      const { data, error } = await serviceClient.rpc('record_session_reauthentication', {
        p_user_id: userId,
        p_session_id: sessionId,
        p_proof_session_id: proofSessionId,
      });
      if (error !== null) {
        reportTechnicalEvent('error', 'device_store_unavailable');
        return 'failed';
      }
      // `false` : refus neutre de la base (preuve trop ancienne, sans TOTP
      // alors que le compte a la MFA, session courante disparue…), sans
      // détail. Pourquoi un booléen et non une erreur : une exception
      // annulerait aussi la suppression de la session de preuve, que la base
      // fait même quand elle la refuse.
      if (!data) {
        reportTechnicalEvent('warn', 'reauthentication_proof_refused');
        return 'refused';
      }
      return 'recorded';
    },
  };
}

/**
 * Vrai pour une panne de Supabase Auth (serveur, réseau, limite par IP).
 *
 * Pourquoi 429 en panne : la limite par IP de GoTrue voit l'IP du serveur
 * Next.js, commune à tout le site (relecture 3b, N2) ; ce n'est pas un refus
 * du mot de passe ni du code.
 *
 * @param error - Erreur renvoyée par supabase-js.
 * @returns `true` si l'erreur n'est pas un refus des identifiants.
 */
function isOutage(error: AuthError): boolean {
  return (
    error.status === undefined || error.status === 0 || error.status === 429 || error.status >= 500
  );
}

/** Claim `session_id` attendu dans le jeton de la session de preuve. */
const proofClaimsSchema = z.object({ session_id: z.uuid() });

/**
 * Adaptateur `ProofSessionOpener` : connexion par mot de passe sur un client
 * isolé, puis code TOTP si demandé ; la session reste ouverte pour que la
 * base vérifie ce qu'elle prouve (`auth.mfa_amr_claims`) et la supprime.
 *
 * Pourquoi une vraie connexion : Supabase Auth n'offre pas de vérification de
 * mot de passe sans session, et aucune primitive maison (comparaison de hash
 * bcrypt en base) n'est admise (règle 2). La session de preuve n'a pas
 * d'appareil (aucune donnée accessible sous RLS) ; ses jetons ne quittent pas
 * ce module, seul son identifiant en sort.
 *
 * @param createClient - Fabrique d'un client neuf et isolé, par ouverture.
 * @param issuer - Émetteur attendu des jetons (`sessionTokenIssuer`).
 * @returns L'ouvreur de sessions de preuve.
 * @example
 * ```ts
 * const opener = createSupabaseProofSessionOpener(createEphemeralSupabaseClient, issuer);
 * const proof = await opener.open(email, password, null);
 * ```
 */
export function createSupabaseProofSessionOpener(
  createClient: () => LueurSupabaseClient,
  issuer: string,
): ProofSessionOpener {
  return {
    async open(email, password, totp): Promise<ProofSessionResult> {
      const client = createClient();
      /** Ferme la session de preuve ; un échec est signalé sans donnée. */
      const discard = async (): Promise<void> => {
        const { error } = await client.auth.signOut({ scope: 'local' });
        if (error !== null) {
          reportTechnicalEvent('warn', 'reauthentication_session_not_closed');
        }
      };
      const { error } = await client.auth.signInWithPassword({ email, password });
      if (error !== null) {
        if (isOutage(error)) {
          reportTechnicalEvent('warn', 'auth_provider_error');
          return { outcome: 'unavailable' };
        }
        return { outcome: 'rejected' };
      }
      if (totp !== null) {
        const { error: totpError } = await client.auth.mfa.challengeAndVerify({
          factorId: totp.factorId,
          code: totp.code,
        });
        if (totpError !== null) {
          await discard();
          if (isOutage(totpError)) {
            reportTechnicalEvent('warn', 'auth_provider_error');
            return { outcome: 'unavailable' };
          }
          return { outcome: 'rejected' };
        }
      }
      // Jeton vérifié (signature, expiration) par supabase-js, puis son
      // contexte (émetteur, audience, rôle) ici ; seul le claim `session_id` en est retenu.
      const { data, error: claimsError } = await client.auth.getClaims();
      const claims = proofClaimsSchema.safeParse(data?.claims);
      if (
        claimsError !== null ||
        !claims.success ||
        !isExpectedSessionToken(data?.claims ?? {}, issuer)
      ) {
        await discard();
        reportTechnicalEvent('warn', 'auth_provider_error');
        return { outcome: 'unavailable' };
      }
      return { outcome: 'opened', proofSessionId: claims.data.session_id, discard };
    },
  };
}
