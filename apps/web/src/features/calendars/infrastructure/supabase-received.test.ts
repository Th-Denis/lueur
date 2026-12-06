/**
 * Tests de l'adaptateur Supabase de la vue destinataire (étape 7a, ADR 0019,
 * D1), avec un faux client utilisateur (aucune base).
 *
 * Règles protégées :
 * - lectures sous le JWT de l'utilisateur seulement, colonnes NOMMÉES,
 *   filtres sur le compte de la session (`recipient_id`) et le calendrier,
 *   lectures bornées (200 calendriers, 250 items) ; cases lues par la
 *   fonction `calendar_item_slots` (décision de la base) ;
 * - défense en profondeur : un item n'est retenu que si la base déclare sa
 *   case OUVERTE (un item visible pour une case fermée, ou absent des cases,
 *   est écarté) et si la clé du destinataire est de la MÊME révision ; un
 *   item sans clé est écarté ;
 * - forme : `bytea` reçus en `\x…` convertis en base64url seulement à la
 *   taille exacte ; une ligne de forme inattendue (copie, item, clé, case)
 *   est ignorée ; une copie illisible du calendrier demandé → `null` ;
 * - `maybeSingle` vide → `not_found` (pas destinataire, absent ou supprimé :
 *   aucune distinction) ;
 * - toute erreur → `null` et code technique fermé, sans message de la base
 *   (règle 5) ;
 * - cases vues (ADR 0038) : `item_views` lue sous le JWT, colonnes nommées,
 *   filtrée sur le compte de la session et le calendrier, bornée ; `isSeen`
 *   vrai seulement pour une case OUVERTE (une ligne pour une case fermée est
 *   ignorée) ; `received_unseen_calendars` lue sous le JWT, identifiants
 *   revalidés (UUID), panne → `null`. Le marquage est testé dans
 *   supabase-item-views.test.ts ;
 * - état léger (ADR 0038, D3) : `received_status` lue sous le JWT, sans
 *   argument ; réponse acceptée seulement si c'est un tableau d'EXACTEMENT une
 *   ligne, identifiants UUID canoniques, compteurs entiers 0..1 000 000,
 *   délai entier 1..3 600 ou `null` ; toute autre forme ou erreur → `null`
 *   (jamais d'état partiel) et code technique fermé, sans message de la base.
 */
import { bytesToHex } from '@lueur/core';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { VerifiedSession } from '../../auth/application/ports';
import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import { createSupabaseReceivedDirectory } from './supabase-received';

/** Session de test (la destinataire). */
const SESSION: VerifiedSession = {
  userId: '0190f0f0-0000-7000-8000-0000000000c2',
  sessionId: '0190f0f0-0000-7000-8000-0000000000aa',
  authenticationMethods: [],
  assuranceLevel: 'aal1',
};
/** Identifiants de test. */
const OWNER_ID = '0190f0f0-0000-7000-8000-000000000001';
const CALENDAR_ID = '0190f0f0-0000-7000-8000-0000000000d1';
const OTHER_CALENDAR_ID = '0190f0f0-0000-7000-8000-0000000000d2';
const OPEN_ITEM = '0190f0f0-0000-7000-8000-0000000000e1';
const CLOSED_ITEM = '0190f0f0-0000-7000-8000-0000000000e2';
const OTHER_OPEN_ITEM = '0190f0f0-0000-7000-8000-0000000000e3';
const UNLISTED_ITEM = '0190f0f0-0000-7000-8000-0000000000e4';

/**
 * Octets de test.
 *
 * @param length - Taille.
 * @param seed - Graine.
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
 * @returns La chaîne base64url.
 */
function base64Url(value: Uint8Array): string {
  return Buffer.from(value).toString('base64url');
}

/**
 * Ligne de `calendar_recipients` (avec la révision du titre jointe).
 *
 * @param calendarId - Calendrier.
 * @param createdAt - Date d'ajout.
 * @returns La ligne.
 */
function copyRow(calendarId: string, createdAt = '2026-11-30T08:00:00+00:00') {
  return {
    calendar_id: calendarId,
    owner_id: OWNER_ID,
    sealed_title: bytea(bytes(304, 1)),
    title_signature: bytea(bytes(64, 2)),
    created_at: createdAt,
    calendars: { title_revision: 3 },
  };
}

/**
 * Calendrier reçu attendu pour `copyRow`.
 *
 * @param calendarId - Calendrier.
 * @param createdAt - Date d'ajout.
 * @returns Le calendrier.
 */
