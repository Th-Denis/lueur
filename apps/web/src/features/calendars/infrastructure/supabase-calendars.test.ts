/**
 * Tests des adaptateurs Supabase des calendriers (étape 5c-1, ADR 0016), avec
 * de faux clients (aucune base).
 *
 * Règles protégées :
 * - lecture (client utilisateur, RLS) : colonnes NOMMÉES (jamais de
 *   `select *`) ; filtres sur le compte de la session (`owner_id`) et sur
 *   les calendriers non supprimés (`deleted_at is null`) ; lectures bornées ;
 *   `bytea` reçus en `\x…` convertis en base64url seulement s'ils ont la
 *   taille exacte (304 / 64 octets) : une ligne de forme inattendue est
 *   ignorée dans la liste et devient une panne (`null`) pour le détail,
 *   jamais un calendrier à moitié affiché ; toute erreur → `null` et code
 *   technique fermé, sans message de la base (règle 5) ;
 * - écritures (service_role) : paramètres RPC EXACTS, identité et session
 *   tirées de la session vérifiée (`p_user_id`, `p_session_id`), octets en
 *   `\x` hexadécimal, trois tableaux parallèles dans le même ordre pour le
 *   renommage ; codes SQLSTATE 42501 → `forbidden`, P0002 → `not_found`,
 *   40001 → `stale`, 23514 → `limit_reached`, 22023 → `invalid_input`, tout
 *   autre code → `failed` signalé sans détail ; `false` renvoyé → `not_found`
 *   pour la suppression et le retrait, mais `done` pour l'ajout (déjà
 *   destinataire : l'état voulu est atteint).
 */
import { bytesToHex } from '@lueur/core';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { VerifiedSession } from '../../auth/application/ports';
import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import {
  createSupabaseCalendarDirectory,
  createSupabaseCalendarWriter,
} from './supabase-calendars';

/** Session de test. */
const SESSION: VerifiedSession = {
  userId: '0190f0f0-0000-7000-8000-000000000001',
  sessionId: '0190f0f0-0000-7000-8000-0000000000aa',
  authenticationMethods: [],
  assuranceLevel: 'aal1',
};
/** Calendriers et destinataires de test. */
const CALENDAR_ID = '0190f0f0-0000-7000-8000-0000000000d1';
const OTHER_CALENDAR_ID = '0190f0f0-0000-7000-8000-0000000000d2';
const BEA = '0190f0f0-0000-7000-8000-0000000000c2';
const MARC = '0190f0f0-0000-7000-8000-0000000000c3';

/**
 * Octets de test.
 *
 * @param length - Taille.
 * @param seed - Graine (pour distinguer deux valeurs).
 * @returns Les octets.
 */
function bytes(length: number, seed = 0): Uint8Array {
  return Uint8Array.from({ length }, (_value, index) => (index * 7 + seed) % 256);
}

/**
 * Valeur `bytea` telle que PostgREST la renvoie.
 *
 * @param value - Octets.
 * @returns Le texte `\x…`.
 */
function bytea(value: Uint8Array): string {
  return `\\x${bytesToHex(value)}`;
}

/**
 * Octets en base64url (référence indépendante de l'adaptateur).
 *
 * @param value - Octets.
 * @returns La chaîne base64url, sans remplissage.
 */
function base64Url(value: Uint8Array): string {
  return Buffer.from(value).toString('base64url');
}

/**
 * Ligne de `public.calendars` valide.
 *
 * @param id - Identifiant.
 * @param seed - Graine des octets.
 * @returns La ligne.
 */
function calendarRow(id: string, seed = 0) {
  return {
    id,
    title_revision: 3,
    owner_sealed_title: bytea(bytes(304, seed)),
    owner_title_signature: bytea(bytes(64, seed)),
    created_at: '2026-11-30T08:00:00+00:00',
  };
}

/** Résultat simulé d'une requête PostgREST. */
interface QueryResult {
  readonly data?: unknown;
  readonly error: { code: string; message: string } | null;
}

