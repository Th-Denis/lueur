/**
 * Journal de sécurité, adaptateur vers l'enveloppe RPC `public.record_auth_event`
 * (service_role, liste fermée de neuf événements d'authentification).
 *
 * Rôle : enregistrer qui (identifiant du compte, s'il est connu), quoi
 * (événement), sur quoi (cible) et d'où (empreinte de l'IP), sans aucun
 * texte libre ni aucune donnée sensible (ADR 0008, règle 5).
 *
 * Pourquoi un échec du journal ne bloque pas l'action : refuser une connexion
 * parce que le journal est momentanément indisponible offrirait un déni de
 * service facile. L'échec est signalé par un événement technique anonyme
 * (`reportTechnicalEvent`, sans détail), pour être repéré par la supervision.
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import { reportTechnicalEvent } from '../observability/technical-events';
import type { LueurSupabaseClient } from '../supabase/clients';
import type { Database } from '../supabase/database.types';
import { toPostgresBytea } from './attempt-limiter';

/** Arguments de l'enveloppe RPC, tels que typés par la génération. */
type RecordAuthEventArgs = Database['public']['Functions']['record_auth_event']['Args'];

/** Événements d'authentification écrits par les actions serveur. */
export type AuthAuditEvent =
  | 'sign_up'
  | 'sign_in_succeeded'
  | 'sign_in_failed'
  | 'sign_in_throttled'
  | 'sign_out'
  | 'password_changed'
  | 'password_reset_requested'
  | 'email_change_requested'
  // `mfa_factor_enrolled` est écrit par la base (`register_mfa_enrollment`,
  // étape 3b-2) : le serveur ne peut plus l'écrire, pour qu'aucune action ne
  // fabrique une fausse trace d'activation.
  | 'mfa_factor_removed';

/** Entrée du journal. */
export interface AuthAuditEntry {
  /** Événement. */
  readonly event: AuthAuditEvent;
  /** Compte à l'origine de l'événement, ou `null` (échec de connexion anonyme). */
  readonly actorId: string | null;
  /** Compte ou objet visé, ou `null`. */
  readonly targetId: string | null;
  /** Empreinte de l'IP (clé `auditIp`), ou `null`. */
  readonly ipHash: Uint8Array | null;
}

/** Port de la couche application : journal de sécurité. */
export interface AuditLog {
  /** Enregistre un événement ; ne lève jamais d'exception. */
  record(entry: AuthAuditEntry): Promise<void>;
}

/**
 * Crée le journal adossé à l'enveloppe RPC.
 *
 * @param serviceClient - Client service_role.
 * @returns Le port `AuditLog`.
 * @example
 * ```ts
 * await createAuditLog(serviceClient).record({ event: 'sign_out', actorId, targetId: actorId, ipHash });
 * ```
 */
export function createAuditLog(serviceClient: LueurSupabaseClient): AuditLog {
  return {
    async record(entry) {
      try {
        // Les types générés ne marquent pas les arguments SQL comme
        // nullables ; la fonction accepte pourtant NULL pour l'acteur et la
        // cible (échec de connexion sans compte identifié).
        const args = {
          p_action: entry.event,
          p_actor_id: entry.actorId,
          p_target_id: entry.targetId,
          ...(entry.ipHash === null ? {} : { p_ip_hash: toPostgresBytea(entry.ipHash) }),
        } as RecordAuthEventArgs;
        const { error } = await serviceClient.rpc('record_auth_event', args);
        if (error !== null) {
          reportTechnicalEvent('error', 'audit_log_unavailable');
        }
      } catch {
        reportTechnicalEvent('error', 'audit_log_unavailable');
      }
    },
  };
}
