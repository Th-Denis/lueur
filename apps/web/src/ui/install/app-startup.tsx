'use client';

/**
 * Démarrage côté navigateur, monté une fois par le layout racine
 * (ADR 0029, D1) :
 * - capte l'événement d'installation dès le chargement (il ne se déclenche
 *   qu'une fois par page) ;
 * - enregistre `/sw.js` (portée `/`), qui sert la page hors ligne et rend
 *   l'installation en un geste possible.
 *
 * L'enregistrement ne demande aucune permission (les notifications restent
 * soumises au clic « Activer », ADR 0021). Un échec (navigateur sans service
 * worker, service workers bloqués) est ignoré : le site fonctionne sans.
 * N'affiche rien.
 */
import { useEffect } from 'react';

import { startInstallPromptCapture } from './install-prompt';

/** Adresse fixe du service worker, à la racine de l'origine. */
const SERVICE_WORKER_PATH = '/sw.js';

/**
 * Démarrage fait une seule fois par chargement de page. Pourquoi un drapeau
 * de module : en développement, le mode strict de React exécute les effets
 * deux fois ; deux captures doubleraient les écouteurs d'installation.
 */
let started = false;

/**
 * Lance la capture de l'installation et l'enregistrement du service worker.
 *
 * @returns Rien (aucun rendu).
 */
export function AppStartup(): null {
  useEffect(() => {
    if (started) {
      return;
    }
    started = true;
    startInstallPromptCapture();
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register(SERVICE_WORKER_PATH, { scope: '/' }).catch(() => {
        // Échec ignoré : sans service worker, seuls la page hors ligne et le
        // bouton direct d'installation manquent ; aucun détail n'est
        // journalisé (règle 5).
      });
    }
  }, []);
  return null;
}
