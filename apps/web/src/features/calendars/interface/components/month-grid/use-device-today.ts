'use client';

/**
 * Jour de l'appareil pour l'AFFICHAGE de la grille du mois (ADR 0026, D1) :
 * mois initial et case « aujourd'hui ». Jamais pour décider d'une ouverture
 * (règle 3 : la base dit si une case est ouverte, à l'heure du serveur).
 *
 * Pourquoi `useSyncExternalStore` avec `null` côté serveur : le serveur ne
 * connaît pas la date de l'appareil ; lire la date au premier rendu donnerait
 * un contenu différent entre serveur et navigateur (erreur d'hydratation).
 * La date est relue quand l'onglet redevient visible (page laissée ouverte
 * pendant la nuit).
 */
import { useSyncExternalStore } from 'react';

import { dayKeyOfLocalDate, type DayKey } from './month-calendar';

/**
 * S'abonne au retour de l'onglet au premier plan.
 *
 * @param onChange - Rappel de React.
 * @returns Le désabonnement.
 */
function subscribeVisibility(onChange: () => void): () => void {
  document.addEventListener('visibilitychange', onChange);
  return () => {
    document.removeEventListener('visibilitychange', onChange);
  };
}

/**
 * Jour courant de l'appareil (texte, donc stable entre deux lectures du même jour).
 *
 * @returns La clé du jour.
 */
function readToday(): DayKey {
  return dayKeyOfLocalDate(new Date());
}

/**
 * Rendu serveur : aucune date connue.
 *
 * @returns `null`.
 */
function readNothing(): null {
  return null;
}

/**
 * Jour de l'appareil, ou `null` avant l'hydratation.
 *
 * @returns La clé du jour local, ou `null` côté serveur.
 * @example
 * ```ts
 * const today = useDeviceToday();
 * ```
 */
export function useDeviceToday(): DayKey | null {
  return useSyncExternalStore(subscribeVisibility, readToday, readNothing);
}
