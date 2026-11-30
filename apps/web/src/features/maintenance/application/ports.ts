/**
 * Ports de la maintenance planifiée (étape 8a, ADR 0022).
 *
 * La couche application ne connaît ni Supabase ni le stockage : elle demande
 * à la base d'exécuter les purges de lignes et de désigner les fichiers
 * orphelins, puis demande au stockage de supprimer ces fichiers. Aucun port
 * ne lève : une panne est rendue par `null` ou `false`, et le passage
 * suivant (une heure plus tard) reprend là où celui-ci s'est arrêté.
 */

/** Base de données : purges et désignation des fichiers orphelins. */
export interface MaintenanceStore {
  /**
   * Exécute les purges de lignes (`public.run_maintenance_purges`).
   *
   * @returns Le nombre total de lignes supprimées directement (les lignes
   *   cascadées ne sont pas comptées ; 0 si un autre passage tient le
   *   verrou), ou `null` si la base ne répond pas.
   */
  runPurges(): Promise<number | null>;
  /**
   * Désigne au plus `limit` fichiers orphelins du bucket `item-media`
   * (`public.list_orphan_media`).
   *
   * @param limit - Taille du lot, de 1 à 500.
   * @returns Les noms des objets à supprimer, ou `null` si la base ne
   *   répond pas.
   */
  listOrphans(limit: number): Promise<readonly string[] | null>;
}

/** Stockage : suppression des fichiers désignés par la base. */
export interface OrphanMediaRemover {
  /**
   * Supprime des objets du bucket `item-media` par l'API de stockage.
   *
   * @param names - Noms désignés par la base, jamais d'autres.
   * @returns Le nombre d'objets que le stockage dit avoir supprimés, ou
   *   `null` s'il a refusé la demande. Pourquoi un nombre et pas un booléen :
   *   le stockage peut répondre sans erreur sans avoir tout supprimé ; la
   *   différence est comptée en échec (relecture 8a, N5).
   */
  remove(names: readonly string[]): Promise<number | null>;
}
