/**
 * Logique pure de la grille du propriétaire (ADR 0026, Conséquences et D4) :
 * regroupement de ses photos par jour, mois affiché au départ, nombre de
 * fichiers encore acceptés pour un jour, date d'ouverture d'une sélection,
 * envoi des photos l'une après l'autre avec arrêt à la première erreur, et
 * textes (nom accessible d'une case, progression, bilan d'un envoi).
 *
 * Rien n'est déchiffré ici, et aucune heure de l'appareil ne décide de quoi
 * que ce soit : « aujourd'hui » ne sert qu'à choisir le mois AFFICHÉ.
 *
 * Pourquoi un plafond de 5 côté client alors que la base l'impose déjà
 * (23514 « trop de photos ce jour-là ») : éviter de préparer, chiffrer et
 * commencer à envoyer une sélection qui sera refusée au milieu. La base reste
 * seule juge (deux onglets peuvent remplir le même jour en même temps).
 */
import { revealLocalSchema } from '@lueur/core';

import type { OwnedItem } from '../../../application/item-ports';
import { formatDay, monthOfDay, type DayKey, type MonthKey } from '../month-grid/month-calendar';

/**
 * Nombre maximal de photos par jour et par calendrier : celui de la base
 * (`private.max_items_per_day()`, migration 20261208090000, ADR 0026, D4).
 */
export const MAX_PHOTOS_PER_DAY = 5;

/** Heure proposée par défaut pour une sélection : minuit (début du jour). */
export const DEFAULT_REVEAL_TIME = '00:00';

/** Forme d'une heure saisie : HH:MM (champ `type="time"` à la minute). */
const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * Jour d'une date d'ouverture flottante : sa partie date, lue dans le texte
 * (aucune conversion de fuseau, comme `reveal_local::date` en base).
 *
 * @param revealLocal - Forme AAAA-MM-JJTHH:MM:SS.
 * @returns La clé `AAAA-MM-JJ`.
 */
export function dayOfRevealLocal(revealLocal: string): DayKey {
  return revealLocal.slice(0, 10);
}

/**
 * Regroupe les photos par jour d'ouverture.
 *
 * @param items - Photos du calendrier (dans n'importe quel ordre).
 * @returns Pour chaque jour qui a au moins une photo, ses photos par heure
 *   d'ouverture croissante, puis par identifiant (ordre stable, le même que
 *   `calendar_item_slots`).
 * @example
 * ```ts
 * groupItemsByDay(items).get('2026-12-24'); // [photo de 08:00, photo de 18:00]
 * ```
 */
