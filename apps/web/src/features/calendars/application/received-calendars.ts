/**
 * Cas d'usage de la vue destinataire (étape 7a, ADR 0019, D1 et D2).
 *
 * - `listReceivedCalendars` : calendriers dont le compte est destinataire,
 *   avec le contact propriétaire de chacun (pseudo, jeu de clés actif,
 *   vérification enregistrée) et la présence d'une case à voir (ADR 0038) ;
 * - `readReceivedCalendar` : un calendrier reçu, ses cases et les items des
 *   cases déjà ouvertes, avec le contact propriétaire ;
 * - `readReceivedOverview` : la vue unifiée « Reçus » (ADR 0026, D3) : au plus
 *   `MAX_OVERVIEW_CALENDARS` calendriers reçus, chacun avec ses cases et les
 *   items de ses cases ouvertes, lus en parallèle par le même port.
 *
 * Le navigateur recalcule lui-même l'état de vérification du propriétaire
 * (épinglage compris) avant d'ouvrir le titre ou une photo : le serveur ne
 * dit jamais « vérifié ». Aucune écriture ici, donc aucun compteur : ce sont
 * des lectures sous RLS, comme les pages de l'expéditeur.
 */
import { calendarIdSchema } from '@lueur/core';

import type { AuthDependencies } from '../../auth/application/ports';
import type { ContactDirectory, ContactSummary } from '../../contacts/application/ports';
import { requireCalendarSession, type CalendarRefusal } from './calendar-management';
import type { ReceivedCalendar, ReceivedCalendarDetail, ReceivedDirectory } from './received-ports';

/** Dépendances de la vue destinataire. */
export interface ReceivedDependencies {
  /** Session, MFA. */
  readonly auth: AuthDependencies;
  /** Lecture des calendriers reçus, sous le JWT de l'utilisateur (RLS). */
  readonly received: ReceivedDirectory;
  /** Contacts du compte : le propriétaire d'un calendrier reçu en est un. */
  readonly contacts: ContactDirectory;
}

/** Calendrier reçu et son propriétaire (`null` s'il n'est plus un contact). */
export interface ReceivedCalendarEntry {
  /** Copie scellée du titre du destinataire. */
  readonly calendar: ReceivedCalendar;
  /** Contact propriétaire (pseudo, jeu de clés actif, vérification enregistrée). */
  readonly owner: ContactSummary | null;
  /** Au moins une case ouverte pour ce compte et pas encore vue (ADR 0038, D2). */
  readonly hasUnseen: boolean;
}

/** Résultat de la liste des calendriers reçus. */
export type ReceivedListOutcome =
  | { readonly outcome: 'listed'; readonly calendars: readonly ReceivedCalendarEntry[] }
  | CalendarRefusal;

/**
 * Associe chaque propriétaire à son contact.
 *
 * Pourquoi `null` possible : la clé étrangère de 5b impose que le
 * destinataire soit un contact du propriétaire, mais une lecture faite entre
 * deux écritures peut ne pas le voir ; le navigateur refuse alors d'ouvrir.
 *
 * @param contacts - Contacts du compte.
 * @param ownerId - Propriétaire.
 * @returns Le contact, ou `null`.
 */
function findOwner(contacts: readonly ContactSummary[], ownerId: string): ContactSummary | null {
  return contacts.find((contact) => contact.userId === ownerId) ?? null;
}

/**
 * Liste les calendriers reçus, du plus récent au plus ancien.
 *
 * Pourquoi une panne de `listUnseenCalendars` rend toute la liste
 * indisponible : une liste sans pastilles laisserait croire qu'il n'y a rien
 * à voir (refus fermé, comme pour la vue unifiée).
 *
 * @param dependencies - Ports d'infrastructure.
 * @returns Les calendriers (copies scellées), leurs propriétaires et la
 *   présence d'une case à voir (`hasUnseen`), ou un refus (`CalendarRefusal` :
 *   session absente, étape MFA, ou `unavailable` si la base ne répond pas).
 * @example
 * ```ts
 * const result = await listReceivedCalendars(await createReceivedDependencies());
 * ```
 */
export async function listReceivedCalendars(
  dependencies: ReceivedDependencies,
): Promise<ReceivedListOutcome> {
  const authorization = await requireCalendarSession(dependencies);
  if (!('session' in authorization)) {
    return authorization;
  }
  const { session } = authorization;
  const [calendars, overview, unseen] = await Promise.all([
    dependencies.received.listReceived(session),
    dependencies.contacts.readOverview(session),
    dependencies.received.listUnseenCalendars(session),
  ]);
  if (calendars === null || overview === null || unseen === null) {
    return { outcome: 'unavailable' };
  }
  const unseenIds = new Set(unseen);
  return {
    outcome: 'listed',
    // Les dates ISO 8601 en UTC se comparent comme du texte.
    calendars: [...calendars]
      .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt))
      .map((calendar) => ({
        calendar,
        owner: findOwner(overview.contacts, calendar.ownerId),
        hasUnseen: unseenIds.has(calendar.id),
      })),
  };
}

/** Résultat de la lecture d'un calendrier reçu. */
export type ReceivedReadOutcome =
  | {
      readonly outcome: 'found';
      readonly detail: ReceivedCalendarDetail;
      readonly owner: ContactSummary | null;
    }
  | { readonly outcome: 'not_found' }
  | CalendarRefusal;

