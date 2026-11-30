/**
 * Maintenance planifiée : purges de lignes et nettoyage du stockage
 * (étape 8a, ADR 0022, D2 et D3).
 *
 * Appelée par la route interne `POST /api/internal/maintenance`, elle-même
 * déclenchée une fois par heure par le planificateur.
 *
 * 1. La base exécute les purges (journal de sécurité, compteurs, pseudos
 *    libérés, invitations, calendriers supprimés depuis 24 h, envois
 *    abandonnés depuis 24 h), sous un verrou consultatif.
 * 2. La base désigne les fichiers orphelins par lots ; le serveur les
 *    supprime par l'API de stockage. Rien n'est supprimé sans que la base
 *    l'ait désigné ; un échec laisse les fichiers au passage suivant.
 *
 * Seuls des compteurs ressortent d'ici : aucun nom de fichier, aucun
 * identifiant n'est journalisé ni renvoyé (règle 5).
 */
import { reportTechnicalEvent } from '../../../server/observability/technical-events';
import type { MaintenanceStore, OrphanMediaRemover } from './ports';

/** Fichiers orphelins demandés par lot (le maximum accepté par la base). */
export const ORPHAN_BATCH_SIZE = 500;

/** Lots au plus par passage (5 000 fichiers). */
export const ORPHAN_MAX_BATCHES = 10;

/**
 * Durée au-delà de laquelle un passage ne demande plus de nouveau lot :
 * nettement moins que l'heure entre deux passages.
 */
export const MAINTENANCE_TIME_BUDGET_MS = 4 * 60 * 1000;

/** Dépendances d'un passage de maintenance. */
export interface MaintenanceDependencies {
  /** Purges et désignation des orphelins, en base (`service_role`). */
  readonly store: MaintenanceStore;
  /** Suppression par l'API de stockage (`service_role`). */
  readonly remover: OrphanMediaRemover;
  /** Horloge en millisecondes (injectée pour les tests ; `Date.now` sinon). */
  readonly now?: () => number;
}

/** Issue d'un passage de maintenance. */
export type MaintenanceOutcome =
  | {
      readonly outcome: 'completed';
      /** Lignes supprimées directement par les purges. */
      readonly rows: number;
      /** Fichiers orphelins supprimés. */
      readonly files: number;
      /** Fichiers orphelins dont la suppression a échoué (repris plus tard). */
      readonly failed: number;
    }
  | { readonly outcome: 'unavailable' };

/** Compteurs du nettoyage du stockage. */
interface CleanupCounts {
  readonly files: number;
  readonly failed: number;
  /** La base n'a pas répondu au premier lot. */
  readonly unavailable: boolean;
}

/**
 * Supprime les fichiers orphelins, par lots.
 *
 * Pourquoi s'arrêter au premier échec de suppression, même partiel (le
 * stockage refuse, ou en supprime moins que demandé) : la base désignerait
 * au lot suivant les mêmes fichiers, toujours présents ; insister ne ferait
 * que répéter l'échec. Le passage suivant réessaiera.
 *
 * @param dependencies - Base, stockage, horloge.
 * @returns Les compteurs.
 */
async function removeOrphans(dependencies: MaintenanceDependencies): Promise<CleanupCounts> {
  const now = dependencies.now ?? Date.now;
  const startedAt = now();
  let files = 0;
  let failed = 0;
  for (let batch = 0; batch < ORPHAN_MAX_BATCHES; batch += 1) {
    if (batch > 0 && now() - startedAt > MAINTENANCE_TIME_BUDGET_MS) {
      break;
    }
    const names = await dependencies.store.listOrphans(ORPHAN_BATCH_SIZE);
    if (names === null) {
      reportTechnicalEvent('error', 'maintenance_store_unavailable');
      // Panne au premier lot : rien n'a été fait. Plus tard : les lots déjà
      // supprimés restent comptés.
      return { files, failed, unavailable: batch === 0 };
    }
    if (names.length === 0) {
      break;
    }
    const removed = await dependencies.remover.remove(names);
    // Le stockage ne peut pas dire en avoir supprimé plus qu'on ne lui en a
    // demandé : la valeur est bornée par défense en profondeur.
    const count = removed === null ? 0 : Math.min(removed, names.length);
    files += count;
    if (count < names.length) {
      failed += names.length - count;
      // Un seul signalement par passage, sans aucun nom de fichier.
      reportTechnicalEvent('error', 'media_cleanup_failed');
      break;
    }
    if (names.length < ORPHAN_BATCH_SIZE) {
      break;
    }
  }
  return { files, failed, unavailable: false };
}

/**
 * Exécute un passage de maintenance : purges de lignes, puis nettoyage du
 * stockage.
 *
 * Le nettoyage est tenté même si les purges ont échoué : les deux sont
 * indépendants, et un fichier désigné orphelin l'est quel que soit l'état
 * des purges.
 *
 * @param dependencies - Base, stockage, horloge.
 * @returns Les compteurs, ou `unavailable` si la base n'a répondu ni aux
 *   purges ni au premier lot d'orphelins (l'une des deux suffit à le dire).
 * @example
 * ```ts
 * const result = await runMaintenance(createMaintenanceDependencies());
 * ```
 */
export async function runMaintenance(
  dependencies: MaintenanceDependencies,
): Promise<MaintenanceOutcome> {
  const rows = await dependencies.store.runPurges();
  if (rows === null) {
    reportTechnicalEvent('error', 'maintenance_store_unavailable');
  }
  const cleanup = await removeOrphans(dependencies);
  if (rows === null || cleanup.unavailable) {
    return { outcome: 'unavailable' };
  }
  return { outcome: 'completed', rows, files: cleanup.files, failed: cleanup.failed };
}
