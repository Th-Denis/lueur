/**
 * Doublures de la maintenance planifiée (étape 8a, ADR 0022), partagées par
 * les tests du cas d'usage et de la route interne.
 *
 * Aucune base, aucun stockage : la base est un script de réponses (purges,
 * puis un lot d'orphelins par appel), le stockage note les noms reçus et
 * refuse ou supprime partiellement sur commande. Chaque appel est noté
 * dans `calls`, pour vérifier l'ORDRE (purges avant orphelins, liste avant suppression).
 */
import type { MaintenanceDependencies } from './maintenance';

/** Doublures et réglages d'un passage de maintenance. */
export interface MaintenanceDoubles {
  /** Dépendances à passer à `runMaintenance` (horloge fixe par défaut). */
  readonly dependencies: MaintenanceDependencies;
  /** Journal des appels, dans l'ordre. */
  readonly calls: string[];
  /** Noms reçus par chaque appel de suppression. */
  readonly removed: (readonly string[])[];
  /** Réglages modifiables par le test. */
  readonly settings: {
    /** Réponse des purges : nombre de lignes, ou `null` (panne). */
    purges: number | null;
    /**
     * Réponses successives de `listOrphans` ; une fois épuisées : `[]`
     * (plus aucun orphelin). `null` : panne.
     */
    batches: (readonly string[] | null)[];
    /** Numéros (à partir de 1) des appels de suppression refusés (`null`). */
    failingRemovals: Set<number>;
    /**
     * Nombre d'objets que le stockage dit avoir supprimés, par numéro
     * d'appel (à partir de 1) ; par défaut, tous les noms reçus.
     */
    removalCounts: Map<number, number>;
  };
}

/**
 * Lot d'orphelins factices, aux chemins de la forme écrite par la base.
 *
 * @param size - Nombre de noms.
 * @param seed - Graine (lots distincts).
 * @returns Les noms.
 */
export function orphanBatch(size: number, seed: number): string[] {
  return Array.from(
    { length: size },
    (_, index) =>
      `0190f0f0-0000-7000-8000-${String(seed).padStart(12, '0')}/` +
      `0190f0f0-0000-7000-8000-${String(index).padStart(12, '0')}/1/photo`,
  );
}

/**
 * Crée les doublures, réglées sur un passage sans rien à faire.
 *
 * @returns Doublures, réglages et journal.
 */
export function createMaintenanceDoubles(): MaintenanceDoubles {
  const calls: string[] = [];
  const removed: (readonly string[])[] = [];
  const settings: MaintenanceDoubles['settings'] = {
    purges: 0,
    batches: [],
    failingRemovals: new Set(),
    removalCounts: new Map(),
  };
  let removals = 0;
  return {
    calls,
    removed,
    settings,
    dependencies: {
      store: {
        runPurges: () => {
          calls.push('store.runPurges');
          return Promise.resolve(settings.purges);
        },
        listOrphans: (limit) => {
          calls.push(`store.listOrphans ${String(limit)}`);
          const next = settings.batches.shift();
          return Promise.resolve(next === undefined ? [] : next);
        },
      },
      remover: {
        remove: (names) => {
          removals += 1;
          calls.push(`remover.remove ${String(names.length)}`);
          removed.push([...names]);
          if (settings.failingRemovals.has(removals)) {
            return Promise.resolve(null);
          }
          return Promise.resolve(settings.removalCounts.get(removals) ?? names.length);
        },
      },
      now: () => 0,
    },
  };
}
