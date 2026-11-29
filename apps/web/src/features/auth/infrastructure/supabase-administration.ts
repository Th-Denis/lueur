/**
 * Adaptateur du port `AccountAdministration` vers l'API admin de Supabase Auth
 * (client service_role, côté serveur uniquement, règle 4).
 *
 * Deux usages seulement, tous deux décidés par Thibaut (2026-11-29) :
 * - lire l'adresse du titulaire pour lui envoyer un email de sécurité (jamais
 *   l'adresse d'un formulaire) ;
 * - supprimer un facteur MFA sans `aal2` : après l'usage d'un code de secours
 *   (le titulaire a perdu son application), ou quand le facteur a été enrôlé
 *   hors de notre parcours. L'API admin n'envoie aucune alerte : le cas
 *   d'usage la double d'un email du serveur.
 *
 * Aucun message de Supabase Auth n'est relayé ni journalisé (règle 5).
 *
 * Documentation : https://supabase.com/docs/reference/javascript/auth-admin-mfa-deletefactor
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import { reportTechnicalEvent } from '../../../server/observability/technical-events';
import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import type { AccountAdministration } from '../application/ports';

/**
 * Crée l'adaptateur d'administration.
 *
 * @param serviceClient - Client service_role, sans session.
 * @returns Le port `AccountAdministration`.
 */
export function createSupabaseAdministration(
  serviceClient: LueurSupabaseClient,
): AccountAdministration {
  return {
    async getEmail(userId) {
      try {
        const { data, error } = await serviceClient.auth.admin.getUserById(userId);
        const email = data.user?.email;
        if (error !== null || typeof email !== 'string' || email.length === 0) {
          reportTechnicalEvent('warn', 'auth_provider_error');
          return null;
        }
        return email;
      } catch {
        reportTechnicalEvent('warn', 'auth_provider_error');
        return null;
      }
    },

    async deleteFactor(userId, factorId) {
      try {
        const { error } = await serviceClient.auth.admin.mfa.deleteFactor({ id: factorId, userId });
        if (error !== null) {
          reportTechnicalEvent('error', 'auth_provider_error');
          return false;
        }
        return true;
      } catch {
        reportTechnicalEvent('error', 'auth_provider_error');
        return false;
      }
    },
  };
}