/** Erreur de base factice dont le message ne doit jamais sortir. */
const dbError = (code: string) => ({ code, message: `détail interne ${code} bea@exemple.test` });

/** Lecture enregistrée par le faux client. */
interface Read {
  readonly table: string;
  readonly columns: string;
  readonly filters: string[];
}

/**
 * Faux client utilisateur : enregistre les lectures et renvoie le résultat
 * réglé pour chaque table. `limit` et `maybeSingle` terminent la chaîne.
 *
 * @param results - Résultat par table.
 * @returns Le client et le journal des lectures.
 */
function fakeUserClient(results: Partial<Record<string, QueryResult>>) {
  const reads: Read[] = [];
  const from = (table: string) => ({
    select: (columns: string) => {
      const read: Read = { table, columns, filters: [] };
      reads.push(read);
      const resolved = Promise.resolve(results[table] ?? { data: null, error: dbError('XX000') });
      const chain: Record<string, unknown> = {
        eq: (column: string, value: unknown) => {
          read.filters.push(`${column}=${String(value)}`);
          return chain;
        },
        is: (column: string, value: unknown) => {
          read.filters.push(`${column} is ${String(value)}`);
          return chain;
        },
        order: (column: string, options: unknown) => {
          read.filters.push(`order ${column} ${JSON.stringify(options)}`);
          return chain;
        },
        limit: (count: number) => {
          read.filters.push(`limit ${String(count)}`);
          return resolved;
        },
        maybeSingle: () => {
          read.filters.push('maybeSingle');
          return resolved;
        },
      };
      return chain;
    },
  });
  return { client: { from } as unknown as LueurSupabaseClient, reads };
}

/**
 * Faux client service_role : enregistre les appels RPC.
 *
 * @param result - Résultat renvoyé par toute fonction.
 * @returns Le client et le journal des appels.
 */
function fakeServiceClient(result: QueryResult) {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const rpc = (name: string, args: Record<string, unknown>) => {
    calls.push({ name, args });
    return Promise.resolve({ data: result.data ?? null, error: result.error });
  };
  return { client: { rpc } as unknown as LueurSupabaseClient, calls };
}

let output: MockInstance<typeof console.warn>[];

beforeEach(() => {
  output = [
    vi.spyOn(console, 'warn').mockImplementation(() => undefined),
    vi.spyOn(console, 'error').mockImplementation(() => undefined),
  ];
});

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * Tout ce qui a été écrit dans le journal technique.
 *
 * @returns Les lignes, concaténées.
 */
function technicalOutput(): string {
  return output.flatMap((spy) => spy.mock.calls.map((call) => String(call[0]))).join('\n');
}

/**
 * Codes techniques écrits pendant le test.
 *
 * @returns Les événements.
 */
function technicalEvents(): string[] {
  return output.flatMap((spy) =>
    spy.mock.calls.map((call) => (JSON.parse(String(call[0])) as { event: string }).event),
  );
}

/** Copie de l'adaptateur attendue pour une ligne valide. */
function expectedCalendar(id: string, seed = 0) {
  return {
    id,
    titleRevision: 3,
    sealedTitle: base64Url(bytes(304, seed)),
    titleSignature: base64Url(bytes(64, seed)),
    createdAt: '2026-11-30T08:00:00+00:00',
  };
}

