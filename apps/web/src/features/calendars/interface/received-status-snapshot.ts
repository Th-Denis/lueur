/**
 * Instantané de l'état des calendriers reçus envoyé au navigateur
 * (ADR 0038, D3), et calendrier des vérifications en arrière-plan.
 *
 * Fonctions pures, partagées par le serveur (mise en page, action) et par
 * le composant client de la pastille ; testées sans navigateur.
 *
 * Pourquoi une signature plutôt que l'état complet : le navigateur n'a besoin
 * que de savoir SI quelque chose a changé (pour recharger la page) et s'il
 * reste quelque chose à voir (pour la pastille). La signature ne contient que
 * des données du compte lui-même (identifiants de ses calendriers reçus et
 * deux compteurs), jamais affichées.
 */
import type { ReceivedStatus } from '../application/received-ports';

/** Instantané transmis au navigateur. */
export interface ReceivedStatusSnapshot {
  /** Au moins une case à voir : pastille de l'onglet « Reçus ». */
  readonly hasUnseen: boolean;
  /** Empreinte de l'état : la page n'est rechargée que si elle change. */
  readonly signature: string;
  /** Secondes avant la prochaine ouverture connue (dans l'heure), ou `null`. */
  readonly nextRevealInSeconds: number | null;
}

/**
 * Événement de fenêtre émis quand l'état « vu » vient de changer dans cet
 * onglet (case affichée et enregistrée) : la pastille de l'onglet « Reçus »
 * redemande l'état sans attendre la vérification régulière.
 */
export const RECEIVED_CHANGED_EVENT = 'lueur:received-changed';

/** Intervalle des vérifications régulières, app visible (60 s). */
export const STATUS_POLL_INTERVAL_MS = 60_000;

/**
 * Délai minimal entre deux vérifications déclenchées par un événement (retour
 * dans l'app, case vue) : évite une rafale de requêtes.
 */
export const STATUS_MIN_GAP_MS = 5_000;

/**
 * Marge ajoutée après l'heure d'ouverture annoncée : l'horloge du serveur
 * décide (règle 3) ; redemander un peu après évite de tomber juste avant.
 */
export const REVEAL_MARGIN_MS = 1_500;

/**
 * Construit l'instantané envoyé au navigateur.
 *
 * @param status - État lu par la base.
 * @returns L'instantané (pastille, signature, prochaine ouverture).
 * @example
 * ```ts
 * toReceivedStatusSnapshot(status).hasUnseen;
 * ```
 */
export function toReceivedStatusSnapshot(status: ReceivedStatus): ReceivedStatusSnapshot {
  return {
    hasUnseen: status.unseenCalendarIds.length > 0,
    signature: [
      String(status.openItemCount),
      String(status.readyItemCount),
      status.unseenCalendarIds.join(','),
    ].join('|'),
    nextRevealInSeconds: status.nextRevealInSeconds,
  };
}

/**
 * Délai avant la vérification suivante : la prochaine ouverture connue si
 * elle tombe avant la vérification régulière, sinon l'intervalle régulier.
 *
 * L'heure de l'appareil n'intervient pas : le délai vient du serveur, en
 * secondes relatives, et ne sert qu'à choisir QUAND redemander.
 *
 * @param nextRevealInSeconds - Indice du serveur, ou `null`.
 * @returns Le délai en millisecondes.
 * @example
 * ```ts
 * nextCheckDelayMs(10); // 11 500
 * ```
 */
export function nextCheckDelayMs(nextRevealInSeconds: number | null): number {
  if (nextRevealInSeconds === null) {
    return STATUS_POLL_INTERVAL_MS;
  }
  return Math.min(STATUS_POLL_INTERVAL_MS, nextRevealInSeconds * 1000 + REVEAL_MARGIN_MS);
}

/**
 * Dit si la page doit être rechargée après une vérification.
 *
 * @param previous - Signature connue (celle du dernier affichage), ou `null`
 *   si aucune n'était connue (première lecture : elle sert de référence).
 * @param next - Signature lue.
 * @returns Vrai seulement si une signature était connue et qu'elle a changé.
 * @example
 * ```ts
 * shouldRefresh(null, '3|10|'); // false : première lecture, simple référence
 * shouldRefresh('3|10|', '4|10|'); // true : une case vient de s'ouvrir
 * ```
 */
export function shouldRefresh(previous: string | null, next: string): boolean {
  return previous !== null && previous !== next;
}
