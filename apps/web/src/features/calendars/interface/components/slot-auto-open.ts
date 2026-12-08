/**
 * Règle d'ouverture automatique d'une case dans la visionneuse (ADR 0042,
 * option A), isolée de `SlotDoor` pour être testée seule
 * (slot-auto-open.test.ts).
 *
 * Pourquoi une règle à part : elle protège la règle 3 (aucune photo non
 * révélée téléchargée) et les plafonds de téléchargement (règle 13). La
 * relecture de sécurité a montré qu'un test sur la seule phase « ouverte »
 * relançait un téléchargement juste après une ouverture manuelle (N1) : seule
 * une case vue AVANT toute action sur la porte s'ouvre seule.
 */

/**
 * Temps de présence sur une étape avant son ouverture automatique, en
 * millisecondes.
 *
 * Pourquoi (relecture de sécurité, N2) : un balayage rapide sur plusieurs
 * cases déjà vues ne doit pas lancer une révélation complète par case
 * traversée (quota quotidien, bande passante, alerte « pics de
 * téléchargements »). 300 ms : imperceptible quand on s'arrête sur une photo,
 * plus long que le passage d'une étape à l'autre en balayant.
 */
export const AUTO_OPEN_DELAY_MS = 300;

/** État de la case utile à la décision. */
export interface AutoOpenInput {
  /** Ouverture automatique demandée par l'appelant (visionneuse). */
  readonly autoOpen: boolean;
  /** Déjà tentée pour cette porte : jamais deux fois. */
  readonly alreadyAttempted: boolean;
  /**
   * Phase PROPRE de la porte (avant la prise en compte de « déjà vue ») :
   * `closed` tant que personne n'a agi sur elle.
   */
  readonly doorPhase: 'closed' | 'loading' | 'opening' | 'open' | 'error';
  /** Case déjà vue (base ou visite, ADR 0038). */
  readonly alreadySeen: boolean;
  /** Case ouverte selon la BASE (heure du serveur, fuseau effectif). */
  readonly slotIsOpen: boolean;
  /** Item de la case présent (seulement si la case est ouverte). */
  readonly hasItem: boolean;
  /** Clé de signature de l'expéditeur crue par le contrôle local. */
  readonly hasSigningKey: boolean;
}

/**
 * Dit si une porte doit s'ouvrir seule.
 *
 * @param input - État de la case.
 * @returns `true` seulement pour une case que la base dit ouverte, avec son
 *   item et une clé crue, déjà vue, sur laquelle personne n'a encore agi, et
 *   si l'ouverture automatique n'a pas déjà été tentée.
 * @example
 * ```ts
 * shouldAutoOpen({ autoOpen: true, alreadyAttempted: false, doorPhase: 'closed',
 *   alreadySeen: true, slotIsOpen: true, hasItem: true, hasSigningKey: true }); // true
 * ```
 */
export function shouldAutoOpen(input: AutoOpenInput): boolean {
  return (
    input.autoOpen &&
    !input.alreadyAttempted &&
    input.doorPhase === 'closed' &&
    input.alreadySeen &&
    input.slotIsOpen &&
    input.hasItem &&
    input.hasSigningKey
  );
}
