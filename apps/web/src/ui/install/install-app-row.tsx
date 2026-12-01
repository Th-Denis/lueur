'use client';

/**
 * Ligne « Installer l'application » des réglages (ADR 0029, D4).
 *
 * Selon le navigateur :
 * - Chrome, Edge, Samsung Internet (événement d'installation disponible) :
 *   un toucher ouvre la fenêtre d'installation du système ;
 * - iPhone, iPad : les deux étapes de Safari, dépliées sous la ligne ;
 * - autres navigateurs : les étapes du menu du navigateur ;
 * - application déjà ouverte depuis l'écran d'accueil : rien n'est affiché.
 *
 * Le mode n'est connu qu'après le premier rendu dans le navigateur (le
 * serveur ne sait rien de l'appareil) : la ligne n'apparaît qu'à ce moment.
 */
import { useState, useSyncExternalStore, type ReactNode } from 'react';

import { ChevronRightIcon } from '../icons';
import { LogoMark } from '../logo';
import {
  chooseInstallMode,
  installedDuringVisit,
  installPromptSnapshot,
  promptInstall,
  subscribeInstallPrompt,
  type InstallMode,
} from './install-prompt';

/** Mode « déjà installée » : rien à afficher. */
const INSTALLED: InstallMode = 'installed';

/**
 * Mode d'installation lu dans le navigateur : affichage en application
 * installée, événement gardé, appareil.
 *
 * @returns Le mode à proposer.
 */
function currentInstallMode(): InstallMode {
  if (installedDuringVisit()) {
    return INSTALLED;
  }
  return chooseInstallMode({
    standalone:
      window.matchMedia('(display-mode: standalone)').matches ||
      // Safari d'iOS : propriété non standard de l'application installée.
      (navigator as Navigator & { standalone?: boolean }).standalone === true,
    promptAvailable: installPromptSnapshot() !== null,
    userAgent: navigator.userAgent,
    maxTouchPoints: navigator.maxTouchPoints,
  });
}

/**
 * Ligne d'installation, à placer dans une liste `row-list`.
 *
 * @returns La ligne (élément de liste), ou rien si l'application est déjà
 *   installée ou avant le premier rendu dans le navigateur.
 */
export function InstallAppRow(): ReactNode {
  // Mode lu dans le navigateur à chaque changement de l'événement gardé ;
  // côté serveur, « installed » : rien n'est rendu avant l'hydratation.
  const storeMode = useSyncExternalStore(
    subscribeInstallPrompt,
    currentInstallMode,
    () => INSTALLED,
  );
  const [showSteps, setShowSteps] = useState(false);
  const [installed, setInstalled] = useState(false);
  const mode: InstallMode = installed ? INSTALLED : storeMode;
  if (mode === 'installed') {
    return null;
  }

  return (
    <li className="install-row">
      <button
        type="button"
        className="row-link row-button"
        aria-expanded={mode === 'prompt' ? undefined : showSteps}
        onClick={() => {
          if (mode === 'prompt') {
            promptInstall()
              .then((accepted) => {
                if (accepted) {
                  setInstalled(true);
                }
              })
              .catch(() => {
                // Fenêtre refusée par le navigateur (événement périmé) :
                // les consignes du menu prennent le relais.
                setShowSteps(true);
              });
          } else {
            setShowSteps(!showSteps);
          }
        }}
      >
        <LogoMark size={24} />
        <span>Installer l’application</span>
        <ChevronRightIcon />
      </button>
      {mode !== 'prompt' && showSteps ? <InstallSteps mode={mode} /> : null}
    </li>
  );
}

/**
 * Étapes à suivre quand le site ne peut pas ouvrir lui-même l'installation.
 *
 * @param props - Mode : Safari d'iOS ou menu du navigateur.
 * @returns La liste des étapes.
 */
function InstallSteps({ mode }: { readonly mode: 'ios' | 'menu' }): ReactNode {
  return (
    <ol className="install-steps">
      {mode === 'ios' ? (
        <>
          <li>
            Dans Safari, touchez <strong>Partager</strong> (le carré avec une flèche vers le haut).
          </li>
          <li>
            Choisissez <strong>Sur l’écran d’accueil</strong>, puis <strong>Ajouter</strong>.
          </li>
        </>
      ) : (
        <>
          <li>Ouvrez le menu du navigateur (⋮ ou ☰).</li>
          <li>
            Choisissez <strong>Installer l’application</strong> ou{' '}
            <strong>Ajouter à l’écran d’accueil</strong>.
          </li>
        </>
      )}
    </ol>
  );
}
