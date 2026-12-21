/**
 * Adaptateurs Supabase de la maintenance planifiée (étape 8a, ADR 0022).
 *
 * - Purges : `public.run_maintenance_purges()` (`service_role`), qui renvoie
 *   une ligne de compteurs, ou aucune si un autre passage tient le verrou.
 * - Orphelins : `public.list_orphan_media(p_limit)` (`service_role`), qui
 *   renvoie les noms d'objets du bucket `item-media` sans révision actuelle.
 * - Suppression : API de stockage, client `service_role`, bucket
 *   `item-media` seulement. Pourquoi pas `storage.objects` directement :
 *   seule l'API de stockage efface aussi le fichier sur le disque.
 *
 * Toute réponse de la base est revalidée : un compteur qui n'est pas un
 * entier positif compte pour une panne (dont `expired_sessions` à NULL quand
 * la purge isolée des sessions a échoué, ADR 0050), un nom mal formé est
 * écarté (jamais transmis au stockage). Aucun nom n'est journalisé (règle 5).
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import { ITEM_MEDIA_BUCKET } from '../../calendars/infrastructure/supabase-items';
import type { MaintenanceStore, OrphanMediaRemover } from '../application/ports';

/** Colonnes de compteurs renvoyées par `run_maintenance_purges`. */
const PURGE_COUNTERS = [
  'audit_events',
  'auth_attempts',
  'released_pseudos',
  'contact_invitations',
  'contact_invitation_cooldowns',
  'calendars',
  'pending_items',
  // Tranches de refus de livraison de plus de 7 jours (8c, ADR 0040, D2).
  'security_signal_counts',
  // Transferts entre appareils expirés ou relevés (ADR 0047).
  'device_transfers',
  // Sessions échues (30 jours d'inactivité, 90 jours au plus), supprimées
  // jusqu'à deux heures avant que la RLS ne les refuse (ADR 0050, D3). Seul
  // compteur que la base peut renvoyer à NULL : la purge des sessions y est
  // isolée, et son échec (droit DELETE absent, interblocage avec GoTrue)
  // doit être signalé comme une panne, ce que fait `isCount` ci-dessous.
  'expired_sessions',
  // Tranches horaires de volume livré sorties de la fenêtre de 24 h
  // (ADR 0051, D1).
  'download_volume_buckets',
] as const;

/**
 * Nom d'objet acceptable : texte ASCII visible, sans `..` ni barre initiale,
 * 1 à 1 024 caractères. Pourquoi : la base désigne les noms, mais une
 * réponse inattendue ne doit jamais devenir un chemin hors du bucket.
 */
const OBJECT_NAME = /^(?!\/)(?!.*\.\.)[\x21-\x7e]{1,1024}$/;

/**
 * Dit si une valeur est un compteur valide (entier positif ou nul).
 *
 * @param value - Valeur reçue de la base.
 * @returns `true` si c'est un entier sûr, positif ou nul.
 */
function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Crée le port de la base de la maintenance.
 *
 * @param serviceClient - Client `service_role`.
 * @returns Le port `MaintenanceStore`.
 * @example
 * ```ts
 * const store = createSupabaseMaintenanceStore(createServiceSupabaseClient());
 * ```
 */
export function createSupabaseMaintenanceStore(
  serviceClient: LueurSupabaseClient,
): MaintenanceStore {
  return {
    async runPurges() {
      try {
        const { data, error } = await serviceClient.rpc('run_maintenance_purges');
        if (error !== null || !Array.isArray(data)) {
          return null;
        }
        // Aucune ligne : un autre passage tient le verrou, rien n'a été fait.
        const row = data[0] as Readonly<Record<string, unknown>> | undefined;
        if (row === undefined) {
          return 0;
        }
        let total = 0;
        for (const column of PURGE_COUNTERS) {
          const value = row[column];
          if (!isCount(value)) {
            return null;
          }
          total += value;
        }
        return total;
      } catch {
        return null;
      }
    },

    async listOrphans(limit) {
      try {
        const { data, error } = await serviceClient.rpc('list_orphan_media', { p_limit: limit });
        if (error !== null || !Array.isArray(data)) {
          return null;
        }
        const names: string[] = [];
        for (const row of data as readonly { name: unknown }[]) {
          // Nom mal formé : écarté, jamais transmis au stockage.
          if (typeof row.name === 'string' && OBJECT_NAME.test(row.name)) {
            names.push(row.name);
          }
        }
        return names;
      } catch {
        return null;
      }
    },
  };
}

/**
 * Crée le port de suppression des fichiers orphelins.
 *
 * @param serviceClient - Client `service_role`.
 * @returns Le port `OrphanMediaRemover`.
 * @example
 * ```ts
 * const remover = createSupabaseOrphanMediaRemover(createServiceSupabaseClient());
 * ```
 */
export function createSupabaseOrphanMediaRemover(
  serviceClient: LueurSupabaseClient,
): OrphanMediaRemover {
  return {
    async remove(names) {
      try {
        const { data, error } = await serviceClient.storage
          .from(ITEM_MEDIA_BUCKET)
          .remove([...names]);
        if (error !== null || !Array.isArray(data)) {
          return null;
        }
        // Objets effectivement supprimés, selon le stockage (relecture 8a, N5).
        return data.length;
      } catch {
        return null;
      }
    },
  };
}