describe('createSupabaseCalendarDirectory.listOwned', () => {
  it('convertit les copies en base64url', async () => {
    // Arrange
    const { client } = fakeUserClient({
      calendars: {
        data: [calendarRow(CALENDAR_ID, 1), calendarRow(OTHER_CALENDAR_ID, 2)],
        error: null,
      },
    });

    // Act
    const calendars = await createSupabaseCalendarDirectory(client).listOwned(SESSION);

    // Assert
    expect(calendars).toEqual([
      expectedCalendar(CALENDAR_ID, 1),
      expectedCalendar(OTHER_CALENDAR_ID, 2),
    ]);
    expect(technicalOutput()).toBe('');
  });

  it('nomme ses colonnes, filtre sur le compte et les calendriers non supprimés, borne la lecture', async () => {
    // Arrange
    const { client, reads } = fakeUserClient({ calendars: { data: [], error: null } });

    // Act
    await createSupabaseCalendarDirectory(client).listOwned(SESSION);

    // Assert
    expect(reads).toEqual([
      {
        table: 'calendars',
        columns: 'id, title_revision, owner_sealed_title, owner_title_signature, created_at',
        filters: [
          `owner_id=${SESSION.userId}`,
          'deleted_at is null',
          'order created_at {"ascending":false}',
          'limit 100',
        ],
      },
    ]);
  });

  it.each([
    ['copie de 303 octets', { owner_sealed_title: bytea(bytes(303)) }],
    ['copie de 305 octets', { owner_sealed_title: bytea(bytes(305)) }],
    ['signature de 63 octets', { owner_title_signature: bytea(bytes(63)) }],
    ['copie sans préfixe \\x', { owner_sealed_title: bytesToHex(bytes(304)) }],
    ['copie non hexadécimale', { owner_sealed_title: `\\x${'zz'.repeat(304)}` }],
    ['copie absente', { owner_sealed_title: null }],
    ['signature non textuelle', { owner_title_signature: 42 }],
  ])('ignore une ligne de forme inattendue (%s) et garde les autres', async (_label, override) => {
    // Arrange
    const { client } = fakeUserClient({
      calendars: {
        data: [{ ...calendarRow(OTHER_CALENDAR_ID), ...override }, calendarRow(CALENDAR_ID)],
        error: null,
      },
    });

    // Act
    const calendars = await createSupabaseCalendarDirectory(client).listOwned(SESSION);

    // Assert
    expect(calendars).toEqual([expectedCalendar(CALENDAR_ID)]);
  });

  it('renvoie null et un code technique anonyme si la base répond une erreur', async () => {
    // Arrange
    const { client } = fakeUserClient({ calendars: { data: null, error: dbError('42501') } });

    // Act
    const calendars = await createSupabaseCalendarDirectory(client).listOwned(SESSION);

    // Assert
    expect(calendars).toBeNull();
    expect(technicalEvents()).toEqual(['calendar_store_unavailable']);
    expect(technicalOutput()).not.toContain('détail interne');
    expect(technicalOutput()).not.toContain('bea@exemple.test');
  });
});

