/**
 * Adaptateur Supabase des signaux de sécurité (étape 8c, ADR 0040).
 *
 * - Lecture : `public.read_security_signals()` (`service_role`), une ligne
 *   d'entiers sur la dernière heure, plus deux volumes en octets sur 24 h
 *   glissantes (ADR 0051, D2), jamais un compte ni une empreinte (D1).
 * - Réservation : `public.claim_security_alerts(p_categories)`
 *   (`service_role`), qui ne renvoie que les catégories sans email depuis
 *   6 h et note l'envoi avant qu'il ait lieu (D4).
 *
 * Toute réponse est revalidée : une ligne absente, en trop, ou un compteur
 * qui n'est pas un entier positif compte pour une panne ; une catégorie
 * renvoyée qui n'a pas été demandée est ignorée.
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import type { SecuritySignals, SecuritySignalStore } from '../application/ports';

/** Correspondance colonne de la base → champ du port. */
const SIGNAL_COLUMNS: Readonly<Record<keyof SecuritySignals, string>> = {
  signInFailed: 'sign_in_failed_count',
  signInThrottled: 'sign_in_throttled_count',
  signInLocked: 'sign_in_locked_count',
  downloadHeavy: 'download_heavy_count',
  downloadLocked: 'download_locked_count',
  accessRefused: 'access_refused_count',
  deliveredBytes24h: 'delivered_bytes_24h',
  maxAccountDeliveredBytes24h: 'max_account_delivered_bytes_24h',
};

/**
 * Dit si une valeur est un compteur valide (entier sûr, positif ou nul).
 *
 * Pourquoi `Number.isSafeInteger` suffit aussi pour les volumes (colonnes
 * `bigint`, reçues en nombre JSON) : un entier sûr va jusqu'à 2^53 - 1 octets
 * (8 Pio), très loin de tout volume livré en 24 h ; au-delà, la valeur
 * perdrait sa précision et compterait pour une panne plutôt que d'être
 * arrondie en silence.
 *
 * @param value - Valeur reçue de la base.
 * @returns `true` si c'est un compteur.
 */
function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Revalide la réponse de `read_security_signals`.
 *
 * @param data - Réponse brute (tableau de lignes attendu).
 * @returns Les signaux, ou `null` si la forme est inattendue.
 */
export function parseSecuritySignals(data: unknown): SecuritySignals | null {
  if (!Array.isArray(data) || data.length !== 1) {
    return null;
  }
  const row: unknown = data[0];
  if (typeof row !== 'object' || row === null) {
    return null;
  }
  const record = row as Readonly<Record<string, unknown>>;
  const signals: Partial<Record<keyof SecuritySignals, number>> = {};
  for (const [field, column] of Object.entries(SIGNAL_COLUMNS)) {
    const value = record[column];
    if (!isCount(value)) {
      return null;
    }
    signals[field as keyof SecuritySignals] = value;
  }
  return signals as SecuritySignals;
}

/**
 * Crée le port des signaux de sécurité.
 *
 * @param serviceClient - Client `service_role`.
 * @returns Le port `SecuritySignalStore`.
 * @example
 * ```ts
 * const store = createSupabaseSecuritySignalStore(createServiceSupabaseClient());
 * ```
 */
export function createSupabaseSecuritySignalStore(
  serviceClient: LueurSupabaseClient,
): SecuritySignalStore {
  return {
    async readSignals() {
      try {
        const { data, error } = await serviceClient.rpc('read_security_signals');
        return error === null ? parseSecuritySignals(data) : null;
      } catch {
        return null;
      }
    },
    async claimAlerts(categories) {
      try {
        const { data, error } = await serviceClient.rpc('claim_security_alerts', {
          p_categories: [...categories],
        });
        if (error !== null || !Array.isArray(data)) {
          return null;
        }
        // Défense en profondeur : rien d'autre que ce qui a été demandé.
        return data.filter(
          (value): value is string =>
            typeof value === 'string' && (categories as readonly string[]).includes(value),
        );
      } catch {
        return null;
      }
    },
  };
}
