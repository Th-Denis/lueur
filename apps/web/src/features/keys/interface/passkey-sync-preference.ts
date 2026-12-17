/**
 * Préférence locale « une passkey synchronisée protège les clés de ce
 * compte » (ADR 0045).
 *
 * Posée quand CE navigateur crée une passkey synchronisée (trousseau iCloud,
 * gestionnaire Google…) et retirée dès que la liste des passkeys du compte
 * n'en compte plus aucune pour le jeu de clés actif (aucune passkey, ou
 * toutes à réenregistrer après une rotation : relecture ADR 0045, N2). Elle
 * ne sert qu'à adoucir le rappel de la phrase de récupération : bandeau
 * discret dans les réglages au lieu d'un bandeau sur chaque page.
 *
 * Pourquoi `localStorage` et non le serveur : la phrase « à noter » n'existe
 * que dans le coffre de l'appareil qui a créé le compte ; le rappel et sa
 * préférence vivent donc au même endroit. La valeur n'est pas un secret (un
 * simple « 1 »), et la modifier ne change que l'insistance d'un rappel pour
 * son propre compte, jamais un accès.
 *
 * Toute erreur de stockage (navigation privée, stockage bloqué) est ignorée :
 * le rappel reste alors insistant, ce qui est le choix prudent.
 */

/** Préfixe de la clé de stockage ; suivi de l'identifiant du compte. */
const STORAGE_PREFIX = 'lueur-passkey-synced:';

/**
 * Clé de stockage d'un compte.
 *
 * @param userId - Compte (UUID, pas un secret).
 * @returns La clé.
 */
function storageKey(userId: string): string {
  return `${STORAGE_PREFIX}${userId}`;
}

/**
 * Indique si une passkey synchronisée a été créée pour ce compte depuis ce
 * navigateur.
 *
 * @param userId - Compte de la session.
 * @returns `true` si la préférence est posée ; `false` sinon ou en cas
 *   d'erreur de stockage.
 */
export function hasSyncedPasskey(userId: string): boolean {
  try {
    return localStorage.getItem(storageKey(userId)) === '1';
  } catch {
    return false;
  }
}

/**
 * Pose ou retire la préférence d'un compte.
 *
 * @param userId - Compte de la session.
 * @param synced - `true` pour la poser, `false` pour la retirer.
 */
export function setSyncedPasskey(userId: string, synced: boolean): void {
  try {
    if (synced) {
      localStorage.setItem(storageKey(userId), '1');
    } else {
      localStorage.removeItem(storageKey(userId));
    }
  } catch {
    // Stockage indisponible : rappel insistant (voir l'en-tête).
  }
}
