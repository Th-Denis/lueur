/**
 * Mémoire des cases déjà vues confiée aux portes des cases (`slot-door.tsx`).
 *
 * Historique : depuis l'étape 7a (ADR 0019, D3), les cases découvertes étaient
 * retenues sur l'appareil seulement (`lueur:item-seen:v1:<compte>:<item>` dans
 * le `localStorage`). Depuis l'ADR 0038 (D1), l'état « vu » est en base,
 * lisible du seul destinataire (aucun accusé de lecture), et la vue « Reçus »
 * n'écrit ni ne lit plus le `localStorage` : un cache local réécrirait des
 * vues que la base efface volontairement (média remplacé, destinataire
 * retiré ; relecture de sécurité ADR 0038, N5).
 *
 * Restent ici le contrat de la mémoire, et le préfixe des anciennes entrées,
 * toujours effacées avec les autres traces du compte par l'option « appareil
 * partagé » de la déconnexion (navigateurs utilisés avant l'ADR 0038).
 */

/** Préfixe des anciennes entrées du `localStorage` (avant l'ADR 0038). */
export const ITEM_SEEN_PREFIX = 'lueur:item-seen:v1';

/** Cases vues d'un compte. */
export interface SeenItems {
  /**
   * Dit si la case a déjà été vue (base, ou pendant cette visite).
   *
   * @param itemId - Item.
   * @returns `true` si oui.
   */
  has(itemId: string): boolean;
  /**
   * Retient qu'une case vient d'être vue (et la signale à la base).
   *
   * @param itemId - Item.
   */
  add(itemId: string): void;
}