function expectedCalendar(calendarId: string, createdAt = '2026-11-30T08:00:00+00:00') {
  return {
    id: calendarId,
    ownerId: OWNER_ID,
    titleRevision: 3,
    sealedTitle: base64Url(bytes(304, 1)),
    titleSignature: base64Url(bytes(64, 2)),
    receivedAt: createdAt,
  };
}

/**
 * Case renvoyée par `calendar_item_slots`.
 *
 * @param itemId - Item.
 * @param isOpen - Case ouverte pour ce compte.
 * @param revealLocal - Date flottante.
 * @returns La ligne.
 */
function slotRow(itemId: string, isOpen: boolean, revealLocal = '2020-01-01T00:00:00') {
  return { item_id: itemId, reveal_local: revealLocal, is_open: isOpen };
}

/**
 * Ligne de `public.items`.
 *
 * @param id - Identifiant.
 * @param revision - Révision.
 * @returns La ligne.
 */
function itemRow(id: string, revision = 1) {
  return {
    id,
    revision,
    sender_id: OWNER_ID,
    reveal_local: '2020-01-01T00:00:00',
    media_type: 'photo',
    photo_hash: bytea(bytes(32, 3)),
    thumbnail_hash: bytea(bytes(32, 4)),
  };
}

/**
 * Ligne de `public.item_keys` (la clé de la destinataire).
 *
 * @param itemId - Item.
 * @param revision - Révision de la clé.
 * @returns La ligne.
 */
function keyRow(itemId: string, revision = 1) {
  return {
    item_id: itemId,
    item_revision: revision,
    wrapped_key: bytea(bytes(80, 5)),
    signature: bytea(bytes(64, 6)),
    items: { calendar_id: CALENDAR_ID },
  };
}

/**
 * Item ouvert attendu.
 *
 * @param id - Identifiant.
 * @param revision - Révision.
 * @returns L'item.
 */
