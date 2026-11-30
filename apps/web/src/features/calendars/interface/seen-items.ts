/**
 * Cases déjà découvertes sur cet appareil (étape 7a, ADR 0019, D3).
 *
 * Pourquoi sur l'appareil seulement, jamais en base : enregistrer « ouverte
 * par le destinataire » côté serveur donnerait un accusé de lecture à
 * l'expéditeur (specs 7 bis, métadonnées). L'appareil s'en sert seulement
 * pour savoir s'il rejoue l'animation d'ouverture ou affiche la miniature.
 *
 * Une entrée par case (`lueur:item-seen:v1:<compte>:<item>` = `1`), comme les
 * épingles des clés : deux onglets ne s'écrasent pas. Effacées avec les
 * autres traces du compte par l'option « appareil partagé » de la
 * déconnexion.
 */
import type { KeyValueStorage } from './title-copies';

/** Préfixe des entrées. */
export const ITEM_SEEN_PREFIX = 'lueur:item-seen:v1';

/** Cases découvertes d'un compte. */
export interface SeenItems {
  /**
   * Dit si la case a déjà été découverte sur cet appareil.
   *
   * @param itemId - Item.
   * @returns `true` si oui.
   */
  has(itemId: string): boolean;
  /**
   * Retient qu'une case a été découverte.
   *
   * @param itemId - Item.
   */
  add(itemId: string): void;
}

/**
 * Crée la mémoire des cases découvertes.
 *
 * @param storage - `localStorage`, ou `null` (mémoire de la page seulement).
 * @param accountId - Compte de la session.
 * @returns La mémoire.
 * @example
 * ```ts
 * const seen = createSeenItems(window.localStorage, userId);
 * ```
 */
export function createSeenItems(storage: KeyValueStorage | null, accountId: string): SeenItems {
  // Copie en mémoire : une case ouverte reste « découverte » pendant la
  // visite même si le stockage refuse d'écrire (plein, navigation privée).
  const inMemory = new Set<string>();
  const entry = (itemId: string): string => `${ITEM_SEEN_PREFIX}:${accountId}:${itemId}`;
  return {
    has(itemId) {
      if (inMemory.has(itemId)) {
        return true;
      }
      try {
        return storage?.getItem(entry(itemId)) === '1';
      } catch {
        return false;
      }
    },
    add(itemId) {
      inMemory.add(itemId);
      try {
        storage?.setItem(entry(itemId), '1');
      } catch {
        // Stockage plein ou interdit : la mémoire vaut pour la page.
      }
    },
  };
}

/**
 * Mémoire des cases découvertes sur le `localStorage` du navigateur, ou en
 * mémoire seulement s'il est inaccessible.
 *
 * @param accountId - Compte de la session.
 * @returns La mémoire.
 */
export function browserSeenItems(accountId: string): SeenItems {
  try {
    return createSeenItems(window.localStorage, accountId);
  } catch {
    return createSeenItems(null, accountId);
  }
}
