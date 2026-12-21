/**
 * Doublures de la maintenance planifiée (étape 8a, ADR 0022), partagées par
 * les tests du cas d'usage et de la route interne.
 *
 * Aucune base, aucun stockage : la base est un script de réponses (purges,
 * puis un lot d'orphelins par appel), le stockage note les noms reçus et
 * refuse ou supprime partiellement sur commande. Chaque appel est noté
 * dans `calls`, pour vérifier l'ORDRE (purges avant orphelins, liste avant suppression).
 *
 * Depuis l'étape 8c (ADR 0040) : doublures du contrôle des alertes (signaux,
 * réservation en base, envoi à l'adresse d'exploitation), avec le même
 * journal des appels pour vérifier que la réservation précède l'envoi.
 *
 * Depuis l'ADR 0051 : les signaux calmes incluent le volume livré sur 24 h
 * (deux nombres d'octets à zéro).
 */
import type { MaintenanceDependencies } from './maintenance';
import type { SecuritySignals } from './ports';
import type { SecurityAlertDependencies } from './security-alerts';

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

/** Signaux calmes : aucun seuil atteint (ADR 0040, D3 ; ADR 0051, D2). */
export const QUIET_SIGNALS: SecuritySignals = {
  signInFailed: 0,
  signInThrottled: 0,
  signInLocked: 0,
  downloadHeavy: 0,
  downloadLocked: 0,
  accessRefused: 0,
  deliveredBytes24h: 0,
  maxAccountDeliveredBytes24h: 0,
};

/** Doublures et réglages d'un contrôle des alertes (étape 8c, ADR 0040). */
export interface SecurityAlertDoubles {
  /** Dépendances à passer à `runSecurityAlerts`. */
  readonly dependencies: SecurityAlertDependencies;
  /**
   * Journal des appels, dans l'ordre (`signals.readSignals`,
   * `signals.claimAlerts a,b`, `mailer.send a,b`), pour vérifier que la
   * réservation précède l'envoi.
   */
  readonly calls: string[];
  /** Catégories et signaux reçus par chaque envoi. */
  readonly sent: { categories: readonly string[]; signals: SecuritySignals }[];
  /** Réglages modifiables par le test. */
  readonly settings: {
    /** Réponse de la lecture : signaux, ou `null` (panne). */
    signals: SecuritySignals | null;
    /**
     * Réponse de la réservation : catégories réservées, `null` (panne), ou
     * `'all'` (tout ce qui est demandé, comportement d'une base sans alerte
     * récente).
     */
    claimed: readonly string[] | null | 'all';
    /** Réponse de l'envoi (`false` : échec SMTP). */
    delivered: boolean;
  };
}

/**
 * Crée les doublures du contrôle des alertes, réglées sur des signaux calmes,
 * une réservation qui accepte tout et un envoi qui réussit.
 *
 * @param options - Réglages de construction (facultatifs).
 * @param options.withMailer - `false` : aucune adresse d'exploitation
 *   (`mailer` à `null`). Par défaut, un envoi factice.
 * @returns Doublures, réglages et journal.
 */
export function createSecurityAlertDoubles(
  options: { withMailer?: boolean } = {},
): SecurityAlertDoubles {
  const calls: string[] = [];
  const sent: SecurityAlertDoubles['sent'] = [];
  const settings: SecurityAlertDoubles['settings'] = {
    signals: QUIET_SIGNALS,
    claimed: 'all',
    delivered: true,
  };
  return {
    calls,
    sent,
    settings,
    dependencies: {
      signals: {
        readSignals: () => {
          calls.push('signals.readSignals');
          return Promise.resolve(settings.signals);
        },
        claimAlerts: (categories) => {
          calls.push(`signals.claimAlerts ${categories.join(',')}`);
          return Promise.resolve(settings.claimed === 'all' ? [...categories] : settings.claimed);
        },
      },
      mailer:
        options.withMailer === false
          ? null
          : {
              send: (categories, signals) => {
                calls.push(`mailer.send ${categories.join(',')}`);
                sent.push({ categories: [...categories], signals });
                return Promise.resolve(settings.delivered);
              },
            },
    },
  };
}