function expectedItem(id: string, revision = 1) {
  return {
    id,
    revision,
    senderId: OWNER_ID,
    revealLocal: '2020-01-01T00:00:00',
    mediaType: 'photo',
    photoHash: base64Url(bytes(32, 3)),
    thumbnailHash: base64Url(bytes(32, 4)),
    grant: { wrappedKey: base64Url(bytes(80, 5)), signature: base64Url(bytes(64, 6)) },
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
 * Faux client utilisateur : enregistre les lectures et les appels RPC, et
 * renvoie le résultat réglé pour chaque table (ou fonction, préfixée
 * `rpc:`). `limit` et `maybeSingle` terminent la chaîne.
 *
 * @param results - Résultat par table ou fonction.
 * @returns Le client et ses journaux.
 */
function fakeUserClient(results: Partial<Record<string, QueryResult>>) {
  const reads: Read[] = [];
  const rpcCalls: { name: string; args: unknown }[] = [];
  const resultOf = (key: string) =>
    Promise.resolve(results[key] ?? { data: null, error: dbError('XX000') });
  const from = (table: string) => ({
    select: (columns: string) => {
      const read: Read = { table, columns, filters: [] };
      reads.push(read);
      const chain: Record<string, unknown> = {
        eq: (column: string, value: unknown) => {
          read.filters.push(`${column}=${String(value)}`);
          return chain;
        },
        order: (column: string, options: unknown) => {
          read.filters.push(`order ${column} ${JSON.stringify(options)}`);
          return chain;
        },
        limit: (count: number) => {
          read.filters.push(`limit ${String(count)}`);
          return resultOf(table);
        },
        maybeSingle: () => {
          read.filters.push('maybeSingle');
          return resultOf(table);
        },
      };
      return chain;
    },
  });
  const rpc = (name: string, args: unknown) => {
    rpcCalls.push({ name, args });
    return resultOf(`rpc:${name}`);
  };
  return { client: { from, rpc } as unknown as LueurSupabaseClient, reads, rpcCalls };
}

/**
 * Résultats nominaux de `readReceived` : une case ouverte avec son item et
 * sa clé, une case fermée.
 *
 * @param overrides - Résultats à remplacer.
 * @returns Les résultats par table.
 */
function detailResults(
  overrides: Partial<Record<string, QueryResult>> = {},
): Partial<Record<string, QueryResult>> {
  return {
    calendar_recipients: { data: copyRow(CALENDAR_ID), error: null },
    'rpc:calendar_item_slots': {
      data: [slotRow(OPEN_ITEM, true), slotRow(CLOSED_ITEM, false, '2099-12-24T08:00:00')],
      error: null,
    },
    items: { data: [itemRow(OPEN_ITEM)], error: null },
    item_keys: { data: [keyRow(OPEN_ITEM)], error: null },
    item_views: { data: [], error: null },
    ...overrides,
  };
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

describe('createSupabaseReceivedDirectory.listReceived', () => {
  it('nomme ses colonnes, filtre sur le compte de la session, trie et borne la lecture', async () => {
    // Arrange
    const { client, reads, rpcCalls } = fakeUserClient({
      calendar_recipients: { data: [], error: null },
    });

    // Act
    await createSupabaseReceivedDirectory(client).listReceived(SESSION);

    // Assert
    expect(reads).toEqual([
      {
        table: 'calendar_recipients',
        columns:
          'calendar_id, owner_id, sealed_title, title_signature, created_at, calendars!inner(title_revision)',
        filters: [
          `recipient_id=${SESSION.userId}`,
          'order created_at {"ascending":false}',
          'limit 200',
        ],
      },
    ]);
    expect(rpcCalls).toEqual([]);
  });

  it('convertit les copies et ignore les lignes de forme inattendue', async () => {
    // Arrange
    const { client } = fakeUserClient({
      calendar_recipients: {
        data: [
          copyRow(CALENDAR_ID),
          { ...copyRow(OTHER_CALENDAR_ID), sealed_title: bytea(bytes(303, 1)) },
          { ...copyRow(OTHER_CALENDAR_ID), title_signature: 'AAAA' },
          { ...copyRow(OTHER_CALENDAR_ID), calendars: null },
          { ...copyRow(OTHER_CALENDAR_ID), calendars: { title_revision: '3' } },
        ],
        error: null,
      },
    });

    // Act
    const calendars = await createSupabaseReceivedDirectory(client).listReceived(SESSION);

    // Assert
    expect(calendars).toEqual([expectedCalendar(CALENDAR_ID)]);
    expect(technicalOutput()).toBe('');
  });

  it('renvoie null et un code technique fermé si la base est en panne', async () => {
    // Arrange
    const { client } = fakeUserClient({
      calendar_recipients: { data: null, error: dbError('57P01') },
    });

    // Act
    const calendars = await createSupabaseReceivedDirectory(client).listReceived(SESSION);

    // Assert
    expect(calendars).toBeNull();
    expect(technicalEvents()).toEqual(['calendar_store_unavailable']);
    expect(technicalOutput()).not.toContain('détail interne');
    expect(technicalOutput()).not.toContain('bea@exemple.test');
  });
});

describe('createSupabaseReceivedDirectory.readReceived : lectures', () => {
  it('lit sa copie, les cases par la base, les items et SA clé, filtrés et bornés', async () => {
    // Arrange
    const { client, reads, rpcCalls } = fakeUserClient(detailResults());

    // Act
    await createSupabaseReceivedDirectory(client).readReceived(SESSION, CALENDAR_ID);

    // Assert
    expect(reads).toEqual([
      {
        table: 'calendar_recipients',
        columns:
          'calendar_id, owner_id, sealed_title, title_signature, created_at, calendars!inner(title_revision)',
        filters: [`calendar_id=${CALENDAR_ID}`, `recipient_id=${SESSION.userId}`, 'maybeSingle'],
      },
      {
        table: 'items',
        columns: 'id, revision, sender_id, reveal_local, media_type, photo_hash, thumbnail_hash',
        filters: [`calendar_id=${CALENDAR_ID}`, 'limit 250'],
      },
      {
        table: 'item_keys',
        columns: 'item_id, item_revision, wrapped_key, signature, items!inner(calendar_id)',
        filters: [
          `recipient_id=${SESSION.userId}`,
          `items.calendar_id=${CALENDAR_ID}`,
          'limit 250',
        ],
      },
      {
        table: 'item_views',
        columns: 'item_id, items!inner(calendar_id)',
        filters: [`viewer_id=${SESSION.userId}`, `items.calendar_id=${CALENDAR_ID}`, 'limit 250'],
      },
    ]);
    expect(rpcCalls).toEqual([
      { name: 'calendar_item_slots', args: { p_calendar_id: CALENDAR_ID } },
    ]);
  });

  it('rend la copie, toutes les cases, et l’item de la seule case ouverte', async () => {
    // Arrange
    const { client } = fakeUserClient(detailResults());

    // Act
    const detail = await createSupabaseReceivedDirectory(client).readReceived(SESSION, CALENDAR_ID);

    // Assert
    expect(detail).toEqual({
      calendar: expectedCalendar(CALENDAR_ID),
      slots: [
        { itemId: OPEN_ITEM, revealLocal: '2020-01-01T00:00:00', isOpen: true, isSeen: false },
        { itemId: CLOSED_ITEM, revealLocal: '2099-12-24T08:00:00', isOpen: false, isSeen: false },
      ],
      openedItems: [expectedItem(OPEN_ITEM)],
    });
    expect(technicalOutput()).toBe('');
  });

  it('lit le type de média de l’item ouvert (vidéo)', async () => {
    // Arrange
    const { client } = fakeUserClient(
      detailResults({
        items: { data: [{ ...itemRow(OPEN_ITEM), media_type: 'video' }], error: null },
      }),
    );

    // Act
    const detail = await createSupabaseReceivedDirectory(client).readReceived(SESSION, CALENDAR_ID);

    // Assert
    expect(detail === null || detail === 'not_found' ? null : detail.openedItems).toEqual([
      { ...expectedItem(OPEN_ITEM), mediaType: 'video' },
    ]);
  });

  it('renvoie not_found si la base ne rend aucune copie (pas destinataire, absent ou supprimé)', async () => {
    // Arrange
    const { client } = fakeUserClient(
      detailResults({ calendar_recipients: { data: null, error: null } }),
    );

    // Act + Assert
    await expect(
      createSupabaseReceivedDirectory(client).readReceived(SESSION, CALENDAR_ID),
    ).resolves.toBe('not_found');
    expect(technicalOutput()).toBe('');
  });

  it.each(['calendar_recipients', 'rpc:calendar_item_slots', 'items', 'item_keys', 'item_views'])(
    'renvoie null et un code technique fermé si la lecture %s échoue',
    async (failing) => {
      // Arrange
      const { client } = fakeUserClient(
        detailResults({ [failing]: { data: null, error: dbError('42501') } }),
      );

      // Act
      const detail = await createSupabaseReceivedDirectory(client).readReceived(
        SESSION,
        CALENDAR_ID,
      );

      // Assert
      expect(detail).toBeNull();
      expect(technicalEvents()).toEqual(['calendar_store_unavailable']);
      expect(technicalOutput()).not.toContain('détail interne');
    },
  );

  it('renvoie null (panne) si la copie du calendrier demandé est de forme inattendue', async () => {
    // Arrange
    const { client } = fakeUserClient(
      detailResults({
        calendar_recipients: {
          data: { ...copyRow(CALENDAR_ID), sealed_title: 'pas du bytea' },
          error: null,
        },
      }),
    );

    // Act
    const detail = await createSupabaseReceivedDirectory(client).readReceived(SESSION, CALENDAR_ID);

    // Assert
    expect(detail).toBeNull();
    expect(technicalEvents()).toEqual(['calendar_store_unavailable']);
  });
});

describe('createSupabaseReceivedDirectory.readReceived : défense en profondeur', () => {
  it('écarte l’item d’une case que la base déclare fermée, même si une lecture le rend', async () => {
    // Arrange : la RLS (fautive) laisse voir l'item et la clé de la case fermée.
    const { client } = fakeUserClient(
      detailResults({
        items: { data: [itemRow(OPEN_ITEM), itemRow(CLOSED_ITEM)], error: null },
        item_keys: { data: [keyRow(OPEN_ITEM), keyRow(CLOSED_ITEM)], error: null },
      }),
    );

    // Act
    const detail = await createSupabaseReceivedDirectory(client).readReceived(SESSION, CALENDAR_ID);

    // Assert : seule la case ouverte porte un item ; rien de la case fermée.
    expect(detail === null || detail === 'not_found' ? [] : detail.openedItems).toEqual([
      expectedItem(OPEN_ITEM),
    ]);
    expect(
      JSON.stringify(detail === null || detail === 'not_found' ? [] : detail.openedItems),
    ).not.toContain(CLOSED_ITEM);
  });

  it('écarte un item absent des cases rendues par la base', async () => {
    // Arrange
    const { client } = fakeUserClient(
      detailResults({
        items: { data: [itemRow(OPEN_ITEM), itemRow(UNLISTED_ITEM)], error: null },
        item_keys: { data: [keyRow(OPEN_ITEM), keyRow(UNLISTED_ITEM)], error: null },
      }),
    );

    // Act
    const detail = await createSupabaseReceivedDirectory(client).readReceived(SESSION, CALENDAR_ID);

    // Assert
    expect(detail === null || detail === 'not_found' ? [] : detail.openedItems).toEqual([
      expectedItem(OPEN_ITEM),
    ]);
  });

  it.each([
    ['plus ancienne', 1, 2],
    ['plus récente', 3, 2],
  ])(
    'écarte un item dont la clé est d’une révision %s que l’item',
    async (_label, keyRevision, itemRevision) => {
      // Arrange
      const { client } = fakeUserClient(
        detailResults({
          items: { data: [itemRow(OPEN_ITEM, itemRevision)], error: null },
          item_keys: { data: [keyRow(OPEN_ITEM, keyRevision)], error: null },
        }),
      );

      // Act
      const detail = await createSupabaseReceivedDirectory(client).readReceived(
        SESSION,
        CALENDAR_ID,
      );

      // Assert : la case reste listée, sans item à ouvrir.
      expect(detail === null || detail === 'not_found' ? null : detail.openedItems).toEqual([]);
      expect(detail === null || detail === 'not_found' ? null : detail.slots).toHaveLength(2);
    },
  );

  it('écarte un item ouvert sans clé pour la destinataire', async () => {
    // Arrange
    const { client } = fakeUserClient(detailResults({ item_keys: { data: [], error: null } }));

    // Act
    const detail = await createSupabaseReceivedDirectory(client).readReceived(SESSION, CALENDAR_ID);

    // Assert
    expect(detail === null || detail === 'not_found' ? null : detail.openedItems).toEqual([]);
  });

  it('retient chaque item ouvert avec SA propre clé', async () => {
    // Arrange
    const { client } = fakeUserClient(
      detailResults({
        'rpc:calendar_item_slots': {
          data: [slotRow(OPEN_ITEM, true), slotRow(OTHER_OPEN_ITEM, true)],
          error: null,
        },
        items: { data: [itemRow(OPEN_ITEM), itemRow(OTHER_OPEN_ITEM, 2)], error: null },
        item_keys: {
          data: [
            keyRow(OPEN_ITEM),
            { ...keyRow(OTHER_OPEN_ITEM, 2), wrapped_key: bytea(bytes(80, 9)) },
          ],
          error: null,
        },
      }),
    );

    // Act
    const detail = await createSupabaseReceivedDirectory(client).readReceived(SESSION, CALENDAR_ID);

    // Assert
    expect(detail === null || detail === 'not_found' ? null : detail.openedItems).toEqual([
      expectedItem(OPEN_ITEM),
      {
        ...expectedItem(OTHER_OPEN_ITEM, 2),
        grant: { wrappedKey: base64Url(bytes(80, 9)), signature: base64Url(bytes(64, 6)) },
      },
    ]);
  });
});

describe('createSupabaseReceivedDirectory.readReceived : lignes mal formées', () => {
  it.each([
    ['empreinte de photo trop courte', { photo_hash: bytea(bytes(31, 3)) }],
    ['empreinte de miniature absente', { thumbnail_hash: null }],
    ['empreinte en base64 au lieu de bytea', { photo_hash: base64Url(bytes(32, 3)) }],
    ['date avec fuseau', { reveal_local: '2020-01-01T00:00:00+00:00' }],
    ['date sans secondes', { reveal_local: '2020-01-01T00:00' }],
  ])('ignore un item de forme inattendue (%s)', async (_label, change) => {
    // Arrange
    const { client } = fakeUserClient(
      detailResults({ items: { data: [{ ...itemRow(OPEN_ITEM), ...change }], error: null } }),
    );

    // Act
    const detail = await createSupabaseReceivedDirectory(client).readReceived(SESSION, CALENDAR_ID);

    // Assert
    expect(detail === null || detail === 'not_found' ? null : detail.openedItems).toEqual([]);
  });

  it.each([
    ['clé enveloppée de 79 octets', { wrapped_key: bytea(bytes(79, 5)) }],
    ['signature de 65 octets', { signature: bytea(bytes(65, 6)) }],
    ['clé enveloppée absente', { wrapped_key: null }],
  ])('écarte l’item dont la clé est de forme inattendue (%s)', async (_label, change) => {
    // Arrange
    const { client } = fakeUserClient(
      detailResults({ item_keys: { data: [{ ...keyRow(OPEN_ITEM), ...change }], error: null } }),
    );

    // Act
    const detail = await createSupabaseReceivedDirectory(client).readReceived(SESSION, CALENDAR_ID);

    // Assert
    expect(detail === null || detail === 'not_found' ? null : detail.openedItems).toEqual([]);
  });

  it('ignore une case à la date mal formée, et l’item qu’elle porterait', async () => {
    // Arrange
    const { client } = fakeUserClient(
      detailResults({
        'rpc:calendar_item_slots': {
          data: [slotRow(OPEN_ITEM, true, '2020-01-01 00:00:00'), slotRow(CLOSED_ITEM, false)],
          error: null,
        },
      }),
    );

    // Act
    const detail = await createSupabaseReceivedDirectory(client).readReceived(SESSION, CALENDAR_ID);

    // Assert
    expect(detail === null || detail === 'not_found' ? null : detail).toEqual({
      calendar: expectedCalendar(CALENDAR_ID),
      slots: [
        { itemId: CLOSED_ITEM, revealLocal: '2020-01-01T00:00:00', isOpen: false, isSeen: false },
      ],
      openedItems: [],
    });
  });
});

describe('createSupabaseReceivedDirectory.readReceived : cases vues (ADR 0038)', () => {
  it('marque vue une case ouverte que item_views désigne, pas les autres', async () => {
    // Arrange : deux cases ouvertes, une seule vue.
    const { client } = fakeUserClient(
      detailResults({
        'rpc:calendar_item_slots': {
          data: [slotRow(OPEN_ITEM, true), slotRow(OTHER_OPEN_ITEM, true)],
          error: null,
        },
        item_views: {
          data: [{ item_id: OPEN_ITEM, items: { calendar_id: CALENDAR_ID } }],
          error: null,
        },
      }),
    );

    // Act
    const detail = await createSupabaseReceivedDirectory(client).readReceived(SESSION, CALENDAR_ID);

    // Assert
    expect(detail === null || detail === 'not_found' ? null : detail.slots).toEqual([
      { itemId: OPEN_ITEM, revealLocal: '2020-01-01T00:00:00', isOpen: true, isSeen: true },
      { itemId: OTHER_OPEN_ITEM, revealLocal: '2020-01-01T00:00:00', isOpen: true, isSeen: false },
    ]);
  });

  it('ne déclare jamais vue une case fermée, même si item_views rend une ligne pour elle', async () => {
    // Arrange : la base (fautive) rend une vue pour la case fermée.
    const { client } = fakeUserClient(
      detailResults({
        item_views: {
          data: [{ item_id: CLOSED_ITEM, items: { calendar_id: CALENDAR_ID } }],
          error: null,
        },
      }),
    );

    // Act
    const detail = await createSupabaseReceivedDirectory(client).readReceived(SESSION, CALENDAR_ID);

    // Assert
    const slots = detail === null || detail === 'not_found' ? [] : detail.slots;
    expect(slots.find((slot) => slot.itemId === CLOSED_ITEM)).toEqual({
      itemId: CLOSED_ITEM,
      revealLocal: '2099-12-24T08:00:00',
      isOpen: false,
      isSeen: false,
    });
  });
});

describe('createSupabaseReceivedDirectory.listUnseenCalendars', () => {
  it('appelle received_unseen_calendars sous le JWT, sans argument, et rend les identifiants', async () => {
    // Arrange
    const user = fakeUserClient({
      'rpc:received_unseen_calendars': {
        data: [{ calendar_id: CALENDAR_ID }, { calendar_id: OTHER_CALENDAR_ID }],
        error: null,
      },
    });

    // Act
    const ids = await createSupabaseReceivedDirectory(user.client).listUnseenCalendars(SESSION);

    // Assert
    expect(ids).toEqual([CALENDAR_ID, OTHER_CALENDAR_ID]);
    expect(user.rpcCalls).toEqual([{ name: 'received_unseen_calendars', args: undefined }]);
    expect(user.reads).toEqual([]);
  });

  it('rend une liste vide telle quelle', async () => {
    // Arrange
    const { client } = fakeUserClient({
      'rpc:received_unseen_calendars': { data: [], error: null },
    });

    // Act + Assert
    await expect(
      createSupabaseReceivedDirectory(client).listUnseenCalendars(SESSION),
    ).resolves.toEqual([]);
  });

  it('ignore les lignes dont l’identifiant n’est pas un UUID canonique', async () => {
    // Arrange
    const { client } = fakeUserClient({
      'rpc:received_unseen_calendars': {
        data: [
          { calendar_id: CALENDAR_ID },
          { calendar_id: CALENDAR_ID.toUpperCase() },
          { calendar_id: `${OTHER_CALENDAR_ID},id.neq.x` },
          { calendar_id: 42 },
          { calendar_id: null },
          { autre: OTHER_CALENDAR_ID },
        ],
        error: null,
      },
    });

    // Act + Assert
    await expect(
      createSupabaseReceivedDirectory(client).listUnseenCalendars(SESSION),
    ).resolves.toEqual([CALENDAR_ID]);
  });

  it('renvoie null et un code technique fermé si la base échoue, sans son message', async () => {
    // Arrange
    const { client } = fakeUserClient({
      'rpc:received_unseen_calendars': { data: null, error: dbError('XX000') },
    });

    // Act
    const ids = await createSupabaseReceivedDirectory(client).listUnseenCalendars(SESSION);

    // Assert
    expect(ids).toBeNull();
    expect(technicalEvents()).toEqual(['calendar_store_unavailable']);
    expect(technicalOutput()).not.toContain('détail interne');
  });

  it('renvoie null et un code technique fermé si la base ne rend pas une liste, sans erreur', async () => {
    // Arrange : PostgREST peut rendre `data: null` sans erreur ; une boucle
    // sur `null` lèverait une TypeError au lieu d'un refus fermé.
    const { client } = fakeUserClient({
      'rpc:received_unseen_calendars': { data: null, error: null },
    });

    // Act
    const ids = await createSupabaseReceivedDirectory(client).listUnseenCalendars(SESSION);

    // Assert
    expect(ids).toBeNull();
    expect(technicalEvents()).toEqual(['calendar_store_unavailable']);
  });

  it('ignore les lignes nulles ou qui ne sont pas des objets', async () => {
    // Arrange
    const { client } = fakeUserClient({
      'rpc:received_unseen_calendars': {
        data: [null, 'texte', 42, { calendar_id: CALENDAR_ID }],
        error: null,
      },
    });

    // Act + Assert
    await expect(
      createSupabaseReceivedDirectory(client).listUnseenCalendars(SESSION),
    ).resolves.toEqual([CALENDAR_ID]);
  });
});

/**
 * Ligne nominale de `received_status`.
 *
 * @param overrides - Colonnes à remplacer.
 * @returns La ligne.
 */
function statusRow(overrides: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    unseen_calendar_ids: [CALENDAR_ID, OTHER_CALENDAR_ID],
    open_item_count: 3,
    ready_item_count: 7,
    next_reveal_in_seconds: 120,
    ...overrides,
  };
}

describe('createSupabaseReceivedDirectory.readStatus', () => {
  it('appelle received_status sous le JWT, sans argument, et rend l’état', async () => {
    // Arrange
    const user = fakeUserClient({ 'rpc:received_status': { data: [statusRow()], error: null } });

    // Act
    const status = await createSupabaseReceivedDirectory(user.client).readStatus(SESSION);

    // Assert : aucun compte transmis (la base le lit dans le JWT).
    expect(status).toEqual({
      unseenCalendarIds: [CALENDAR_ID, OTHER_CALENDAR_ID],
      openItemCount: 3,
      readyItemCount: 7,
      nextRevealInSeconds: 120,
    });
    expect(user.rpcCalls).toEqual([{ name: 'received_status', args: undefined }]);
    expect(user.reads).toEqual([]);
    expect(technicalEvents()).toEqual([]);
  });

  it.each([
    [
      'aucun calendrier à voir, rien d’ouvert, aucune ouverture dans l’heure',
      {
        unseen_calendar_ids: [],
        open_item_count: 0,
        ready_item_count: 0,
        next_reveal_in_seconds: null,
      },
    ],
    ['le délai minimal (1 s)', { next_reveal_in_seconds: 1 }],
    ['le délai maximal (3 600 s)', { next_reveal_in_seconds: 3600 }],
    [
      'les compteurs maximaux (1 000 000)',
      {
        open_item_count: 1_000_000,
        ready_item_count: 1_000_000,
      },
    ],
  ])('accepte %s', async (_label, overrides) => {
    // Arrange
    const row = statusRow(overrides);
    const { client } = fakeUserClient({ 'rpc:received_status': { data: [row], error: null } });

    // Act
    const status = await createSupabaseReceivedDirectory(client).readStatus(SESSION);

    // Assert
    expect(status).toEqual({
      unseenCalendarIds: row['unseen_calendar_ids'],
      openItemCount: row['open_item_count'],
      readyItemCount: row['ready_item_count'],
      nextRevealInSeconds: row['next_reveal_in_seconds'],
    });
    expect(technicalEvents()).toEqual([]);
  });

  it('renvoie null et un code technique fermé si la base échoue, sans son message', async () => {
    // Arrange : même avec des données, une erreur l'emporte.
    const { client } = fakeUserClient({
      'rpc:received_status': { data: [statusRow()], error: dbError('42501') },
    });

    // Act
    const status = await createSupabaseReceivedDirectory(client).readStatus(SESSION);

    // Assert
    expect(status).toBeNull();
    expect(technicalEvents()).toEqual(['calendar_store_unavailable']);
    expect(technicalOutput()).not.toContain('détail interne');
    expect(technicalOutput()).not.toContain('bea@exemple.test');
  });

  it.each([
    ['null', null],
    ['un objet seul, hors tableau', statusRow()],
    ['un tableau vide', []],
    ['deux lignes', [statusRow(), statusRow()]],
    ['une ligne nulle', [null]],
    ['une ligne texte', ['texte']],
  ])('renvoie null (refus fermé) pour une réponse %s', async (_label, data) => {
    // Arrange
    const { client } = fakeUserClient({ 'rpc:received_status': { data, error: null } });

    // Act
    const status = await createSupabaseReceivedDirectory(client).readStatus(SESSION);

    // Assert
    expect(status).toBeNull();
    expect(technicalEvents()).toEqual(['calendar_store_unavailable']);
  });

  it.each([
    ['des identifiants absents', { unseen_calendar_ids: undefined }],
    ['des identifiants nuls', { unseen_calendar_ids: null }],
    ['des identifiants en texte', { unseen_calendar_ids: CALENDAR_ID }],
    ['un identifiant en majuscules', { unseen_calendar_ids: [CALENDAR_ID.toUpperCase()] }],
    ['un filtre PostgREST glissé', { unseen_calendar_ids: [`${CALENDAR_ID},id.neq.x`] }],
    ['un identifiant numérique', { unseen_calendar_ids: [42] }],
    [
      'un identifiant valide à côté d’un invalide',
      {
        unseen_calendar_ids: [CALENDAR_ID, 'pas-un-uuid'],
      },
    ],
    ['un compteur d’items ouverts négatif', { open_item_count: -1 }],
    ['un compteur d’items ouverts décimal', { open_item_count: 1.5 }],
    ['un compteur d’items ouverts en texte', { open_item_count: '3' }],
    ['un compteur d’items ouverts absent', { open_item_count: undefined }],
    ['un compteur d’items ouverts au-delà du plafond', { open_item_count: 1_000_001 }],
    ['un compteur d’items prêts négatif', { ready_item_count: -1 }],
    ['un compteur d’items prêts au-delà du plafond', { ready_item_count: 1_000_001 }],
    ['un compteur d’items prêts nul', { ready_item_count: null }],
    ['un délai nul en secondes (0)', { next_reveal_in_seconds: 0 }],
    ['un délai négatif', { next_reveal_in_seconds: -5 }],
    ['un délai au-delà d’une heure (3 601 s)', { next_reveal_in_seconds: 3601 }],
    ['un délai décimal', { next_reveal_in_seconds: 1.5 }],
    ['un délai en texte', { next_reveal_in_seconds: '60' }],
    ['un délai absent (ni nombre ni null)', { next_reveal_in_seconds: undefined }],
    ['un délai infini', { next_reveal_in_seconds: Number.POSITIVE_INFINITY }],
  ])('renvoie null (jamais d’état partiel) pour %s', async (_label, overrides) => {
    // Arrange
    const { client } = fakeUserClient({
      'rpc:received_status': { data: [statusRow(overrides)], error: null },
    });

    // Act
    const status = await createSupabaseReceivedDirectory(client).readStatus(SESSION);

    // Assert
    expect(status).toBeNull();
    expect(technicalEvents()).toEqual(['calendar_store_unavailable']);
  });
});
