/**
 * Lectures d'authentification partagées le temps d'un rendu de page (ADR
 * 0034) : session vérifiée, facteurs TOTP, facteurs inconnus du registre.
 *
 * Une page et ses cas d'usage demandaient chacun ces trois lectures (garde,
 * puis `requireCalendarSession`, `checkSecondFactor`…), soit autant
 * d'allers-retours vers Supabase Auth et la base. Elles passent ici par
 * `memoizeDuringRender` : une seule lecture par rendu, partagée.
 *
 * Hors rendu (actions serveur, routes), `memoizeDuringRender` ne mémorise
 * rien : une action qui change la session (connexion, étape MFA,
 * déconnexion) relit toujours l'état réel. Les autres méthodes du
 * fournisseur (écritures, connexion…) ne sont jamais mémorisées.
 */
import 'server-only';

import { memoizeDuringRender } from '../../../server/supabase/render-memo';
import type { AuthProvider, MfaRegistry } from '../application/ports';

/**
 * Fournisseur dont la session vérifiée et la liste des facteurs TOTP sont
 * lues une fois par rendu.
 *
 * @param provider - Fournisseur réel (client de la requête).
 * @returns Le même fournisseur, ces deux lectures partagées.
 */
export function renderScopedAuthProvider(provider: AuthProvider): AuthProvider {
  return {
    ...provider,
    getVerifiedSession: () =>
      memoizeDuringRender('auth:verified-session', () => provider.getVerifiedSession()),
    listTotpFactors: () =>
      memoizeDuringRender('auth:totp-factors', () => provider.listTotpFactors()),
  };
}

/**
 * Registre dont la lecture des facteurs inconnus est faite une fois par
 * rendu et par compte.
 *
 * @param registry - Registre réel.
 * @returns Le même registre, cette lecture partagée.
 */
export function renderScopedMfaRegistry(registry: MfaRegistry): MfaRegistry {
  return {
    ...registry,
    unknownVerifiedFactors: (userId) =>
      memoizeDuringRender(`mfa:unknown-factors:${userId}`, () =>
        registry.unknownVerifiedFactors(userId),
      ),
  };
}
