/**
 * Logique pure de la vue unifiée des calendriers reçus (ADR 0026, D1) :
 * filtre, regroupement des cases par jour et par calendrier, couleur stable
 * de chaque calendrier, nom accessible d'un jour et cases à voir (ADR 0038).
 *
 * Aucune donnée déchiffrée n'est nécessaire ici, sauf le titre, utilisé
 * seulement pour départager deux calendriers d'un même expéditeur dans un
 * nom accessible (isolé par des marques d'isolement Unicode).
 *
 * Fichier sans `'use client'` : la page serveur l'utilise aussi pour valider
 * le filtre lu dans l'adresse.
 */
import type { CalendarSlot } from '../../../application/received-ports';
import { formatDay, type DayKey } from '../month-grid/month-calendar';

/** Calendrier vu par cette logique : son identifiant et ses cases. */
export interface CalendarSlots {
  /** Identifiant du calendrier. */
  readonly id: string;
  /** Cases, par date d'ouverture croissante. */
  readonly slots: readonly CalendarSlot[];
}

/** Cases d'un calendrier pour un jour donné. */
export interface DayGroup {
  /** Calendrier. */
  readonly calendarId: string;
  /** Cases de ce jour, par date d'ouverture croissante. */
  readonly slots: readonly CalendarSlot[];
  /** Nombre de cases déjà ouvertes (décidé par la base). */
  readonly openCount: number;
  /**
   * Nombre de cases ouvertes mais pas encore vues par ce compte (ADR 0038,
   * D2) : ce sont elles qui portent la pastille « à voir ».
   */
  readonly unseenCount: number;
  /** Nombre de cases encore fermées. */
  readonly lockedCount: number;
}

/**
 * Valide le filtre lu dans l'adresse (`?calendrier={id}`).
 *
 * Pourquoi n'accepter qu'un identifiant de la liste : la valeur vient de
 * l'adresse (entrée non fiable, règle 13). Une valeur inconnue, mal formée,
 * répétée ou absente donne « Tous », sans distinguer les cas.
 *
 * @param raw - Valeur brute du paramètre (texte, tableau ou absent).
 * @param knownIds - Identifiants des calendriers reçus.
 * @returns L'identifiant retenu, ou `null` (« Tous »).
 * @example
 * ```ts
 * resolveCalendarFilter(searchParams.calendrier, ids);
 * ```
 */
export function resolveCalendarFilter(raw: unknown, knownIds: readonly string[]): string | null {
  return typeof raw === 'string' && knownIds.includes(raw) ? raw : null;
}

/**
 * Calendriers visibles avec un filtre.
 *
 * @param calendars - Calendriers, dans l'ordre des puces.
 * @param filter - Calendrier choisi, ou `null` (« Tous »).
 * @returns Les calendriers visibles, dans le même ordre.
 */
export function filterCalendars<T extends { readonly id: string }>(
  calendars: readonly T[],
  filter: string | null,
): readonly T[] {
  return filter === null ? calendars : calendars.filter((calendar) => calendar.id === filter);
}

/**
 * Range les cases par jour (partie date de `reveal_local`, sans fuseau) puis
 * par calendrier, dans l'ordre des calendriers donné (celui des puces).
 *
 * @param calendars - Calendriers visibles, dans l'ordre des puces.
 * @returns Pour chaque jour qui a au moins une case, un groupe par calendrier.
 * @example
 * ```ts
 * const days = groupSlotsByDay(visible);
 * days.get('2026-12-03'); // [{ calendarId, slots, openCount, unseenCount, lockedCount }, …]
 * ```
 */
export function groupSlotsByDay(
  calendars: readonly CalendarSlots[],
): ReadonlyMap<DayKey, readonly DayGroup[]> {
  const days = new Map<DayKey, DayGroup[]>();
  for (const calendar of calendars) {
    const byDay = new Map<DayKey, CalendarSlot[]>();
    for (const slot of calendar.slots) {
      const day = slot.revealLocal.slice(0, 10);
      const list = byDay.get(day) ?? [];
      list.push(slot);
      byDay.set(day, list);
    }
    for (const [day, slots] of byDay) {
      // Tri défensif : l'ordre de la base est déjà celui-ci (date puis id).
      const ordered = [...slots].sort(
        (a, b) => a.revealLocal.localeCompare(b.revealLocal) || a.itemId.localeCompare(b.itemId),
      );
      const openCount = ordered.filter((slot) => slot.isOpen).length;
      const unseenCount = ordered.filter((slot) => slot.isOpen && !slot.isSeen).length;
      const groups = days.get(day) ?? [];
      groups.push({
        calendarId: calendar.id,
        slots: ordered,
        openCount,
        unseenCount,
        lockedCount: ordered.length - openCount,
      });
      days.set(day, groups);
    }
  }
  return days;
}

/** Nombre de couleurs de calendrier (classes `.calendar-color-0` à `-3`). */
export const CALENDAR_COLOR_COUNT = 4;

/**
 * Couleur de chaque calendrier : un indice dans `CALENDAR_COLOR_COUNT`.
 *
 * Pourquoi par identifiant croissant (UUID v7, donc ordre de création) et non
 * par ordre des puces : un calendrier reçu plus tard s'ajoute à la fin, sans
 * changer la couleur des autres.
 *
 * @param ids - Identifiants des calendriers.
 * @returns L'indice de couleur de chacun.
 */
