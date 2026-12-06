/**
 * Tests des cas d'usage de la vue destinataire (étape 7a, ADR 0019, D1 et
 * D2), avec des doublures (aucun réseau, aucune base).
 *
 * Règles protégées :
 * - contrôles communs, refus fermé : sans session → `not_signed_in` ; compte
 *   MFA en `aal1` → `mfa_required` ; état MFA illisible → `unavailable` ;
 *   aucune lecture des calendriers reçus ni des contacts ensuite ;
 * - Zod sur l'identifiant (règle 13, A01 IDOR) : un identifiant qui n'est pas
 *   un UUID v7 en minuscules donne `not_found` SANS aucune lecture : même
 *   issue qu'un calendrier absent, supprimé ou dont le compte n'est pas
 *   destinataire ;
 * - lectures faites avec la session vérifiée, jamais une autre ;
 * - panne de l'une ou l'autre lecture → `unavailable` (préférée à
 *   `not_found`, refus fermé) ;
 * - calendriers reçus du plus récent au plus ancien ; propriétaire associé
 *   par son identifiant parmi les contacts, `null` s'il n'en est plus un (le
 *   navigateur refuse alors d'ouvrir) : jamais le contact d'un autre ;
 * - pastille « à voir » (ADR 0038, D2) : `hasUnseen` vrai pour les seuls
 *   calendriers reçus désignés par `listUnseenCalendars` (lu avec la session
 *   vérifiée) ; panne de cette lecture → `unavailable` ;
 * - vue unifiée (ADR 0026, D3) : mêmes gardes ; une lecture par calendrier
 *   reçu (au plus 50, ordre stable), avec la session vérifiée ; panne d'un
 *   seul calendrier → `unavailable` (refus fermé) ; calendrier retiré entre
 *   la liste et sa lecture (`not_found`) → ignoré ; contenu qui ne correspond
 *   pas au calendrier demandé → `unavailable`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createAuthDoubles,
  KNOWN_FACTOR_ID,
  TEST_SESSION,
  type AuthDoubles,
  type Mocked,
} from '../../auth/application/test-doubles';
import type { VerifiedSession } from '../../auth/application/ports';
import type {
  ContactDirectory,
  ContactOverview,
  ContactSummary,
} from '../../contacts/application/ports';
import {
  listReceivedCalendars,
  MAX_OVERVIEW_CALENDARS,
  readReceivedCalendar,
  readReceivedOverview,
  type ReceivedDependencies,
} from './received-calendars';
import type { ReceivedCalendar, ReceivedCalendarDetail, ReceivedDirectory } from './received-ports';

/** Calendriers et comptes de test (UUID v7). */
const CALENDAR_ID = '0190f0f0-0000-7000-8000-0000000000d1';
const ALICE_ID = '0190f0f0-0000-7000-8000-0000000000c1';
const DAN_ID = '0190f0f0-0000-7000-8000-0000000000c4';
const GONE_ID = '0190f0f0-0000-7000-8000-0000000000c9';

/**
 * Calendrier reçu de test.
 *
 * @param id - Identifiant.
 * @param ownerId - Propriétaire.
 * @param receivedAt - Date d'ajout (ISO 8601).
 * @returns Le calendrier.
 */
function received(id: string, ownerId: string, receivedAt: string): ReceivedCalendar {
  return {
    id,
    ownerId,
    titleRevision: 1,
    sealedTitle: 'c2NlbGxl',
    titleSignature: 'c2lnbmU',
    receivedAt,
  };
}

/** Liste renvoyée par défaut (volontairement non triée). */
const RECEIVED: readonly ReceivedCalendar[] = [
  received('0190f0f0-0000-7000-8000-0000000000d2', ALICE_ID, '2026-11-20T10:00:00.000Z'),
  received(CALENDAR_ID, DAN_ID, '2026-11-30T08:00:00.000Z'),
  received('0190f0f0-0000-7000-8000-0000000000d3', GONE_ID, '2026-11-25T23:59:59.000Z'),
];

/** Contacts du compte : Alice et Dan, pas le propriétaire « parti ». */
const ALICE: ContactSummary = { userId: ALICE_ID, pseudo: 'alice', keys: null, verification: null };
const DAN: ContactSummary = { userId: DAN_ID, pseudo: 'dan', keys: null, verification: null };
const OVERVIEW: ContactOverview = { contacts: [ALICE, DAN], invitations: [] };

