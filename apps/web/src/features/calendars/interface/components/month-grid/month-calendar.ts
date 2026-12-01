/**
 * Calcul pur d'une grille de mois (ADR 0026, D1), sans rien de propre aux
 * calendriers reçus : la même logique sert à la vue reçue (`received-month/`)
 * et à la gestion de ses propres calendriers (`owner-month/`, ADR 0026, D5).
 *
 * Les jours sont des clés texte `AAAA-MM-JJ` (« date flottante », sans
 * fuseau), comme la partie date de `reveal_local` : une case se range sous
 * son jour par simple lecture du texte, sans aucune conversion de fuseau.
 *
 * Pourquoi des calculs en UTC : un `Date` construit en UTC ne subit ni
 * changement d'heure ni fuseau de l'appareil ; il ne sert ici qu'à compter
 * les jours d'un mois et le jour de la semaine d'une date du calendrier.
 * L'heure de l'appareil n'est lue que par `dayKeyOfLocalDate`, pour
 * l'AFFICHAGE de « aujourd'hui » : elle ne décide jamais d'une ouverture
 * (règle 3 : c'est la base qui dit si une case est ouverte).
 */

/** Jour du calendrier, forme `AAAA-MM-JJ`. */
export type DayKey = string;

/** Mois affiché. */
export interface MonthKey {
  /** Année (ex. 2026). */
  readonly year: number;
  /** Mois, de 1 (janvier) à 12 (décembre). */
  readonly month: number;
}

/** Forme d'une clé de jour valide. */
const DAY_KEY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Complète un nombre par des zéros à gauche.
 *
 * @param value - Nombre positif.
 * @param width - Largeur voulue.
 * @returns Le texte.
 */
function pad(value: number, width: number): string {
  return String(value).padStart(width, '0');
}

/**
 * Construit la clé d'un jour.
 *
 * @param year - Année.
 * @param month - Mois (1 à 12).
 * @param day - Jour du mois (1 à 31).
 * @returns La clé `AAAA-MM-JJ`.
 * @example
 * ```ts
 * dayKey(2026, 12, 3); // « 2026-12-03 »
 * ```
 */
export function dayKey(year: number, month: number, day: number): DayKey {
  return `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`;
}

/**
 * Lit une clé de jour, ou la partie date d'une date flottante
 * (`AAAA-MM-JJTHH:MM:SS`).
 *
 * @param value - Texte à lire.
 * @returns Le jour, ou `null` si le texte n'est pas une date valide (un
 *   31 avril est refusé).
 * @example
 * ```ts
 * parseDayKey('2026-12-24T08:00:00'); // { year: 2026, month: 12, day: 24 }
 * ```
 */
export function parseDayKey(
  value: string,
): { readonly year: number; readonly month: number; readonly day: number } | null {
  const match = DAY_KEY_PATTERN.exec(value.slice(0, 10));
  if (match === null) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth({ year, month })) {
    return null;
  }
  return { year, month, day };
}

/**
 * Nombre de jours d'un mois.
 *
 * @param month - Mois.
 * @returns De 28 à 31.
 */
export function daysInMonth(month: MonthKey): number {
  // Le jour 0 du mois suivant est le dernier jour de ce mois.
  return new Date(Date.UTC(month.year, month.month, 0)).getUTCDate();
}

/**
 * Mois d'un jour.
 *
 * @param day - Clé de jour valide.
 * @returns Le mois, ou `null` si la clé est invalide.
 */
export function monthOfDay(day: DayKey): MonthKey | null {
  const parsed = parseDayKey(day);
  return parsed === null ? null : { year: parsed.year, month: parsed.month };
}

/**
 * Décale un mois.
 *
 * @param month - Mois de départ.
 * @param delta - Nombre de mois (négatif : vers le passé).
 * @returns Le nouveau mois.
 * @example
 * ```ts
 * shiftMonth({ year: 2026, month: 1 }, -1); // { year: 2025, month: 12 }
 * ```
 */
