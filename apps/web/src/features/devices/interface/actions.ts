'use server';

/**
 * Actions serveur de la gestion des appareils (étape 3d) : déconnexion d'un
 * autre appareil et réauthentification par le mot de passe.
 *
 * Appelées par le composant client de « /reglages/appareils ». Protection
 * CSRF native des actions serveur (Origin comparé à Host) ; entrées
 * revalidées par Zod dans les cas d'usage (règle 13).
 *
 * Pourquoi `input: unknown` : une action serveur est un point d'entrée HTTP
 * public, appelable avec n'importe quel corps ; seule la validation Zod
 * compte.
 *
 * Rien n'est journalisé ici ; les réponses sont des codes fermés, sans détail
 * de la base ni de Supabase Auth (règle 5). Le mot de passe n'est jamais
 * renvoyé ni conservé.
 */
import { readRequestContext } from '../../auth/interface/composition';
import { reauthenticateWithPassword, revokeOtherDevice } from '../application/device-management';
import { createDeviceDependencies } from './composition';

/** Réponse d'une action, sans donnée sensible (codes fermés). */
export type DeviceActionResult =
  | { readonly status: 'ok' }
  | {
      readonly status: 'error';
      /** Motif, dans une liste fermée, traduit en message par le client. */
      readonly reason:
        | 'invalid_input'
        | 'not_found'
        | 'reauthentication_required'
        | 'code_required'
        | 'rejected'
        | 'not_signed_in'
        | 'mfa_required'
        | 'throttled'
        | 'unavailable';
    };

/**
 * Déconnecte un autre appareil du compte.
 *
 * @param input - `{ deviceId }`.
 * @returns `ok`, ou `reauthentication_required` si la base exige une
 *   authentification plus récente (le client demande alors le mot de passe).
 * @throws {ServerConfigurationError} si la configuration du serveur est
 *   invalide ; toute autre erreur inattendue est propagée sans détail.
 * @example
 * ```ts
 * const result = await revokeDeviceAction({ deviceId });
 * if (result.status === 'error' && result.reason === 'reauthentication_required') {
 *   // demander le mot de passe, puis appeler reauthenticateAction
 * }
 * ```
 */
export async function revokeDeviceAction(input: unknown): Promise<DeviceActionResult> {
  const result = await revokeOtherDevice(await createDeviceDependencies(), input);
  return result.outcome === 'revoked'
    ? { status: 'ok' }
    : { status: 'error', reason: result.outcome };
}

/**
 * Prouve le mot de passe du compte (et le code TOTP si MFA) pour la session
 * courante (10 minutes), sans la remplacer.
 *
 * @param input - `{ currentPassword, code? }`.
 * @returns `ok`, ou un motif de la liste fermée (`rejected` : mot de passe
 *   ou code incorrect ; `code_required` : le compte a la MFA).
 * @throws {ServerConfigurationError} si la configuration du serveur est
 *   invalide ; toute autre erreur inattendue est propagée sans détail.
 * @example
 * ```ts
 * const result = await reauthenticateAction({ currentPassword, code });
 * if (result.status === 'ok') await revokeDeviceAction({ deviceId });
 * ```
 */
export async function reauthenticateAction(input: unknown): Promise<DeviceActionResult> {
  const result = await reauthenticateWithPassword(
    await createDeviceDependencies(),
    await readRequestContext(),
    input,
  );
  return result.outcome === 'reauthenticated'
    ? { status: 'ok' }
    : { status: 'error', reason: result.outcome };
}