/** Détail renvoyé par défaut. */
const DETAIL: ReceivedCalendarDetail = {
  calendar: received(CALENDAR_ID, DAN_ID, '2026-11-30T08:00:00.000Z'),
  slots: [
    {
      itemId: '0190f0f0-0000-7000-8000-0000000000e1',
      revealLocal: '2020-01-01T00:00:00',
      isOpen: true,
      isSeen: false,
    },
    {
      itemId: '0190f0f0-0000-7000-8000-0000000000e2',
      revealLocal: '2099-12-24T08:00:00',
      isOpen: false,
      isSeen: false,
    },
  ],
  openedItems: [],
};

/**
 * Contenu d'un calendrier reçu sans case.
 *
 * @param calendar - Calendrier.
 * @returns Le contenu.
 */
function emptyDetail(calendar: ReceivedCalendar): ReceivedCalendarDetail {
  return { calendar, slots: [], openedItems: [] };
}

/** Réglages des doublures. */
interface Settings {
  list: readonly ReceivedCalendar[] | null;
  /** Contenu de `CALENDAR_ID` et de tout calendrier absent de `detailsById`. */
  detail: ReceivedCalendarDetail | 'not_found' | null;
  /** Contenu des autres calendriers, par identifiant. */
  detailsById: Map<string, ReceivedCalendarDetail | 'not_found' | null>;
  overview: ContactOverview | null;
  /** Calendriers qui ont une case à voir (ADR 0038). */
  unseen: readonly string[] | null;
}

let auth: AuthDoubles;
let settings: Settings;
let calls: string[];
let directory: Mocked<ReceivedDirectory>;
let contacts: Mocked<ContactDirectory>;
let dependencies: ReceivedDependencies;

beforeEach(() => {
  auth = createAuthDoubles();
  calls = auth.calls;
  settings = {
    list: RECEIVED,
    detail: DETAIL,
    detailsById: new Map([
      [RECEIVED[0]?.id ?? '', emptyDetail(RECEIVED[0] ?? DETAIL.calendar)],
      [RECEIVED[2]?.id ?? '', emptyDetail(RECEIVED[2] ?? DETAIL.calendar)],
    ]),
    overview: OVERVIEW,
    unseen: [],
  };
  directory = {
    listReceived: vi.fn(() => {
      calls.push('received.listReceived');
      return Promise.resolve(settings.list);
    }),
    readReceived: vi.fn((_session: VerifiedSession, calendarId: string) => {
      calls.push(`received.readReceived ${calendarId}`);
      return Promise.resolve(
        settings.detailsById.has(calendarId)
          ? (settings.detailsById.get(calendarId) ?? null)
          : settings.detail,
      );
    }),
    listUnseenCalendars: vi.fn(() => {
      calls.push('received.listUnseenCalendars');
      return Promise.resolve(settings.unseen);
    }),
    // Lecture de l'état léger (ADR 0038, D3) : jamais appelée par ces cas d'usage.
    readStatus: vi.fn(() => Promise.resolve(null)),
  };
  contacts = {
    readOverview: vi.fn(() => {
      calls.push('contacts.readOverview');
      return Promise.resolve(settings.overview);
    }),
  };
  dependencies = { auth: auth.dependencies, received: directory, contacts };
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Appels des ports propres à la vue destinataire. */
const RECEIVED_PORT_CALLS = /^(received\.|contacts\.)/;

/** Les deux cas d'usage, appelés avec une entrée valide. */
const OPERATIONS = [
  ['listReceivedCalendars', () => listReceivedCalendars(dependencies)],
  ['readReceivedCalendar', () => readReceivedCalendar(dependencies, CALENDAR_ID)],
  ['readReceivedOverview', () => readReceivedOverview(dependencies)],
] as const;

describe('contrôles communs (session, étape MFA)', () => {
  it.each(OPERATIONS)('%s refuse sans session, sans aucune lecture', async (_name, run) => {
    // Arrange
    auth.settings.currentSession = null;

    // Act
    const result = await run();

    // Assert
    expect(result).toEqual({ outcome: 'not_signed_in' });
    expect(calls).toEqual(['auth.getVerifiedSession']);
  });

  it.each(OPERATIONS)(
    '%s refuse un compte MFA en aal1 (mfa_required), sans aucune lecture',
    async (_name, run) => {
      // Arrange : facteur connu, session restée en aal1.
      auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];

      // Act
      const result = await run();

      // Assert
      expect(result).toEqual({ outcome: 'mfa_required' });
      expect(calls.filter((call) => RECEIVED_PORT_CALLS.test(call))).toEqual([]);
    },
  );

  it.each(OPERATIONS)('%s refuse (unavailable) si l’état MFA est illisible', async (_name, run) => {
    // Arrange
    auth.settings.totpFactors = null;

    // Act
    const result = await run();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(calls.filter((call) => RECEIVED_PORT_CALLS.test(call))).toEqual([]);
  });

  it.each(OPERATIONS)('%s est permise à un compte MFA en aal2', async (_name, run) => {
    // Arrange
    const aal2 = { ...TEST_SESSION, assuranceLevel: 'aal2' as const };
    auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];
    auth.settings.currentSession = aal2;

    // Act
    const result = await run();

    // Assert
    expect(['listed', 'found']).toContain(result.outcome);
    expect(contacts.readOverview).toHaveBeenCalledExactlyOnceWith(aal2);
  });
});

