/**
 * Installation de l'application sur l'écran d'accueil (ADR 0029, D4) :
 * capture de l'événement `beforeinstallprompt` et choix des consignes selon
 * le navigateur.
 *
 * Pourquoi un petit magasin au niveau du module : le navigateur ne déclenche
 * `beforeinstallprompt` qu'une fois par chargement de page, souvent avant
 * que l'utilisateur ait ouvert les réglages. Il est donc capté dès le
 * démarrage (`startInstallPromptCapture`, appelé par le layout racine) et
 * gardé ici jusqu'à ce que la ligne « Installer l'application » s'en serve.
 */

/**
 * Événement `beforeinstallprompt` (Chrome, Edge, Samsung Internet), absent
 * des types DOM standard.
 */
export interface InstallPromptEvent extends Event {
  /** Ouvre la fenêtre d'installation du système. */
  prompt(): Promise<void>;
  /** Choix de l'utilisateur, une fois la fenêtre fermée. */
  readonly userChoice: Promise<{ readonly outcome: 'accepted' | 'dismissed' }>;
}

/**
 * Façon d'installer proposée à l'écran :
 * - `prompt` : bouton qui ouvre la fenêtre du système ;
 * - `ios` : consignes de Safari (Partager → « Sur l'écran d'accueil ») ;
 * - `menu` : consignes du menu du navigateur (autres cas) ;
 * - `installed` : déjà ouverte depuis l'écran d'accueil, rien à proposer.
 */
export type InstallMode = 'prompt' | 'ios' | 'menu' | 'installed';

/** Ce que l'environnement du navigateur dit de l'installation. */
export interface InstallEnvironment {
  /** Page ouverte comme application installée (`display-mode: standalone`). */
  readonly standalone: boolean;
  /** Événement d'installation disponible. */
  readonly promptAvailable: boolean;
  /** Identification du navigateur (`navigator.userAgent`). */
  readonly userAgent: string;
  /** Nombre de points de contact (`navigator.maxTouchPoints`). */
  readonly maxTouchPoints: number;
}

/**
 * Choisit la façon d'installer à proposer.
 *
 * iPad récent : il s'annonce comme un Mac ; un écran tactile le trahit (un
 * Mac n'a pas d'écran tactile).
 *
 * @param environment - Voir `InstallEnvironment`.
 * @returns La façon d'installer.
 * @example
 * ```ts
 * chooseInstallMode({ standalone: false, promptAvailable: true, userAgent, maxTouchPoints: 5 });
 * // 'prompt'
 * ```
 */
export function chooseInstallMode(environment: InstallEnvironment): InstallMode {
  if (environment.standalone) {
    return 'installed';
  }
  if (environment.promptAvailable) {
    return 'prompt';
  }
  const appleMobile =
    /iPhone|iPad|iPod/.test(environment.userAgent) ||
    (environment.userAgent.includes('Macintosh') && environment.maxTouchPoints > 1);
  return appleMobile ? 'ios' : 'menu';
}

/** Événement gardé, ou `null`. */
let deferredPrompt: InstallPromptEvent | null = null;
/** Installation faite pendant cette visite. */
let installedNow = false;
/** Abonnés (composants affichés) à prévenir d'un changement. */
const listeners = new Set<() => void>();

/** Prévient les abonnés. */
function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

/**
 * Commence à capter l'événement d'installation ; à appeler une fois, au
 * démarrage de la page (`AppStartup`). Sans effet hors navigateur. Chaque
 * appel ajoute ses écouteurs : l'appelant garantit l'appel unique.
 */
export function startInstallPromptCapture(): void {
  if (typeof window === 'undefined') {
    return;
  }
  window.addEventListener('beforeinstallprompt', (event) => {
    // Empêche le bandeau automatique du navigateur : l'installation est
    // proposée dans les réglages, au moment choisi par l'utilisateur.
    event.preventDefault();
    deferredPrompt = event as InstallPromptEvent;
    notify();
  });
  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    installedNow = true;
    notify();
  });
}

/**
 * Abonnement aux changements (pour `useSyncExternalStore`).
 *
 * @param listener - Fonction rappelée à chaque changement.
 * @returns La fonction de désabonnement.
 */
export function subscribeInstallPrompt(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Instantané de l'état (pour `useSyncExternalStore`).
 *
 * @returns L'événement gardé, ou `null`.
 */
export function installPromptSnapshot(): InstallPromptEvent | null {
  return deferredPrompt;
}

/**
 * Vrai si l'application vient d'être installée pendant cette visite.
 *
 * @returns `true` après l'événement `appinstalled`.
 */
export function installedDuringVisit(): boolean {
  return installedNow;
}

/**
 * Ouvre la fenêtre d'installation du système avec l'événement gardé. Un
 * événement ne sert qu'une fois : il est oublié, quel que soit le choix.
 *
 * @returns `true` si l'utilisateur a accepté l'installation ; `false` s'il
 *   l'a refusée ou si aucun événement n'est gardé.
 * @throws Erreur du navigateur (`DOMException`) si `prompt()` est refusé,
 *   par exemple hors d'un geste de l'utilisateur ; aucune erreur métier.
 * @example
 * ```ts
 * button.onclick = () => void promptInstall().then((accepted) => accepted && hideRow());
 * ```
 */
export async function promptInstall(): Promise<boolean> {
  const event = deferredPrompt;
  if (event === null) {
    return false;
  }
  deferredPrompt = null;
  notify();
  await event.prompt();
  const choice = await event.userChoice;
  return choice.outcome === 'accepted';
}