describe('createSupabaseCalendarDirectory.readOwned', () => {
  /** Lectures nominales : un calendrier, deux destinataires. */
  function nominalReads(): Record<string, QueryResult> {
    return {
      calendars: { data: calendarRow(CALENDAR_ID), error: null },
      calendar_recipients: { data: [{ recipient_id: BEA }, { recipient_id: MARC }], error: null },
    };
  }

  it('renvoie le calendrier et ses destinataires', async () => {
    // Arrange
    const { client } = fakeUserClient(nominalReads());

    // Act
    const detail = await createSupabaseCalendarDirectory(client).readOwned(SESSION, CALENDAR_ID);

    // Assert
    expect(detail).toEqual({ calendar: expectedCalendar(CALENDAR_ID), recipientIds: [BEA, MARC] });
    expect(technicalOutput()).toBe('');
  });

  it('nomme ses colonnes et filtre sur le calendrier, le compte et les calendriers non supprimés', async () => {
    // Arrange
    const { client, reads } = fakeUserClient(nominalReads());

    // Act
    await createSupabaseCalendarDirectory(client).readOwned(SESSION, CALENDAR_ID);

    // Assert
    expect(reads).toEqual([
      {
        table: 'calendars',
        columns: 'id, title_revision, owner_sealed_title, owner_title_signature, created_at',
        filters: [
          `id=${CALENDAR_ID}`,
          `owner_id=${SESSION.userId}`,
          'deleted_at is null',
          'maybeSingle',
        ],
      },
      {
        table: 'calendar_recipients',
        columns: 'recipient_id',
        filters: [`calendar_id=${CALENDAR_ID}`, `owner_id=${SESSION.userId}`, 'limit 60'],
      },
    ]);
  });

  it('renvoie not_found si aucune ligne n’est visible (absent, autre compte ou supprimé)', async () => {
    // Arrange
    const { client } = fakeUserClient({
      ...nominalReads(),
      calendars: { data: null, error: null },
    });

    // Act + Assert
    await expect(
      createSupabaseCalendarDirectory(client).readOwned(SESSION, CALENDAR_ID),
    ).resolves.toBe('not_found');
    expect(technicalOutput()).toBe('');
  });

  it.each([
    ['copie de 303 octets', { owner_sealed_title: bytea(bytes(303)) }],
    ['signature de 65 octets', { owner_title_signature: bytea(bytes(65)) }],
    ['copie sans préfixe \\x', { owner_sealed_title: bytesToHex(bytes(304)) }],
  ])(
    'traite une copie de forme inattendue (%s) comme une panne, jamais un calendrier sans titre',
    async (_label, override) => {
      // Arrange
      const { client } = fakeUserClient({
        ...nominalReads(),
        calendars: { data: { ...calendarRow(CALENDAR_ID), ...override }, error: null },
      });

      // Act
      const detail = await createSupabaseCalendarDirectory(client).readOwned(SESSION, CALENDAR_ID);

      // Assert
      expect(detail).toBeNull();
      expect(technicalEvents()).toEqual(['calendar_store_unavailable']);
    },
  );

  it.each([
    ['calendars', 'calendar_recipients'],
    ['calendar_recipients', 'calendars'],
  ])('renvoie null et un code anonyme si la lecture de %s échoue', async (failing) => {
    // Arrange
    const { client } = fakeUserClient({
      ...nominalReads(),
      [failing]: { data: null, error: dbError('XX000') },
    });

    // Act
    const detail = await createSupabaseCalendarDirectory(client).readOwned(SESSION, CALENDAR_ID);

    // Assert
    expect(detail).toBeNull();
    expect(technicalEvents()).toEqual(['calendar_store_unavailable']);
    expect(technicalOutput()).not.toContain('détail interne');
  });
});

/** Copies de test, en octets. */
const OWNER_COPY = { sealedTitle: bytes(304, 1), titleSignature: bytes(64, 1) };
const BEA_COPY = { recipientId: BEA, sealedTitle: bytes(304, 2), titleSignature: bytes(64, 2) };
const MARC_COPY = { recipientId: MARC, sealedTitle: bytes(304, 3), titleSignature: bytes(64, 3) };

/** Les cinq écritures, appelées avec des arguments valides. */
const WRITES = [
  [
    'createCalendar',
    'create_calendar',
    (writer: ReturnType<typeof createSupabaseCalendarWriter>) =>
      writer.createCalendar(SESSION, CALENDAR_ID, OWNER_COPY),
  ],
  [
    'renameCalendar',
    'set_calendar_title',
    (writer: ReturnType<typeof createSupabaseCalendarWriter>) =>
      writer.renameCalendar(SESSION, CALENDAR_ID, 4, OWNER_COPY, [BEA_COPY, MARC_COPY]),
  ],
  [
    'deleteCalendar',
    'delete_calendar',
    (writer: ReturnType<typeof createSupabaseCalendarWriter>) =>
      writer.deleteCalendar(SESSION, CALENDAR_ID),
  ],
  [
    'addRecipient',
    'add_calendar_recipient',
    (writer: ReturnType<typeof createSupabaseCalendarWriter>) =>
      writer.addRecipient(SESSION, CALENDAR_ID, BEA, 3, OWNER_COPY),
  ],
  [
    'removeRecipient',
    'remove_calendar_recipient',
    (writer: ReturnType<typeof createSupabaseCalendarWriter>) =>
      writer.removeRecipient(SESSION, CALENDAR_ID, BEA),
  ],
] as const;