describe('listReceivedCalendars', () => {
  it('lit avec la session vérifiée, trie du plus récent au plus ancien et associe les propriétaires', async () => {
    // Act
    const result = await listReceivedCalendars(dependencies);

    // Assert
    expect(result).toEqual({
      outcome: 'listed',
      calendars: [
        { calendar: RECEIVED[1], owner: DAN, hasUnseen: false },
        { calendar: RECEIVED[2], owner: null, hasUnseen: false },
        { calendar: RECEIVED[0], owner: ALICE, hasUnseen: false },
      ],
    });
    expect(directory.listReceived).toHaveBeenCalledExactlyOnceWith(TEST_SESSION);
    expect(contacts.readOverview).toHaveBeenCalledExactlyOnceWith(TEST_SESSION);
  });

  it('renvoie une liste vide telle quelle', async () => {
    // Arrange
    settings.list = [];

    // Act + Assert
    await expect(listReceivedCalendars(dependencies)).resolves.toEqual({
      outcome: 'listed',
      calendars: [],
    });
  });

  it('associe null à un propriétaire qui n’est plus un contact, même si un autre contact existe', async () => {
    // Arrange : un seul calendrier, d'un compte absent des contacts.
    settings.list = [RECEIVED[2] ?? received(CALENDAR_ID, GONE_ID, '2026-11-01T00:00:00.000Z')];

    // Act
    const result = await listReceivedCalendars(dependencies);

    // Assert
    expect(result.outcome === 'listed' ? result.calendars[0]?.owner : 'absent').toBeNull();
  });

  it('pose hasUnseen sur les seuls calendriers que la base désigne comme ayant une case à voir', async () => {
    // Arrange : la base désigne Dan (CALENDAR_ID) et un calendrier inconnu.
    settings.unseen = [CALENDAR_ID, '0190f0f0-0000-7000-8000-0000000000ff'];

    // Act
    const result = await listReceivedCalendars(dependencies);

    // Assert : seul le calendrier désigné ET reçu porte la pastille ; un
    // identifiant inconnu n'ajoute aucune entrée.
    expect(result).toEqual({
      outcome: 'listed',
      calendars: [
        { calendar: RECEIVED[1], owner: DAN, hasUnseen: true },
        { calendar: RECEIVED[2], owner: null, hasUnseen: false },
        { calendar: RECEIVED[0], owner: ALICE, hasUnseen: false },
      ],
    });
    expect(directory.listUnseenCalendars).toHaveBeenCalledExactlyOnceWith(TEST_SESSION);
  });

  it.each([
    ['les calendriers reçus', 'list'],
    ['les contacts', 'overview'],
    ['les calendriers à voir', 'unseen'],
  ] as const)('renvoie unavailable si %s ne peuvent pas être lus', async (_label, key) => {
    // Arrange
    settings[key] = null;

    // Act + Assert
    await expect(listReceivedCalendars(dependencies)).resolves.toEqual({
      outcome: 'unavailable',
    });
  });
});

