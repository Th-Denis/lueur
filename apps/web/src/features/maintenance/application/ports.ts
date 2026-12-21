/**
 * Ports de la maintenance planifiée (étape 8a, ADR 0022).
 *
 * La couche application ne connaît ni Supabase ni le stockage : elle demande
 * à la base d'exécuter les purges de lignes et de désigner les fichiers
 * orphelins, puis demande au stockage de supprimer ces fichiers. Aucun port
 * ne lève : une panne est rendue par `null` ou `false`, et le passage
 * suivant (une heure plus tard) reprend là où celui-ci s'est arrêté.
 *
 * Depuis l'étape 8c (ADR 0040) : signaux de sécurité et alertes à
 * l'adresse d'exploitation ; depuis le lot C (ADR 0051), volume livré sur
 * 24 h dans ces signaux.
 */
import type { SecurityAlertCategory } from './security-alerts';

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

/**
 * Signaux de sécurité (étape 8c, ADR 0040, D1) : des nombres seulement,
 * aucun compte, aucune adresse, aucune empreinte. Fenêtre de la dernière
 * heure, sauf les deux volumes livrés, sur 24 h glissantes (ADR 0051, D2).
 */
export interface SecuritySignals {
  /** Échecs de connexion (journal de sécurité, `sign_in_failed`). */
  readonly signInFailed: number;
  /** Connexions bloquées par le compteur (journal, `sign_in_throttled`). */
  readonly signInThrottled: number;
  /** Compteurs de connexion (identifiant ou IP) verrouillés en ce moment. */
  readonly signInLocked: number;
  /** Comptes à 1 000 téléchargements ou plus dans leur fenêtre de 24 h. */
  readonly downloadHeavy: number;
  /** Compteurs de téléchargement (compte ou IP) verrouillés en ce moment. */
  readonly downloadLocked: number;
  /** Refus de livraison (case pas encore ouverte, autre compte, item inconnu). */
  readonly accessRefused: number;
  /**
   * Octets livrés à tous les comptes sur les 24 dernières heures (ADR 0051,
   * D2). Pourquoi 24 h et non la dernière heure : la sortie de données se
   * mesure à la journée ; une heure chargée ne dit rien du mois.
   */
  readonly deliveredBytes24h: number;
  /**
   * Plus gros volume livré à un seul compte sur 24 h (octets ; 0 si aucun).
   * Le compte lui-même n'est jamais renvoyé : l'enquête se fait en base
   * (procédure d'incident).
   */
  readonly maxAccountDeliveredBytes24h: number;
}

/** Base de données : signaux de sécurité et réservation des alertes. */
export interface SecuritySignalStore {
  /**
   * Lit les signaux (`public.read_security_signals`) : dernière heure, et
   * 24 h glissantes pour le volume livré.
   *
   * @returns Les nombres, ou `null` si la base ne répond pas ou répond une
   *   forme inattendue.
   */
  readSignals(): Promise<SecuritySignals | null>;
  /**
   * Réserve l'envoi des alertes (`public.claim_security_alerts`) : la base
   * ne renvoie que les catégories qui n'ont pas eu d'email depuis 6 h, et
   * note l'envoi avant qu'il ait lieu.
   *
   * @param categories - Catégories déclenchées (1 à 4, sans doublon).
   * @returns Les catégories réservées, ou `null` si la base ne répond pas.
   */
  claimAlerts(categories: readonly SecurityAlertCategory[]): Promise<readonly string[] | null>;
}

/** Envoi d'une alerte à l'adresse d'exploitation (ADR 0040, D4). */
export interface OpsAlertMailer {
  /**
   * Envoie UN email groupé pour les catégories à signaler ; ne lève jamais.
   *
   * @param categories - Catégories à signaler (réservées en base, ou en
   *   dépassement fort malgré un email de moins de 6 h, N3), dans l'ordre
   *   d'affichage.
   * @param signals - Nombres de la dernière heure, 24 h pour le volume livré
   *   (seule donnée variable).
   * @returns `false` si l'envoi a échoué.
   */
  send(categories: readonly SecurityAlertCategory[], signals: SecuritySignals): Promise<boolean>;
}