describe('createSupabaseCalendarWriter : paramètres RPC', () => {
  it('createCalendar appelle create_calendar avec la session vérifiée et les octets en \\x', async () => {
    // Arrange
    const { client, calls } = fakeServiceClient({ data: null, error: null });

    // Act
    const result = await createSupabaseCalendarWriter(client).createCalendar(
      SESSION,
      CALENDAR_ID,
      OWNER_COPY,
    );

    // Assert
    expect(result).toBe('done');
    expect(calls).toEqual([
      {
        name: 'create_calendar',
        args: {
          p_user_id: SESSION.userId,
          p_session_id: SESSION.sessionId,
          p_calendar_id: CALENDAR_ID,
          p_owner_sealed_title: bytea(OWNER_COPY.sealedTitle),
          p_owner_title_signature: bytea(OWNER_COPY.titleSignature),
        },
      },
    ]);
  });

  it('renameCalendar appelle set_calendar_title avec trois tableaux parallèles dans le même ordre', async () => {
    // Arrange
    const { client, calls } = fakeServiceClient({ data: null, error: null });

    // Act
    const result = await createSupabaseCalendarWriter(client).renameCalendar(
      SESSION,
      CALENDAR_ID,
      4,
      OWNER_COPY,
      [MARC_COPY, BEA_COPY],
    );

    // Assert : l'ordre reçu est conservé, chaque rang désigne le même destinataire.
    expect(result).toBe('done');
    expect(calls).toEqual([
      {
        name: 'set_calendar_title',
        args: {
          p_user_id: SESSION.userId,
          p_session_id: SESSION.sessionId,
          p_calendar_id: CALENDAR_ID,
          p_title_revision: 4,
          p_owner_sealed_title: bytea(OWNER_COPY.sealedTitle),
          p_owner_title_signature: bytea(OWNER_COPY.titleSignature),
          p_recipient_ids: [MARC, BEA],
          p_recipient_sealed_titles: [bytea(MARC_COPY.sealedTitle), bytea(BEA_COPY.sealedTitle)],
          p_recipient_title_signatures: [
            bytea(MARC_COPY.titleSignature),
            bytea(BEA_COPY.titleSignature),
          ],
        },
      },
    ]);
  });

  it('renameCalendar sans destinataire envoie trois tableaux vides', async () => {
    // Arrange
    const { client, calls } = fakeServiceClient({ data: null, error: null });

    // Act
    await createSupabaseCalendarWriter(client).renameCalendar(
      SESSION,
      CALENDAR_ID,
      2,
      OWNER_COPY,
      [],
    );

    // Assert
    expect(calls[0]?.args).toMatchObject({
      p_recipient_ids: [],
      p_recipient_sealed_titles: [],
      p_recipient_title_signatures: [],
    });
  });

  it('deleteCalendar appelle delete_calendar avec la session vérifiée', async () => {
    // Arrange
    const { client, calls } = fakeServiceClient({ data: true, error: null });

    // Act
    const result = await createSupabaseCalendarWriter(client).deleteCalendar(SESSION, CALENDAR_ID);

    // Assert
    expect(result).toBe('done');
    expect(calls).toEqual([
      {
        name: 'delete_calendar',
        args: {
          p_user_id: SESSION.userId,
          p_session_id: SESSION.sessionId,
          p_calendar_id: CALENDAR_ID,
        },
      },
    ]);
  });

  it('addRecipient appelle add_calendar_recipient avec la révision et la copie en \\x', async () => {
    // Arrange
    const { client, calls } = fakeServiceClient({ data: true, error: null });

    // Act
    const result = await createSupabaseCalendarWriter(client).addRecipient(
      SESSION,
      CALENDAR_ID,
      BEA,
      3,
      OWNER_COPY,
    );

    // Assert
    expect(result).toBe('done');
    expect(calls).toEqual([
      {
        name: 'add_calendar_recipient',
        args: {
          p_user_id: SESSION.userId,
          p_session_id: SESSION.sessionId,
          p_calendar_id: CALENDAR_ID,
          p_recipient_id: BEA,
          p_title_revision: 3,
          p_sealed_title: bytea(OWNER_COPY.sealedTitle),
          p_title_signature: bytea(OWNER_COPY.titleSignature),
        },
      },
    ]);
  });

  it('removeRecipient appelle remove_calendar_recipient avec la session vérifiée', async () => {
    // Arrange
    const { client, calls } = fakeServiceClient({ data: true, error: null });

    // Act
    const result = await createSupabaseCalendarWriter(client).removeRecipient(
      SESSION,
      CALENDAR_ID,
      BEA,
    );

    // Assert
    expect(result).toBe('done');
    expect(calls).toEqual([
      {
        name: 'remove_calendar_recipient',
        args: {
          p_user_id: SESSION.userId,
          p_session_id: SESSION.sessionId,
          p_calendar_id: CALENDAR_ID,
          p_recipient_id: BEA,
        },
      },
    ]);
  });
});