describe('readReceivedCalendar', () => {
  it('lit le calendrier avec la session vérifiée et y associe le contact propriétaire', async () => {
    // Act
    const result = await readReceivedCalendar(dependencies, CALENDAR_ID);

    // Assert
    expect(result).toEqual({ outcome: 'found', detail: DETAIL, owner: DAN });
    expect(directory.readReceived).toHaveBeenCalledExactlyOnceWith(TEST_SESSION, CALENDAR_ID);
    expect(contacts.readOverview).toHaveBeenCalledExactlyOnceWith(TEST_SESSION);
  });

  it('associe null si le propriétaire n’est plus un contact', async () => {
    // Arrange
    settings.detail = {
      ...DETAIL,
      calendar: received(CALENDAR_ID, GONE_ID, '2026-11-30T08:00:00.000Z'),
    };

    // Act + Assert
    await expect(readReceivedCalendar(dependencies, CALENDAR_ID)).resolves.toEqual({
      outcome: 'found',
      detail: settings.detail,
      owner: null,
    });
  });

  it.each([
    ['mal formé', 'pas-un-identifiant'],
    ['UUID v4', '5f0c7d1e-2a3b-4c5d-8e9f-0a1b2c3d4e5f'],
    ['majuscules', CALENDAR_ID.toUpperCase()],
    ['injection de filtre', `${CALENDAR_ID},recipient_id.neq.x`],
    ['traversée de chemin', `../${CALENDAR_ID}`],
    ['vide', ''],
    ['non textuel', 42],
    ['tableau', [CALENDAR_ID]],
    ['absent', undefined],
  ])(
    'renvoie not_found pour un identifiant %s, sans aucune lecture',
    async (_label, calendarId) => {
      // Act
      const result = await readReceivedCalendar(dependencies, calendarId);

      // Assert
      expect(result).toEqual({ outcome: 'not_found' });
      expect(calls.filter((call) => RECEIVED_PORT_CALLS.test(call))).toEqual([]);
    },
  );

  it('renvoie la même issue not_found pour un calendrier absent, supprimé ou d’un autre', async () => {
    // Arrange
    settings.detail = 'not_found';

    // Act + Assert
    await expect(readReceivedCalendar(dependencies, CALENDAR_ID)).resolves.toEqual({
      outcome: 'not_found',
    });
  });

  it('renvoie unavailable si le calendrier ne peut pas être lu', async () => {
    // Arrange
    settings.detail = null;

    // Act + Assert
    await expect(readReceivedCalendar(dependencies, CALENDAR_ID)).resolves.toEqual({
      outcome: 'unavailable',
    });
  });

  it('renvoie unavailable si les contacts ne peuvent pas être lus', async () => {
    // Arrange
    settings.overview = null;

    // Act + Assert
    await expect(readReceivedCalendar(dependencies, CALENDAR_ID)).resolves.toEqual({
      outcome: 'unavailable',
    });
  });

  it('préfère unavailable à not_found quand les contacts sont en panne (refus fermé)', async () => {
    // Arrange
    settings.detail = 'not_found';
    settings.overview = null;

    // Act + Assert
    await expect(readReceivedCalendar(dependencies, CALENDAR_ID)).resolves.toEqual({
      outcome: 'unavailable',
    });
  });
});