export function groupItemsByDay(
  items: readonly OwnedItem[],
): ReadonlyMap<DayKey, readonly OwnedItem[]> {
  const sorted = [...items].sort(
    (a, b) =>
      a.revealLocal.localeCompare(b.revealLocal) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const days = new Map<DayKey, OwnedItem[]>();
  for (const item of sorted) {
    const day = dayOfRevealLocal(item.revealLocal);
    const group = days.get(day);
    if (group === undefined) {
      days.set(day, [item]);
    } else {
      group.push(item);
    }
  }
  return days;
}

/**
 * Mois affiché à l'ouverture de la page : celui de la prochaine photo à
 * venir (le jour le plus proche, aujourd'hui compris, qui a une photo),
 * sinon le mois d'aujourd'hui.
 *
 * Pourquoi « aujourd'hui compris » : une photo programmée pour ce soir est
 * encore « à venir » pour son propriétaire. Le jour de l'appareil ne sert
 * qu'à l'affichage (règle 3 : la base décide seule des ouvertures).
 *
 * @param items - Photos du calendrier.
 * @param today - Jour de l'appareil (`AAAA-MM-JJ`).
 * @returns Le mois à afficher.
 * @example
 * ```ts
 * pickInitialMonth(items, '2026-12-01'); // { year: 2026, month: 12 } ou le mois de la suivante
 * ```
 */
export function pickInitialMonth(items: readonly OwnedItem[], today: DayKey): MonthKey | null {
  let next: DayKey | null = null;
  for (const item of items) {
    const day = dayOfRevealLocal(item.revealLocal);
    // Comparaison de textes AAAA-MM-JJ : l'ordre alphabétique est l'ordre
    // chronologique.
    if (day >= today && (next === null || day < next)) {
      next = day;
    }
  }
  return (next === null ? null : monthOfDay(next)) ?? monthOfDay(today);
}

/**
 * Nombre de photos qu'on peut encore ajouter à un jour.
 *
 * @param present - Photos déjà présentes ce jour-là (en attente comprises :
 *   la base les compte aussi).
 * @returns De 0 à 5.
 * @example
 * ```ts
 * acceptedFileCount(3); // 2
 * ```
 */
export function acceptedFileCount(present: number): number {
  return Math.max(0, Math.min(MAX_PHOTOS_PER_DAY, MAX_PHOTOS_PER_DAY - present));
}

/** Verdict sur une sélection de fichiers pour un jour. */
export type SelectionCheck =
  | { readonly status: 'ok' }
  | { readonly status: 'empty' }
  | { readonly status: 'too_many'; readonly allowed: number };

/**
 * Vérifie qu'une sélection tient dans la place restante du jour.
 *
 * Pourquoi refuser toute la sélection plutôt qu'en garder une partie :
 * l'utilisateur choisit lui-même les photos à garder ; en envoyer une partie
 * prise au hasard le surprendrait.
 *
 * @param present - Photos déjà présentes ce jour-là.
 * @param selected - Nombre de fichiers sélectionnés.
 * @returns `ok`, `empty` (rien de choisi) ou `too_many` avec la place restante.
 */
export function checkSelection(present: number, selected: number): SelectionCheck {
  if (selected <= 0) {
    return { status: 'empty' };
  }
  const allowed = acceptedFileCount(present);
  return selected > allowed ? { status: 'too_many', allowed } : { status: 'ok' };
}

/**
 * Date d'ouverture d'une sélection : le jour de la case et l'heure choisie
 * (une seule fois pour toute la sélection), sous la forme signée.
 *
 * @param day - Jour de la case (`AAAA-MM-JJ`).
 * @param time - Heure saisie (`HH:MM`) ; vide : minuit.
 * @returns La forme `AAAA-MM-JJTHH:MM:SS` validée par `revealLocalSchema`
 *   (2020 à 2100), ou `null` si elle est refusée.
 * @example
 * ```ts
 * revealLocalOf('2026-12-24', '08:00'); // '2026-12-24T08:00:00'
 * ```
 */
export function revealLocalOf(day: DayKey, time: string): string | null {
  const chosen = time === '' ? DEFAULT_REVEAL_TIME : time;
  if (!TIME_PATTERN.test(chosen)) {
    return null;
  }
  const parsed = revealLocalSchema.safeParse(`${day}T${chosen}:00`);
  return parsed.success ? parsed.data : null;
}

/** Bilan d'un envoi l'un après l'autre. */
export interface SequenceReport<F, R> {
  /** Fichiers envoyés, dans l'ordre. */
  readonly sent: readonly F[];
  /** Premier échec, ou `null` si tout est passé. */
  readonly failure: {
    readonly file: F;
    /** Résultat refusé, ou erreur levée par l'envoi. */
    readonly cause:
      | { readonly kind: 'result'; readonly result: R }
      | { readonly kind: 'thrown'; readonly error: unknown };
  } | null;
  /** Fichiers jamais tentés, après l'échec. */
  readonly skipped: readonly F[];
}

/**
 * Envoie des fichiers l'un après l'autre, et s'arrête au premier échec.
 *
 * Pourquoi pas en parallèle : la route de dépôt n'accorde que 2 places par
 * compte (ADR 0017, relecture N2), chaque photo préparée occupe plusieurs Mo
 * en mémoire, et l'ordre d'envoi doit rester celui de la sélection. Pourquoi
 * s'arrêter : une erreur (clé d'un destinataire changée, jour plein, session
 * expirée) toucherait presque toujours les suivantes ; mieux vaut dire
 * clairement ce qui est passé que d'accumuler des refus.
 *
 * @param files - Fichiers, dans l'ordre de la sélection.
 * @param send - Envoi d'un fichier (préparation, scellement, dépôt).
 * @param succeeded - Dit si un résultat est un succès.
 * @param onSent - Appelé après chaque succès avec le nombre envoyé.
 * @returns Le bilan.
 * @example
 * ```ts
 * const report = await sendInOrder(files, sendOne, (r) => r === 'ok', setCount);
 * ```
 */
export async function sendInOrder<F, R>(
  files: readonly F[],
  send: (file: F, index: number) => Promise<R>,
  succeeded: (result: R) => boolean,
  onSent: (count: number) => void = () => undefined,
): Promise<SequenceReport<F, R>> {
  const sent: F[] = [];
  for (const [index, file] of files.entries()) {
    let result: R;
    try {
      // Séquentiel voulu : chaque envoi attend le précédent (voir ci-dessus).
      result = await send(file, index);
    } catch (error) {
      return {
        sent,
        failure: { file, cause: { kind: 'thrown', error } },
        skipped: files.slice(index + 1),
      };
    }
    if (!succeeded(result)) {
      return {
        sent,
        failure: { file, cause: { kind: 'result', result } },
        skipped: files.slice(index + 1),
      };
    }
    sent.push(file);
    onSent(sent.length);
  }
  return { sent, failure: null, skipped: [] };
}

/**
 * Progression d'un envoi.
 *
 * @param sent - Photos déjà envoyées.
 * @param total - Photos de la sélection.
 * @returns « 2 sur 4 envoyées », « 1 sur 1 envoyée ».
 */
export function formatProgress(sent: number, total: number): string {
  return `${String(sent)} sur ${String(total)} ${sent > 1 ? 'envoyées' : 'envoyée'}`;
}

/**
 * Bilan lisible d'un envoi interrompu : ce qui est passé, ce qui a échoué,
 * ce qui n'a pas été tenté.
 *
 * @param report - Bilan de `sendInOrder`, avec les noms des fichiers.
 * @param reason - Raison de l'échec, déjà rédigée (message fermé).
 * @returns Le message affiché (jamais envoyé au serveur ni journalisé).
 */
export function describeInterruption(
  report: SequenceReport<{ readonly name: string }, unknown>,
  reason: string,
): string {
  if (report.failure === null) {
    return '';
  }
  const total = report.sent.length + 1 + report.skipped.length;
  const passed =
    report.sent.length === 0
      ? 'Aucune photo n’a été envoyée.'
      : `${formatProgress(report.sent.length, total)} : ${report.sent.map((file) => `« ${file.name} »`).join(', ')}.`;
  const skipped =
    report.skipped.length === 0
      ? ''
      : ` Non tentées : ${report.skipped.map((file) => `« ${file.name} »`).join(', ')}.`;
  return `${passed} Échec pour « ${report.failure.file.name} » : ${reason}${skipped}`;
}

/** Résumé d'un jour pour sa case. */
export interface DaySummary {
  /** Nombre de photos ce jour-là. */
  readonly count: number;
  /** Photos figées (déjà ouvertes chez un destinataire). */
  readonly frozen: number;
  /** Envois inachevés. */
  readonly pending: number;
}

/**
 * Résume les photos d'un jour.
 *
 * @param items - Photos du jour.
 * @returns Le résumé.
 */
export function summarizeDay(items: readonly OwnedItem[]): DaySummary {
  return {
    count: items.length,
    frozen: items.filter((item) => item.frozen).length,
    pending: items.filter((item) => item.status === 'pending').length,
  };
}

/**
 * Nom accessible d'une case : la date, puis son contenu.
 *
 * @param day - Jour.
 * @param summary - Résumé de ses photos.
 * @returns Par exemple « 24 décembre 2026 : 3 photos, dont 1 figée ».
 * @example
 * ```ts
 * dayCellLabel('2026-12-24', { count: 0, frozen: 0, pending: 0 });
 * // « 24 décembre 2026 : aucune photo, en ajouter »
 * ```
 */
export function dayCellLabel(day: DayKey, summary: DaySummary): string {
  const date = formatDay(day);
  if (summary.count === 0) {
    return `${date} : aucune photo, en ajouter`;
  }
  const details: string[] = [];
  if (summary.frozen > 0) {
    details.push(`${String(summary.frozen)} ${summary.frozen > 1 ? 'figées' : 'figée'}`);
  }
  if (summary.pending > 0) {
    details.push(
      `${String(summary.pending)} ${summary.pending > 1 ? 'envois inachevés' : 'envoi inachevé'}`,
    );
  }
  const count = summary.count > 1 ? `${String(summary.count)} photos` : '1 photo';
  return details.length === 0
    ? `${date} : ${count}`
    : `${date} : ${count}, dont ${details.join(' et ')}`;
}

/**
 * Nombre de cartes dessinées pour une pile : 2 ou 3, jamais plus (la photo
 * du dessus et une ou deux cartes décalées dessous).
 *
 * @param count - Photos du jour (2 ou plus).
 * @returns 2 ou 3.
 */
export function stackDepth(count: number): 2 | 3 {
  return count >= 3 ? 3 : 2;
}