/**
 * Lit un calendrier reçu.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param calendarId - Identifiant tiré de l'URL (revalidé par Zod).
 * @returns Le contenu, `not_found` (identifiant mal formé, pas destinataire,
 *   calendrier absent ou supprimé : aucune distinction), ou un refus.
 * @example
 * ```ts
 * const result = await readReceivedCalendar(dependencies, params.calendarId);
 * ```
 */
export async function readReceivedCalendar(
  dependencies: ReceivedDependencies,
  calendarId: unknown,
): Promise<ReceivedReadOutcome> {
  const authorization = await requireCalendarSession(dependencies);
  if (!('session' in authorization)) {
    return authorization;
  }
  const parsed = calendarIdSchema.safeParse(calendarId);
  if (!parsed.success) {
    return { outcome: 'not_found' };
  }
  const { session } = authorization;
  const [detail, overview] = await Promise.all([
    dependencies.received.readReceived(session, parsed.data),
    dependencies.contacts.readOverview(session),
  ]);
  if (detail === null || overview === null) {
    return { outcome: 'unavailable' };
  }
  if (detail === 'not_found') {
    return { outcome: 'not_found' };
  }
  return {
    outcome: 'found',
    detail,
    owner: findOwner(overview.contacts, detail.calendar.ownerId),
  };
}

/**
 * Nombre maximal de calendriers lus par la vue unifiée (ADR 0026, D3).
 *
 * Pourquoi 50 : une lecture par calendrier, en parallèle ; au-delà, la page
 * deviendrait lente et chère pour la base. Largement assez pour l'alpha
 * (quelques calendriers) ; une fonction d'agrégation en base est l'évolution
 * prévue si ce nombre grandit (ADR 0026, alternatives écartées).
 */
export const MAX_OVERVIEW_CALENDARS = 50;

/** Calendrier de la vue unifiée : son contenu et son propriétaire. */
export interface ReceivedOverviewEntry {
  /** Copie du titre, cases et items des cases ouvertes (lus sous RLS). */
  readonly detail: ReceivedCalendarDetail;
  /** Contact propriétaire, ou `null` s'il n'en est plus un. */
  readonly owner: ContactSummary | null;
}

/** Résultat de la lecture de la vue unifiée. */
export type ReceivedOverviewOutcome =
  | { readonly outcome: 'listed'; readonly calendars: readonly ReceivedOverviewEntry[] }
  | CalendarRefusal;

/**
 * Ordre stable des calendriers reçus : du plus récent au plus ancien, puis
 * par identifiant pour départager deux ajouts à la même date.
 *
 * Pourquoi un départage : deux rendus de la page doivent donner le même
 * ordre (puces de filtre, intercalaires de la visionneuse).
 *
 * @param a - Premier calendrier.
 * @param b - Second calendrier.
 * @returns Négatif si `a` passe avant `b`.
 */
function compareReceived(a: ReceivedCalendar, b: ReceivedCalendar): number {
  // Les dates ISO 8601 en UTC se comparent comme du texte.
  return b.receivedAt.localeCompare(a.receivedAt) || a.id.localeCompare(b.id);
}

/**
 * Lit la vue unifiée des calendriers reçus (ADR 0026, D1 et D3) : les
 * calendriers (au plus `MAX_OVERVIEW_CALENDARS`, ordre stable), et pour
 * chacun ses cases et les items de ses cases déjà ouvertes, avec son
 * propriétaire.
 *
 * Mêmes gardes et mêmes lectures sous RLS que `readReceivedCalendar` : rien
 * de plus n'est transmis au navigateur. Les lectures des calendriers sont
 * faites en parallèle.
 *
 * Pourquoi la panne d'un seul calendrier rend tout indisponible : afficher
 * une grille partielle laisserait croire qu'un calendrier n'a pas de photo ce
 * jour-là (refus fermé). Un calendrier retiré entre la liste et sa lecture
 * (`not_found`) est simplement ignoré : il n'est plus reçu.
 *
 * @param dependencies - Ports d'infrastructure.
 * @returns Les calendriers et leurs propriétaires, ou un refus
 *   (`CalendarRefusal` : session absente, étape MFA, ou `unavailable` si une
 *   lecture échoue).
 * @example
 * ```ts
 * const result = await readReceivedOverview(await createReceivedDependencies());
 * ```
 */
export async function readReceivedOverview(
  dependencies: ReceivedDependencies,
): Promise<ReceivedOverviewOutcome> {
  const authorization = await requireCalendarSession(dependencies);
  if (!('session' in authorization)) {
    return authorization;
  }
  const { session } = authorization;
  const [calendars, overview] = await Promise.all([
    dependencies.received.listReceived(session),
    dependencies.contacts.readOverview(session),
  ]);
  if (calendars === null || overview === null) {
    return { outcome: 'unavailable' };
  }
  const selected = [...calendars].sort(compareReceived).slice(0, MAX_OVERVIEW_CALENDARS);
  const details = await Promise.all(
    selected.map((calendar) => dependencies.received.readReceived(session, calendar.id)),
  );
  const entries: ReceivedOverviewEntry[] = [];
  for (const [index, detail] of details.entries()) {
    if (detail === null) {
      return { outcome: 'unavailable' };
    }
    if (detail === 'not_found') {
      continue;
    }
    // Défense en profondeur : un contenu qui ne correspond pas au calendrier
    // demandé trahit une erreur de lecture ; refus fermé plutôt qu'une case
    // rangée sous le mauvais calendrier.
    if (detail.calendar.id !== selected[index]?.id) {
      return { outcome: 'unavailable' };
    }
    entries.push({ detail, owner: findOwner(overview.contacts, detail.calendar.ownerId) });
  }
  return { outcome: 'listed', calendars: entries };
}
