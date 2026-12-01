'use client';

/**
 * Retire la pastille de l'icône de l'application installée (ADR 0030) à
 * l'ouverture des calendriers reçus : les cases du jour sont alors sous les
 * yeux de l'utilisateur.
 *
 * La pastille est posée par le service worker à chaque notification du jour
 * de révélation, sans chiffre. Sans effet là où l'API n'existe pas ; un échec
 * est ignoré. N'affiche rien.
 *
 * Composant client monté par la page serveur `/recus` : l'API de pastille
 * n'existe que dans le navigateur. Le service worker la retire aussi au clic
 * sur la notification ; ce composant couvre l'ouverture de `/recus` par un
 * autre chemin (onglet « Reçus », icône de l'application).
 */
import { useEffect } from 'react';

/**
 * Retire la pastille au montage.
 *
 * @returns Rien (aucun rendu).
 */
export function ClearAppBadge(): null {
  useEffect(() => {
    if ('clearAppBadge' in navigator) {
      navigator.clearAppBadge().catch(() => {
        // Pastille facultative.
      });
    }
  }, []);
  return null;
}