export function shiftMonth(month: MonthKey, delta: number): MonthKey {
  const index = month.year * 12 + (month.month - 1) + delta;
  return { year: Math.floor(index / 12), month: (((index % 12) + 12) % 12) + 1 };
}

/**
 * Dit si deux mois sont identiques.
 *
 * @param a - Premier mois.
 * @param b - Second mois.
 * @returns `true` si oui.
 */
export function sameMonth(a: MonthKey, b: MonthKey): boolean {
  return a.year === b.year && a.month === b.month;
}

/**
 * Semaines d'un mois, du lundi au dimanche (usage français). Les cases hors
 * du mois valent `null` : la grille les laisse vides.
 *
 * @param month - Mois.
 * @returns De 4 à 6 semaines de 7 cases.
 * @example
 * ```ts
 * buildMonthWeeks({ year: 2026, month: 12 })[0];
 * // [null, '2026-12-01', '2026-12-02', …, '2026-12-06'] (le 1er est un mardi)
 * ```
 */
export function buildMonthWeeks(month: MonthKey): (DayKey | null)[][] {
  // getUTCDay : 0 = dimanche ; on décale pour que lundi = 0.
  const firstWeekday = (new Date(Date.UTC(month.year, month.month - 1, 1)).getUTCDay() + 6) % 7;
  const cells: (DayKey | null)[] = Array.from({ length: firstWeekday }, () => null);
  for (let day = 1; day <= daysInMonth(month); day += 1) {
    cells.push(dayKey(month.year, month.month, day));
  }
  while (cells.length % 7 !== 0) {
    cells.push(null);
  }
  const weeks: (DayKey | null)[][] = [];
  for (let start = 0; start < cells.length; start += 7) {
    weeks.push(cells.slice(start, start + 7));
  }
  return weeks;
}

/**
 * Jour de l'appareil (date locale), pour l'AFFICHAGE seulement : mois
 * initial et mise en évidence d'aujourd'hui. Jamais pour décider d'une
 * ouverture.
 *
 * @param now - Instant à convertir (horloge de l'appareil).
 * @returns La clé du jour local.
 */
export function dayKeyOfLocalDate(now: Date): DayKey {
  return dayKey(now.getFullYear(), now.getMonth() + 1, now.getDate());
}

/** Intitulés courts des jours, du lundi au dimanche. */
export const WEEKDAY_LABELS = [
  { short: 'L', long: 'lundi' },
  { short: 'M', long: 'mardi' },
  { short: 'M', long: 'mercredi' },
  { short: 'J', long: 'jeudi' },
  { short: 'V', long: 'vendredi' },
  { short: 'S', long: 'samedi' },
  { short: 'D', long: 'dimanche' },
] as const;

/** Format « décembre 2026 » ; dates lues en UTC pour ne subir aucun décalage. */
const MONTH_FORMAT = new Intl.DateTimeFormat('fr-FR', {
  month: 'long',
  year: 'numeric',
  timeZone: 'UTC',
});

/** Format « 3 décembre 2026 ». */
const DAY_FORMAT = new Intl.DateTimeFormat('fr-FR', {
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  timeZone: 'UTC',
});

/**
 * Intitulé d'un mois.
 *
 * @param month - Mois.
 * @returns « décembre 2026 ».
 */
export function formatMonth(month: MonthKey): string {
  return MONTH_FORMAT.format(new Date(Date.UTC(month.year, month.month - 1, 1)));
}

/**
 * Intitulé d'un jour.
 *
 * @param day - Clé de jour.
 * @returns « 3 décembre 2026 », ou la clé telle quelle si elle est invalide.
 */
export function formatDay(day: DayKey): string {
  const parsed = parseDayKey(day);
  return parsed === null
    ? day
    : DAY_FORMAT.format(new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day)));
}

/**
 * Numéro du jour dans le mois, affiché dans la case.
 *
 * @param day - Clé de jour.
 * @returns « 1 » à « 31 ».
 */
export function dayNumber(day: DayKey): string {
  return String(Number(day.slice(8, 10)));
}
