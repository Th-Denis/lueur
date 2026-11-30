/**
 * Doublures des ports de la gestion des calendriers (étape 5c-1, ADR 0016),
 * pour les tests unitaires des cas d'usage (jamais importées par le code
 * livré) : aucun réseau, aucune base, aucun appel à Supabase.
 *
 * Chaque appel est consigné dans le journal commun aux doublures de
 * l'authentification (`calls`), pour vérifier l'ORDRE des contrôles (compteur
 * par IP avant l'écriture) et l'absence d'appel après un refus.
 */
import { vi } from 'vitest';

import {
  createAuthDoubles,
  type AuthDoubles,
  type Mocked,
} from '../../auth/application/test-doubles';
import type { VerifiedSession } from '../../auth/application/ports';
import type { ContactDirectory, ContactOverview } from '../../contacts/application/ports';
import type {
  CalendarDependencies,
  CalendarDirectory,
  CalendarWriter,
  CalendarWriteResult,
  OwnedCalendar,
  OwnedCalendarDetail,
} from './ports';

/** Calendrier de test (UUID v7). */
export const CALENDAR_ID = '0190f0f0-0000-7000-8000-0000000000d1';
/** Contact de test, destinataire possible. */
export const RECIPIENT_ID = '0190f0f0-0000-7000-8000-0000000000c3';

/** Copie scellée (base64url) factice : les cas d'usage ne la lisent pas. */
const SEALED = 'c2NlbGxl';
/** Signature factice (base64url). */
const SIGNED = 'c2lnbmU';

/**
 * Calendrier de test.
 *
 * @param id - Identifiant.
 * @param createdAt - Date de création (ISO 8601).
 * @returns Le calendrier.
 */
export function ownedCalendar(id: string, createdAt: string): OwnedCalendar {
  return { id, titleRevision: 1, sealedTitle: SEALED, titleSignature: SIGNED, createdAt };
}

/** Liste renvoyée par défaut (volontairement non triée). */
export const CALENDARS: readonly OwnedCalendar[] = [
  ownedCalendar('0190f0f0-0000-7000-8000-0000000000d2', '2026-11-20T10:00:00.000Z'),
  ownedCalendar(CALENDAR_ID, '2026-11-30T08:00:00.000Z'),
  ownedCalendar('0190f0f0-0000-7000-8000-0000000000d3', '2026-11-25T23:59:59.000Z'),
];

/** Détail renvoyé par défaut. */
export const DETAIL: OwnedCalendarDetail = {
  calendar: ownedCalendar(CALENDAR_ID, '2026-11-30T08:00:00.000Z'),
  recipientIds: [RECIPIENT_ID],
};

/** Vue des contacts renvoyée par défaut (volontairement non triée). */
export const OVERVIEW: ContactOverview = {
  contacts: [
    { userId: RECIPIENT_ID, pseudo: 'zoe', keys: null, verification: null },
    {
      userId: '0190f0f0-0000-7000-8000-0000000000c4',
      pseudo: 'bea',
      keys: null,
      verification: null,
    },
  ],
  invitations: [],
};

/** Réglages des doublures propres aux calendriers. */
export interface CalendarSettings {
  /** Liste des calendriers (`null` : panne). */
  list: readonly OwnedCalendar[] | null;
  /** Détail d'un calendrier (`null` : panne). */
  detail: OwnedCalendarDetail | 'not_found' | null;
  /** Vue des contacts (`null` : panne). */
  overview: ContactOverview | null;
  /** Résultat de toute écriture. */
  writeResult: CalendarWriteResult;
}

/** Doublures assemblées des cas d'usage des calendriers. */
export interface CalendarDoubles {
  readonly auth: AuthDoubles;
  readonly dependencies: CalendarDependencies;
  readonly settings: CalendarSettings;
  /** Journal commun (partagé avec les doublures de l'authentification). */
  readonly calls: string[];
  readonly directory: Mocked<CalendarDirectory>;
  readonly writer: Mocked<CalendarWriter>;
  readonly contacts: Mocked<ContactDirectory>;
}

/**
 * Crée les doublures, réglées sur le cas nominal (compte sans MFA, session
 * `aal1`, base qui accepte).
 *
 * @returns Doublures, réglages et journal.
 */
export function createCalendarDoubles(): CalendarDoubles {
  const auth = createAuthDoubles();
  const { calls } = auth;
  const settings: CalendarSettings = {
    list: CALENDARS,
    detail: DETAIL,
    overview: OVERVIEW,
    writeResult: 'done',
  };

  const directory: Mocked<CalendarDirectory> = {
    listOwned: vi.fn(() => {
      calls.push('directory.listOwned');
      return Promise.resolve(settings.list);
    }),
    readOwned: vi.fn((_session: VerifiedSession, calendarId: string) => {
      calls.push(`directory.readOwned ${calendarId}`);
      return Promise.resolve(settings.detail);
    }),
  };

  const contacts: Mocked<ContactDirectory> = {
    readOverview: vi.fn(() => {
      calls.push('contacts.readOverview');
      return Promise.resolve(settings.overview);
    }),
  };

  const writer: Mocked<CalendarWriter> = {
    createCalendar: vi.fn((_session: VerifiedSession, calendarId: string) => {
      calls.push(`writer.createCalendar ${calendarId}`);
      return Promise.resolve(settings.writeResult);
    }),
    renameCalendar: vi.fn((_session: VerifiedSession, calendarId: string) => {
      calls.push(`writer.renameCalendar ${calendarId}`);
      return Promise.resolve(settings.writeResult);
    }),
    deleteCalendar: vi.fn((_session: VerifiedSession, calendarId: string) => {
      calls.push(`writer.deleteCalendar ${calendarId}`);
      return Promise.resolve(settings.writeResult);
    }),
    addRecipient: vi.fn((_session: VerifiedSession, calendarId: string, recipientId: string) => {
      calls.push(`writer.addRecipient ${calendarId} ${recipientId}`);
      return Promise.resolve(settings.writeResult);
    }),
    removeRecipient: vi.fn((_session: VerifiedSession, calendarId: string, recipientId: string) => {
      calls.push(`writer.removeRecipient ${calendarId} ${recipientId}`);
      return Promise.resolve(settings.writeResult);
    }),
  };

  return {
    auth,
    dependencies: { auth: auth.dependencies, directory, writer, contacts },
    settings,
    calls,
    directory,
    writer,
    contacts,
  };
}