describe('createSupabaseCalendarWriter : résultats', () => {
  const CODES = [
    ['42501', 'forbidden'],
    ['P0002', 'not_found'],
    ['40001', 'stale'],
    ['23514', 'limit_reached'],
    ['22023', 'invalid_input'],
  ] as const;

  const CASES = WRITES.flatMap(([name, rpc, run]) =>
    CODES.map(([code, expected]) => [name, code, expected, rpc, run] as const),
  );

  it.each(CASES)(
    '%s traduit le code %s en %s, sans rien journaliser',
    async (_name, code, expected, rpc, run) => {
      // Arrange
      const { client, calls } = fakeServiceClient({ data: null, error: dbError(code) });

      // Act
      const result = await run(createSupabaseCalendarWriter(client));

      // Assert
      expect(result).toBe(expected);
      expect(calls.map((call) => call.name)).toEqual([rpc]);
      expect(technicalOutput()).toBe('');
    },
  );

  it.each(WRITES)(
    '%s traduit tout autre code en failed, signalé sans détail',
    async (_name, _rpc, run) => {
      // Arrange
      const { client } = fakeServiceClient({ data: null, error: dbError('XX000') });

      // Act
      const result = await run(createSupabaseCalendarWriter(client));

      // Assert
      expect(result).toBe('failed');
      expect(technicalEvents()).toEqual(['calendar_store_unavailable']);
      expect(technicalOutput()).not.toContain('détail interne');
      expect(technicalOutput()).not.toContain('bea@exemple.test');
    },
  );

  it.each(WRITES)('%s traduit une erreur sans code en failed', async (_name, _rpc, run) => {
    // Arrange : erreur réseau de PostgREST, sans SQLSTATE.
    const rpc = () => Promise.resolve({ data: null, error: { message: 'fetch failed' } });
    const client = { rpc } as unknown as LueurSupabaseClient;

    // Act + Assert
    await expect(run(createSupabaseCalendarWriter(client))).resolves.toBe('failed');
  });

  it.each([
    ['deleteCalendar', 'delete_calendar'],
    ['removeRecipient', 'remove_calendar_recipient'],
  ])('%s traduit false (rien à faire pour ce compte) en not_found', async (name) => {
    // Arrange
    const { client } = fakeServiceClient({ data: false, error: null });
    const writer = createSupabaseCalendarWriter(client);

    // Act
    const result =
      name === 'deleteCalendar'
        ? await writer.deleteCalendar(SESSION, CALENDAR_ID)
        : await writer.removeRecipient(SESSION, CALENDAR_ID, BEA);

    // Assert
    expect(result).toBe('not_found');
    expect(technicalOutput()).toBe('');
  });

  it('addRecipient traduit false (déjà destinataire) en done', async () => {
    // Arrange
    const { client } = fakeServiceClient({ data: false, error: null });

    // Act + Assert
    await expect(
      createSupabaseCalendarWriter(client).addRecipient(SESSION, CALENDAR_ID, BEA, 3, OWNER_COPY),
    ).resolves.toBe('done');
  });
});