describe('readReceivedOverview', () => {
  it('lit chaque calendrier reçu avec la session vérifiée, dans un ordre stable, avec son propriétaire', async () => {
    // Act
    const result = await readReceivedOverview(dependencies);

    // Assert : du plus récent au plus ancien, comme la liste.
    expect(result).toEqual({
      outcome: 'listed',
      calendars: [
        { detail: DETAIL, owner: DAN },
        { detail: emptyDetail(RECEIVED[2] ?? DETAIL.calendar), owner: null },
        { detail: emptyDetail(RECEIVED[0] ?? DETAIL.calendar), owner: ALICE },
      ],
    });
    expect(directory.listReceived).toHaveBeenCalledExactlyOnceWith(TEST_SESSION);
    expect(contacts.readOverview).toHaveBeenCalledExactlyOnceWith(TEST_SESSION);
    expect(directory.readReceived).toHaveBeenCalledTimes(3);
    for (const call of directory.readReceived.mock.calls) {
      expect(call[0]).toBe(TEST_SESSION);
    }
  });

  it('départage deux calendriers reçus au même instant par leur identifiant', async () => {
    // Arrange
    const same = '2026-11-30T08:00:00.000Z';
    const later = received('0190f0f0-0000-7000-8000-0000000000f2', ALICE_ID, same);
    const earlier = received('0190f0f0-0000-7000-8000-0000000000f1', ALICE_ID, same);
    settings.list = [later, earlier];
    settings.detailsById = new Map([
      [later.id, emptyDetail(later)],
      [earlier.id, emptyDetail(earlier)],
    ]);

    // Act
    const result = await readReceivedOverview(dependencies);

    // Assert
    expect(
      result.outcome === 'listed' ? result.calendars.map((entry) => entry.detail.calendar.id) : [],
    ).toEqual([earlier.id, later.id]);
  });

  it(`ne lit pas plus de ${String(MAX_OVERVIEW_CALENDARS)} calendriers, les plus récents`, async () => {
    // Arrange : 60 calendriers, reçus un jour après l'autre.
    const many = Array.from({ length: 60 }, (_unused, index) => {
      const suffix = (0x100 + index).toString(16).padStart(12, '0');
      const day = new Date(Date.UTC(2026, 0, 1 + index)).toISOString();
      return received(`0190f0f0-0000-7000-8000-${suffix}`, ALICE_ID, day);
    });
    settings.list = many;
    settings.detailsById = new Map(many.map((calendar) => [calendar.id, emptyDetail(calendar)]));

    // Act
    const result = await readReceivedOverview(dependencies);

    // Assert
    expect(directory.readReceived).toHaveBeenCalledTimes(MAX_OVERVIEW_CALENDARS);
    const ids =
      result.outcome === 'listed' ? result.calendars.map((entry) => entry.detail.calendar.id) : [];
    expect(ids).toHaveLength(MAX_OVERVIEW_CALENDARS);
    expect(ids[0]).toBe(many[59]?.id);
    expect(ids).not.toContain(many[0]?.id);
  });

  it('ignore un calendrier retiré entre la liste et sa lecture (not_found)', async () => {
    // Arrange
    settings.detailsById.set(RECEIVED[0]?.id ?? '', 'not_found');

    // Act
    const result = await readReceivedOverview(dependencies);

    // Assert
    expect(
      result.outcome === 'listed' ? result.calendars.map((entry) => entry.detail.calendar.id) : [],
    ).toEqual([CALENDAR_ID, RECEIVED[2]?.id]);
  });

  it('renvoie unavailable si UN seul calendrier ne peut pas être lu (refus fermé)', async () => {
    // Arrange
    settings.detailsById.set(RECEIVED[2]?.id ?? '', null);

    // Act + Assert
    await expect(readReceivedOverview(dependencies)).resolves.toEqual({ outcome: 'unavailable' });
  });

  it('renvoie unavailable si un contenu ne correspond pas au calendrier demandé', async () => {
    // Arrange : la lecture de d2 rend le contenu d'un autre calendrier.
    settings.detailsById.set(RECEIVED[0]?.id ?? '', DETAIL);

    // Act + Assert
    await expect(readReceivedOverview(dependencies)).resolves.toEqual({ outcome: 'unavailable' });
  });

  it.each([
    ['les calendriers reçus', 'list'],
    ['les contacts', 'overview'],
  ] as const)(
    'renvoie unavailable si %s ne peuvent pas être lus, sans lire aucun calendrier',
    async (_label, key) => {
      // Arrange
      settings[key] = null;

      // Act + Assert
      await expect(readReceivedOverview(dependencies)).resolves.toEqual({
        outcome: 'unavailable',
      });
      expect(directory.readReceived).not.toHaveBeenCalled();
    },
  );

  it('renvoie une liste vide sans aucune lecture de calendrier', async () => {
    // Arrange
    settings.list = [];

    // Act + Assert
    await expect(readReceivedOverview(dependencies)).resolves.toEqual({
      outcome: 'listed',
      calendars: [],
    });
    expect(directory.readReceived).not.toHaveBeenCalled();
  });
});
