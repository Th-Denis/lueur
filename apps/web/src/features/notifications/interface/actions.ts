'use server';

/**
 * Action serveur des préférences de notification (étape 7b-1, ADR 0020, D4).
 *
 * Une action serveur est un point d'entrée public, appelable avec n'importe
 * quel corps : la validation Zod, la session, l'étape MFA et le compteur par
 * IP sont faits par le cas d'usage, jamais supposés ici.
 */
import { readRequestContext } from '../../auth/interface/composition';
import { updateNotificationSettings } from '../application/settings';
import { createSettingsDependencies } from './composition';

/** Réponse de l'action, sans donnée sensible (codes fermés). */
export type SettingsActionResult =
  | { readonly status: 'ok' }
  | {
      readonly status: 'error';
      /** Motif, dans une liste fermée, traduit en message par le client. */
      readonly reason:
        | 'invalid_input'
        | 'throttled'
        | 'forbidden'
        | 'not_signed_in'
        | 'mfa_required'
        | 'unavailable';
    };

/**
 * Enregistre les préférences de notification du compte.
 *
 * @param input - `{ notifyByEmail }`.
 * @returns `ok`, ou un motif de la liste fermée.
 * @throws {ServerConfigurationError} si la configuration du serveur est
 *   invalide ; toute autre erreur inattendue est propagée sans détail.
 * @example
 * ```ts
 * const result = await updateNotificationSettingsAction({ notifyByEmail: false });
 * ```
 */
export async function updateNotificationSettingsAction(
  input: unknown,
): Promise<SettingsActionResult> {
  const result = await updateNotificationSettings(
    await createSettingsDependencies(),
    await readRequestContext(),
    input,
  );
  return result.outcome === 'done' ? { status: 'ok' } : { status: 'error', reason: result.outcome };
}