export function calendarColors(ids: readonly string[]): ReadonlyMap<string, number> {
  const colors = new Map<string, number>();
  [...new Set(ids)]
    .sort((a, b) => a.localeCompare(b))
    .forEach((id, index) => {
      colors.set(id, index % CALENDAR_COLOR_COUNT);
    });
  return colors;
}

/** Calendrier à nommer dans un libellé accessible. */
export interface NameableCalendar {
  /** Identifiant. */
  readonly id: string;
  /** Pseudo du propriétaire (validé côté serveur), ou `null` s'il n'est plus un contact. */
  readonly pseudo: string | null;
  /** Titre ouvert, ou `null` (pas encore ouvert, illisible ou bloqué). */
  readonly title: string | null;
}

/** Nom d'un propriétaire qui n'est plus un contact. */
export const FORMER_CONTACT = 'un ancien contact';

/**
 * Nom court de chaque calendrier dans un libellé accessible : le pseudo de
 * l'expéditeur, suivi du titre si cet expéditeur a offert plusieurs
 * calendriers.
 *
 * Pourquoi les marques U+2068 / U+2069 autour du titre : un titre forgé
 * pourrait contenir des marques bidirectionnelles ; elles restent isolées et
 * ne débordent pas sur le reste du libellé (relecture 5b, N10).
 *
 * @param calendars - Calendriers.
 * @returns Le nom de chacun.
 */
export function calendarNames(calendars: readonly NameableCalendar[]): ReadonlyMap<string, string> {
  const perOwner = new Map<string, number>();
  for (const calendar of calendars) {
    const owner = calendar.pseudo ?? FORMER_CONTACT;
    perOwner.set(owner, (perOwner.get(owner) ?? 0) + 1);
  }
  const names = new Map<string, string>();
  for (const calendar of calendars) {
    const owner = calendar.pseudo ?? FORMER_CONTACT;
    const shared = (perOwner.get(owner) ?? 0) > 1;
    names.set(
      calendar.id,
      shared && calendar.title !== null ? `${owner} (\u2068${calendar.title}\u2069)` : owner,
    );
  }
  return names;
}

/**
 * Accorde « photo » avec un nombre.
 *
 * @param count - Nombre.
 * @param singular - Forme au singulier.
 * @param plural - Forme au pluriel.
 * @returns « 1 photo ouverte », « 2 photos ouvertes »…
 */
function counted(count: number, singular: string, plural: string): string {
  return `${String(count)} ${count > 1 ? plural : singular}`;
}

/**
 * Nom accessible d'un jour de la grille.
 *
 * @param day - Jour.
 * @param groups - Groupes de ce jour, dans l'ordre des puces.
 * @param names - Nom court de chaque calendrier (`calendarNames`).
 * @returns Par exemple « 3 décembre 2026 : 2 photos ouvertes et 1 photo à
 *   voir de Léa, 1 photo à venir de Tom ».
 */
export function describeDay(
  day: DayKey,
  groups: readonly DayGroup[],
  names: ReadonlyMap<string, string>,
): string {
  const parts: string[] = [];
  for (const group of groups) {
    const name = names.get(group.calendarId) ?? FORMER_CONTACT;
    const counts: string[] = [];
    // Ouvertes et déjà vues, puis à voir (ADR 0038, D2) : la pastille de la
    // case est dite en toutes lettres.
    const seenCount = group.openCount - group.unseenCount;
    if (seenCount > 0) {
      counts.push(counted(seenCount, 'photo ouverte', 'photos ouvertes'));
    }
    if (group.unseenCount > 0) {
      counts.push(counted(group.unseenCount, 'photo à voir', 'photos à voir'));
    }
    if (group.lockedCount > 0) {
      counts.push(counted(group.lockedCount, 'photo à venir', 'photos à venir'));
    }
    // « a, b et c » : virgules, puis « et » avant le dernier compte seulement.
    const listed =
      counts.length > 1
        ? `${counts.slice(0, -1).join(', ')} et ${counts[counts.length - 1] ?? ''}`
        : (counts[0] ?? '');
    parts.push(`${listed} de ${name}`);
  }
  return `${formatDay(day)} : ${parts.join(', ')}`;
}

/**
 * Ajoute aux cases l'état « vu » de la visite (ADR 0038, D1) : une case est
 * vue si la base le dit OU si la page vient de l'afficher (pas encore relue).
 * Une case fermée n'est jamais vue.
 *
 * @param slots - Cases rendues par la page.
 * @param seenHere - Dit si la page a affiché un item pendant cette visite.
 * @returns Les cases, avec `isSeen` à jour (même tableau si rien ne change).
 * @example
 * ```ts
 * const slots = withLocalSeen(calendar.slots, (id) => seen.has(id));
 * ```
 */
export function withLocalSeen(
  slots: readonly CalendarSlot[],
  seenHere: (itemId: string) => boolean,
): readonly CalendarSlot[] {
  const result = slots.map((slot) =>
    !slot.isOpen || slot.isSeen || !seenHere(slot.itemId) ? slot : { ...slot, isSeen: true },
  );
  // Même tableau si rien n'a changé : les mémos des composants restent valides.
  return result.every((slot, index) => slot === slots[index]) ? slots : result;
}

/**
 * Dit si des cases comptent au moins une case à voir (ouverte, pas vue).
 *
 * @param slots - Cases, avec leur état « vu ».
 * @returns `true` s'il y a au moins une case à voir.
 */
export function hasUnseenSlot(slots: readonly CalendarSlot[]): boolean {
  return slots.some((slot) => slot.isOpen && !slot.isSeen);
}
