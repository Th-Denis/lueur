/**
 * Cas d'usage de la vue destinataire (étape 7a, ADR 0019, D1 et D2).
 *
 * - `listReceivedCalendars` : calendriers dont le compte est destinataire,
 *   avec le contact propriétaire de chacun (pseudo, jeu de clés actif,
 *   vérification enregistrée) ;
 * - `readReceivedCalendar` : un calendrier reçu, ses cases et les items des
 *   cases déjà ouvertes, avec le contact propriétaire.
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
 * @param dependencies - Ports d'infrastructure.
 * @returns Les calendriers (copies scellées) et leurs propriétaires, ou un
 *   refus (`CalendarRefusal` : session absente, étape MFA, ou `unavailable`
 *   si la base ne répond pas).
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
  const [calendars, overview] = await Promise.all([
    dependencies.received.listReceived(session),
    dependencies.contacts.readOverview(session),
  ]);
  if (calendars === null || overview === null) {
    return { outcome: 'unavailable' };
  }
  return {
    outcome: 'listed',
    // Les dates ISO 8601 en UTC se comparent comme du texte.
    calendars: [...calendars]
      .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt))
      .map((calendar) => ({ calendar, owner: findOwner(overview.contacts, calendar.ownerId) })),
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
