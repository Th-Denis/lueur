/**
 * Tests des adaptateurs Supabase des photos d'un calendrier (étape 5c-2,
 * ADR 0017), avec de faux clients (aucune base, aucun stockage).
 *
 * Règles protégées :
 * - lecture (client utilisateur, RLS) : colonnes NOMMÉES ; filtres sur le
 *   compte de la session (`sender_id`, `recipient_id`) et sur le calendrier
 *   (`calendar_id`, et `items.calendar_id` pour la jointure des clés) ;
 *   lectures bornées ; un item d'un calendrier supprimé n'est jamais lu
 *   (`calendars.deleted_at is null`, relecture 5c-2, N6) ; `bytea` reçus en
 *   `\x…` convertis en base64url seulement s'ils ont la taille exacte ; une
 *   ligne de forme inattendue est ignorée ; l'accès du propriétaire n'est
 *   rendu que s'il est de la MÊME révision que l'item ; toute erreur →
 *   `null` et code technique fermé, sans message de la base (règle 5) ;
 * - écritures (service_role) : paramètres RPC EXACTS des cinq fonctions,
 *   identité et session tirées de la session vérifiée, octets en `\x`
 *   hexadécimal, tableaux parallèles dans le même ordre, `p_media_type`
 *   toujours `photo` ; 55000 → `frozen` (création, remplacement, retrait,
 *   ajout d'accès) mais `incomplete` pour la confirmation ; autres codes
 *   SQLSTATE traduits, tout code inconnu → `failed` signalé sans détail ;
 * - stockage (N6) : dépôt avec `upsert: false` et le type opaque
 *   `application/octet-stream` au chemin `{cal}/{item}/{révision}/{rôle}` ;
 *   409 (nombre ou texte) → `exists` (jamais remplacé) ; autre erreur →
 *   `failed` et code technique ; purge (N1) : seules les révisions
 *   STRICTEMENT inférieures à celle à garder (toutes pour `null`), dossiers
 *   au nom non numérique ignorés ; erreurs de liste, de suppression ou
 *   exception → code technique, jamais d'exception levée.
 */
import { bytesToHex } from '@lueur/core';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { VerifiedSession } from '../../auth/application/ports';
import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import type { ItemGrantBytes, ItemMediaFields } from '../application/item-ports';
import {
  createSupabaseItemDirectory,
  createSupabaseItemWriter,
  DAY_FULL_DATABASE_HINT,
  createSupabaseMediaStore,
  ITEM_MEDIA_BUCKET,
  mediaObjectPath,
} from './supabase-items';

/** Session de test. */
const SESSION: VerifiedSession = {
  userId: '0190f0f0-0000-7000-8000-000000000001',
  sessionId: '0190f0f0-0000-7000-8000-0000000000aa',
  authenticationMethods: [],
  assuranceLevel: 'aal1',
};
/** Identifiants de test. */
const CALENDAR_ID = '0190f0f0-0000-7000-8000-0000000000d1';
const ITEM_ID = '0190f0f0-0000-7000-8000-0000000000e1';
const OTHER_ITEM_ID = '0190f0f0-0000-7000-8000-0000000000e2';
const BEA = '0190f0f0-0000-7000-8000-0000000000c2';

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
 * Valeur `bytea` telle que PostgREST la renvoie (et telle qu'on l'envoie).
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
 * Ligne de `public.items` valide.
 *
 * @param id - Identifiant.
 * @param revision - Révision.
 * @returns La ligne.
 */
function itemRow(id: string, revision = 1) {
  return {
    id,
    revision,
    reveal_local: '2026-12-01T08:00:00',
    media_type: 'photo',
    status: 'ready',
    photo_hash: bytea(bytes(32, 1)),
    thumbnail_hash: bytea(bytes(32, 2)),
  };
}

/**
 * Ligne de `public.item_keys` (ma propre clé).
 *
 * @param itemId - Item.
 * @param revision - Révision de la clé.
 * @returns La ligne.
 */
function keyRow(itemId: string, revision = 1) {
  return {
    item_id: itemId,
    item_revision: revision,
    wrapped_key: bytea(bytes(80, 3)),
    signature: bytea(bytes(64, 4)),
    items: { calendar_id: CALENDAR_ID },
  };
}

/** Item attendu pour une ligne valide. */
function expectedItem(id: string, ownerGrant: boolean, revision = 1, frozen = false) {
  return {
    id,
    revision,
    revealLocal: '2026-12-01T08:00:00',
    mediaType: 'photo',
    status: 'ready',
    photoHash: base64Url(bytes(32, 1)),
    thumbnailHash: base64Url(bytes(32, 2)),
    ownerGrant: ownerGrant
      ? { wrappedKey: base64Url(bytes(80, 3)), signature: base64Url(bytes(64, 4)) }
      : null,
    frozen,
  };
}

/** Lecture réussie et vide des cases (`calendar_item_slots`). */
const NO_SLOTS = { 'rpc:calendar_item_slots': { data: [], error: null } } as const;

/** Résultat simulé d'une requête PostgREST. */
interface QueryResult {
  readonly data?: unknown;
  readonly error: { code: string; message: string; hint?: string | undefined } | null;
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
  // RPC de lecture (`calendar_item_slots`) : enregistrée comme une lecture
  // `rpc:<nom>`, ses arguments dans `columns` ; résultat réglé sous ce nom.
  const rpc = (name: string, args: Record<string, unknown>) => {
    const table = `rpc:${name}`;
    reads.push({ table, columns: JSON.stringify(args), filters: [] });
    return Promise.resolve(results[table] ?? { data: null, error: dbError('XX000') });
  };
  return { client: { from, rpc } as unknown as LueurSupabaseClient, reads };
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

/** Réglages du faux stockage. */
interface StorageSettings {
  uploadError?: unknown;
  listResult?: { data: readonly { name: string }[] | null; error: unknown };
  removeError?: unknown;
  /** `list` lève (réseau coupé). */
  listThrows?: boolean;
}

/**
 * Faux client service_role côté stockage : enregistre les appels.
 *
 * @param settings - Réponses du stockage.
 * @returns Le client et le journal.
 */
function fakeStorageClient(settings: StorageSettings = {}) {
  const calls: { bucket: string; method: string; args: unknown[] }[] = [];
  const from = (bucket: string) => ({
    upload: (...args: unknown[]) => {
      calls.push({ bucket, method: 'upload', args });
      return Promise.resolve({ data: null, error: settings.uploadError ?? null });
    },
    list: (...args: unknown[]) => {
      calls.push({ bucket, method: 'list', args });
      if (settings.listThrows === true) {
        return Promise.reject(new Error(`réseau ${CALENDAR_ID}`));
      }
      return Promise.resolve(settings.listResult ?? { data: [], error: null });
    },
    remove: (...args: unknown[]) => {
      calls.push({ bucket, method: 'remove', args });
      return Promise.resolve({ data: null, error: settings.removeError ?? null });
    },
  });
  return { client: { storage: { from } } as unknown as LueurSupabaseClient, calls };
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

describe('createSupabaseItemDirectory.listOwned', () => {
  it('nomme ses colonnes, filtre sur le compte et le calendrier, borne les deux lectures', async () => {
    // Arrange
    const { client, reads } = fakeUserClient({
      items: { data: [], error: null },
      item_keys: { data: [], error: null },
      ...NO_SLOTS,
    });

    // Act
    await createSupabaseItemDirectory(client).listOwned(SESSION, CALENDAR_ID);

    // Assert
    expect(reads).toEqual([
      {
        table: 'items',
        columns: 'id, revision, reveal_local, media_type, status, photo_hash, thumbnail_hash',
        filters: [
          `calendar_id=${CALENDAR_ID}`,
          `sender_id=${SESSION.userId}`,
          'order reveal_local {"ascending":true}',
          'limit 250',
        ],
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
        table: 'rpc:calendar_item_slots',
        columns: JSON.stringify({ p_calendar_id: CALENDAR_ID }),
        filters: [],
      },
    ]);
  });

  it('joint ma propre clé à l’item de même révision, et laisse null sans clé', async () => {
    // Arrange
    const { client } = fakeUserClient({
      items: { data: [itemRow(ITEM_ID), itemRow(OTHER_ITEM_ID)], error: null },
      item_keys: { data: [keyRow(ITEM_ID)], error: null },
      ...NO_SLOTS,
    });

    // Act
    const items = await createSupabaseItemDirectory(client).listOwned(SESSION, CALENDAR_ID);

    // Assert
    expect(items).toEqual([expectedItem(ITEM_ID, true), expectedItem(OTHER_ITEM_ID, false)]);
    expect(technicalOutput()).toBe('');
  });

  it('lit le type de média de chaque ligne (photo ou vidéo)', async () => {
    // Arrange
    const { client } = fakeUserClient({
      items: {
        data: [itemRow(ITEM_ID), { ...itemRow(OTHER_ITEM_ID), media_type: 'video' }],
        error: null,
      },
      item_keys: { data: [], error: null },
      ...NO_SLOTS,
    });

    // Act
    const items = await createSupabaseItemDirectory(client).listOwned(SESSION, CALENDAR_ID);

    // Assert
    expect(items).toEqual([
      expectedItem(ITEM_ID, false),
      { ...expectedItem(OTHER_ITEM_ID, false), mediaType: 'video' },
    ]);
  });

  it('ignore une clé d’une autre révision que l’item', async () => {
    // Arrange : item en révision 2, clé restée en révision 1.
    const { client } = fakeUserClient({
      items: { data: [itemRow(ITEM_ID, 2)], error: null },
      item_keys: { data: [keyRow(ITEM_ID, 1)], error: null },
      ...NO_SLOTS,
    });

    // Act
    const items = await createSupabaseItemDirectory(client).listOwned(SESSION, CALENDAR_ID);

    // Assert
    expect(items).toEqual([expectedItem(ITEM_ID, false, 2)]);
  });

  it.each([
    ['clé enveloppée de 79 octets', { wrapped_key: bytea(bytes(79)) }],
    ['signature de 65 octets', { signature: bytea(bytes(65)) }],
    ['clé sans préfixe \\x', { wrapped_key: bytesToHex(bytes(80)) }],
    ['signature absente', { signature: null }],
  ])('ignore une clé de forme inattendue (%s)', async (_label, change) => {
    // Arrange
    const { client } = fakeUserClient({
      items: { data: [itemRow(ITEM_ID)], error: null },
      item_keys: { data: [{ ...keyRow(ITEM_ID), ...change }], error: null },
      ...NO_SLOTS,
    });

    // Act
    const items = await createSupabaseItemDirectory(client).listOwned(SESSION, CALENDAR_ID);

    // Assert : l'item reste, sans accès.
    expect(items).toEqual([expectedItem(ITEM_ID, false)]);
  });

  it.each([
    ['empreinte de photo de 31 octets', { photo_hash: bytea(bytes(31)) }],
    ['empreinte de miniature de 33 octets', { thumbnail_hash: bytea(bytes(33)) }],
    ['empreinte non hexadécimale', { photo_hash: `\\x${'zz'.repeat(32)}` }],
    ['empreinte absente', { photo_hash: null }],
    ['date avec fuseau', { reveal_local: '2026-12-01T08:00:00+00:00' }],
    ['date avec fraction', { reveal_local: '2026-12-01T08:00:00.5' }],
  ])('ignore un item de forme inattendue (%s), sans écarter les autres', async (_label, change) => {
    // Arrange
    const { client } = fakeUserClient({
      items: { data: [{ ...itemRow(ITEM_ID), ...change }, itemRow(OTHER_ITEM_ID)], error: null },
      item_keys: { data: [], error: null },
      ...NO_SLOTS,
    });

    // Act
    const items = await createSupabaseItemDirectory(client).listOwned(SESSION, CALENDAR_ID);

    // Assert
    expect(items).toEqual([expectedItem(OTHER_ITEM_ID, false)]);
  });

  it('marque figés les items prêts que calendar_item_slots dit ouverts, et eux seuls', async () => {
    // Arrange : ITEM_ID ouvert pour un destinataire ; OTHER_ITEM_ID fermé ;
    // un item en attente annoncé ouvert (forme impossible) reste modifiable.
    const PENDING_ID = '0190f0f0-0000-7000-8000-0000000000e3';
    const { client } = fakeUserClient({
      items: {
        data: [
          itemRow(ITEM_ID),
          itemRow(OTHER_ITEM_ID),
          { ...itemRow(PENDING_ID), status: 'pending' },
        ],
        error: null,
      },
      item_keys: { data: [], error: null },
      'rpc:calendar_item_slots': {
        data: [
          { item_id: ITEM_ID, is_open: true },
          { item_id: OTHER_ITEM_ID, is_open: false },
          { item_id: PENDING_ID, is_open: true },
        ],
        error: null,
      },
    });

    // Act
    const items = await createSupabaseItemDirectory(client).listOwned(SESSION, CALENDAR_ID);

    // Assert
    expect(items?.map((item) => [item.id, item.frozen])).toEqual([
      [ITEM_ID, true],
      [OTHER_ITEM_ID, false],
      [PENDING_ID, false],
    ]);
  });

  it.each(['items', 'item_keys', 'rpc:calendar_item_slots'])(
    'renvoie null avec un code technique fermé si la lecture de %s échoue',
    async (failing) => {
      // Arrange
      const ok = { data: [], error: null };
      const failed = { data: null, error: dbError('42501') };
      const { client } = fakeUserClient({
        items: failing === 'items' ? failed : ok,
        item_keys: failing === 'item_keys' ? failed : ok,
        'rpc:calendar_item_slots': failing === 'rpc:calendar_item_slots' ? failed : ok,
      });

      // Act
      const items = await createSupabaseItemDirectory(client).listOwned(SESSION, CALENDAR_ID);

      // Assert
      expect(items).toBeNull();
      expect(technicalEvents()).toEqual(['item_store_unavailable']);
      expect(technicalOutput()).not.toContain('bea@exemple.test');
      expect(technicalOutput()).not.toContain('détail interne');
    },
  );
});

describe('createSupabaseItemDirectory.readOwned', () => {
  it('lit l’item du compte, hors calendrier supprimé, avec ses tailles annoncées', async () => {
    // Arrange
    const { client, reads } = fakeUserClient({
      items: {
        data: {
          calendar_id: CALENDAR_ID,
          revision: 2,
          status: 'pending',
          media_type: 'video',
          photo_size: 1_041,
          thumbnail_size: 141,
          calendars: { deleted_at: null },
        },
        error: null,
      },
    });

    // Act
    const item = await createSupabaseItemDirectory(client).readOwned(SESSION, ITEM_ID);

    // Assert
    expect(item).toEqual({
      calendarId: CALENDAR_ID,
      revision: 2,
      status: 'pending',
      mediaType: 'video',
      photoSize: 1_041,
      thumbnailSize: 141,
    });
    expect(reads).toEqual([
      {
        table: 'items',
        columns:
          'calendar_id, revision, status, media_type, photo_size, thumbnail_size, calendars!inner(deleted_at)',
        filters: [
          `id=${ITEM_ID}`,
          `sender_id=${SESSION.userId}`,
          'calendars.deleted_at is null',
          'maybeSingle',
        ],
      },
    ]);
  });

  it('renvoie not_found pour un item absent, d’un autre compte ou d’un calendrier supprimé', async () => {
    // Arrange : la RLS et les filtres ne renvoient aucune ligne.
    const { client } = fakeUserClient({ items: { data: null, error: null } });

    // Act + Assert
    await expect(createSupabaseItemDirectory(client).readOwned(SESSION, ITEM_ID)).resolves.toBe(
      'not_found',
    );
  });

  it('renvoie null avec un code technique fermé si la base échoue', async () => {
    // Arrange
    const { client } = fakeUserClient({ items: { data: null, error: dbError('XX000') } });

    // Act
    const item = await createSupabaseItemDirectory(client).readOwned(SESSION, ITEM_ID);

    // Assert
    expect(item).toBeNull();
    expect(technicalEvents()).toEqual(['item_store_unavailable']);
    expect(technicalOutput()).not.toContain('détail interne');
  });
});

/** Champs d'une révision, décodés. */
const MEDIA: ItemMediaFields = {
  mediaType: 'photo',
  photoHash: bytes(32, 1),
  thumbnailHash: bytes(32, 2),
  photoSize: 1_041,
  thumbnailSize: 141,
};
/** Accès du propriétaire puis de Béa. */
const GRANTS: ItemGrantBytes[] = [
  { recipientId: SESSION.userId, wrappedKey: bytes(80, 3), signature: bytes(64, 4) },
  { recipientId: BEA, wrappedKey: bytes(80, 5), signature: bytes(64, 6) },
];
/** Tableaux parallèles attendus. */
const GRANT_ARRAYS = {
  p_key_recipient_ids: [SESSION.userId, BEA],
  p_wrapped_keys: [bytea(bytes(80, 3)), bytea(bytes(80, 5))],
  p_key_signatures: [bytea(bytes(64, 4)), bytea(bytes(64, 6))],
};

/** Les cinq écritures : nom, fonction RPC, appel, sens de 55000. */
const WRITES = [
  [
    'createItem',
    'create_item',
    (writer: ReturnType<typeof createSupabaseItemWriter>) =>
      writer.createItem(SESSION, CALENDAR_ID, ITEM_ID, '2026-12-01T08:00:00', MEDIA, GRANTS),
    'frozen',
  ],
  [
    'replaceItem',
    'replace_item_media',
    (writer: ReturnType<typeof createSupabaseItemWriter>) =>
      writer.replaceItem(SESSION, ITEM_ID, 2, MEDIA, GRANTS),
    'frozen',
  ],
  [
    'confirmUpload',
    'mark_item_uploaded',
    (writer: ReturnType<typeof createSupabaseItemWriter>) =>
      writer.confirmUpload(SESSION, ITEM_ID, 2),
    'incomplete',
  ],
  [
    'deleteItem',
    'delete_item',
    (writer: ReturnType<typeof createSupabaseItemWriter>) => writer.deleteItem(SESSION, ITEM_ID),
    'frozen',
  ],
  [
    'addItemKeys',
    'add_item_keys',
    (writer: ReturnType<typeof createSupabaseItemWriter>) =>
      writer.addItemKeys(SESSION, CALENDAR_ID, BEA, [
        { itemId: ITEM_ID, revision: 1, wrappedKey: bytes(80, 7), signature: bytes(64, 8) },
        { itemId: OTHER_ITEM_ID, revision: 3, wrappedKey: bytes(80, 9), signature: bytes(64, 10) },
      ]),
    'frozen',
  ],
] as const;

describe('createSupabaseItemWriter : paramètres RPC exacts', () => {
  it('createItem envoie identité, item, date, type photo, octets en \\x et accès parallèles', async () => {
    // Arrange
    const { client, calls } = fakeServiceClient({ error: null });

    // Act
    const result = await createSupabaseItemWriter(client).createItem(
      SESSION,
      CALENDAR_ID,
      ITEM_ID,
      '2026-12-01T08:00:00',
      MEDIA,
      GRANTS,
    );

    // Assert
    expect(result).toBe('done');
    expect(calls).toEqual([
      {
        name: 'create_item',
        args: {
          p_user_id: SESSION.userId,
          p_session_id: SESSION.sessionId,
          p_calendar_id: CALENDAR_ID,
          p_item_id: ITEM_ID,
          p_reveal_local: '2026-12-01T08:00:00',
          p_media_type: 'photo',
          p_photo_hash: bytea(bytes(32, 1)),
          p_thumbnail_hash: bytea(bytes(32, 2)),
          p_photo_size: 1_041,
          p_thumbnail_size: 141,
          ...GRANT_ARRAYS,
        },
      },
    ]);
  });

  it.each([
    ['createItem', 'create_item'],
    ['replaceItem', 'replace_item_media'],
  ] as const)('%s transmet le type video dans p_media_type (%s)', async (name, rpc) => {
    // Arrange
    const { client, calls } = fakeServiceClient({ error: null });
    const writer = createSupabaseItemWriter(client);
    const video: ItemMediaFields = { ...MEDIA, mediaType: 'video' };

    // Act
    await (name === 'createItem'
      ? writer.createItem(SESSION, CALENDAR_ID, ITEM_ID, '2026-12-01T08:00:00', video, GRANTS)
      : writer.replaceItem(SESSION, ITEM_ID, 2, video, GRANTS));

    // Assert
    expect(calls).toHaveLength(1);
    expect(calls[0]?.name).toBe(rpc);
    expect(calls[0]?.args).toMatchObject({ p_media_type: 'video' });
  });

  it('replaceItem envoie la révision, les octets et les accès parallèles', async () => {
    // Arrange
    const { client, calls } = fakeServiceClient({ error: null });

    // Act
    await createSupabaseItemWriter(client).replaceItem(SESSION, ITEM_ID, 2, MEDIA, GRANTS);

    // Assert
    expect(calls).toEqual([
      {
        name: 'replace_item_media',
        args: {
          p_user_id: SESSION.userId,
          p_session_id: SESSION.sessionId,
          p_item_id: ITEM_ID,
          p_revision: 2,
          p_media_type: 'photo',
          p_photo_hash: bytea(bytes(32, 1)),
          p_thumbnail_hash: bytea(bytes(32, 2)),
          p_photo_size: 1_041,
          p_thumbnail_size: 141,
          ...GRANT_ARRAYS,
        },
      },
    ]);
  });

  it('confirmUpload et deleteItem envoient identité, item et révision', async () => {
    // Arrange
    const { client, calls } = fakeServiceClient({ data: false, error: null });
    const writer = createSupabaseItemWriter(client);

    // Act : `false` (déjà prêt) reste un succès pour la confirmation.
    const confirmed = await writer.confirmUpload(SESSION, ITEM_ID, 2);
    await writer.deleteItem(SESSION, ITEM_ID);

    // Assert
    expect(confirmed).toBe('done');
    expect(calls).toEqual([
      {
        name: 'mark_item_uploaded',
        args: {
          p_user_id: SESSION.userId,
          p_session_id: SESSION.sessionId,
          p_item_id: ITEM_ID,
          p_revision: 2,
        },
      },
      {
        name: 'delete_item',
        args: { p_user_id: SESSION.userId, p_session_id: SESSION.sessionId, p_item_id: ITEM_ID },
      },
    ]);
  });

  it('addItemKeys envoie quatre tableaux parallèles dans l’ordre reçu', async () => {
    // Arrange
    const { client, calls } = fakeServiceClient({ error: null });

    // Act
    await WRITES[4][2](createSupabaseItemWriter(client));

    // Assert
    expect(calls).toEqual([
      {
        name: 'add_item_keys',
        args: {
          p_user_id: SESSION.userId,
          p_session_id: SESSION.sessionId,
          p_calendar_id: CALENDAR_ID,
          p_recipient_id: BEA,
          p_item_ids: [ITEM_ID, OTHER_ITEM_ID],
          p_item_revisions: [1, 3],
          p_wrapped_keys: [bytea(bytes(80, 7)), bytea(bytes(80, 9))],
          p_signatures: [bytea(bytes(64, 8)), bytea(bytes(64, 10))],
        },
      },
    ]);
  });
});

describe('createSupabaseItemWriter : codes de la base', () => {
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
    '%s traduit %s en %s, sans code technique',
    async (_n, code, expected, _r, run) => {
      // Arrange
      const { client } = fakeServiceClient({ error: dbError(code) });

      // Act
      const result = await run(createSupabaseItemWriter(client));

      // Assert
      expect(result).toBe(expected);
      expect(technicalOutput()).toBe('');
    },
  );

  it('createItem traduit 23514 avec le HINT du jour plein en day_full, sans le message', async () => {
    // Arrange : erreur levée par create_item (migration 20261208090000).
    const { client } = fakeServiceClient({
      error: { code: '23514', message: 'trop de photos ce jour-là', hint: DAY_FULL_DATABASE_HINT },
    });

    // Act
    const result = await WRITES[0][2](createSupabaseItemWriter(client));

    // Assert : issue fermée ; le texte de la base n'apparaît nulle part.
    expect(result).toBe('day_full');
    expect(technicalOutput()).toBe('');
  });

  it.each([
    ["trop d'items", undefined],
    ["trop d'envois", undefined],
    ['trop de photos ce jour-là', undefined],
    ['trop de photos ce jour-là', 'LUEUR_DAY_FULL'],
    ['trop de photos ce jour-là', 'lueur_day_full '],
  ])('createItem garde limit_reached pour 23514 « %s » (hint %s)', async (message, hint) => {
    // Arrange : plafond de 200, compteur item_upload, ou HINT absent ou inattendu :
    // seul le HINT exact compte, jamais le texte du message.
    const { client } = fakeServiceClient({ error: { code: '23514', message, hint } });

    // Act + Assert : comparaison stricte, échec vers le refus général.
    await expect(WRITES[0][2](createSupabaseItemWriter(client))).resolves.toBe('limit_reached');
  });

  it.each(WRITES.slice(1))(
    '%s (%s) ne renvoie jamais day_full, même avec le message du jour plein',
    async (_name, _rpc, run) => {
      // Arrange : seul create_item applique le plafond par jour.
      const { client } = fakeServiceClient({
        error: {
          code: '23514',
          message: 'trop de photos ce jour-là',
          hint: DAY_FULL_DATABASE_HINT,
        },
      });

      // Act + Assert
      await expect(run(createSupabaseItemWriter(client))).resolves.toBe('limit_reached');
    },
  );

  it.each(WRITES)('%s (%s) traduit 55000 en %s', async (_name, _rpc, run, expected) => {
    // Arrange
    const { client } = fakeServiceClient({ error: dbError('55000') });

    // Act + Assert
    await expect(run(createSupabaseItemWriter(client))).resolves.toBe(expected);
  });

  it.each(WRITES)(
    '%s traduit un code inconnu en failed, signalé sans détail',
    async (_name, _rpc, run) => {
      // Arrange
      const { client } = fakeServiceClient({ error: dbError('XX000') });

      // Act
      const result = await run(createSupabaseItemWriter(client));

      // Assert
      expect(result).toBe('failed');
      expect(technicalEvents()).toEqual(['item_store_unavailable']);
      expect(technicalOutput()).not.toContain('détail interne');
      expect(technicalOutput()).not.toContain(ITEM_ID);
    },
  );
});

describe('mediaObjectPath', () => {
  it('forme le chemin {calendrier}/{item}/{révision}/{rôle}', () => {
    expect(
      mediaObjectPath({
        calendarId: CALENDAR_ID,
        itemId: ITEM_ID,
        revision: 12,
        part: 'thumbnail',
      }),
    ).toBe(`${CALENDAR_ID}/${ITEM_ID}/12/thumbnail`);
  });
});

describe('createSupabaseMediaStore.upload', () => {
  const ADDRESS = { calendarId: CALENDAR_ID, itemId: ITEM_ID, revision: 2, part: 'photo' } as const;

  it('dépose sans jamais remplacer (upsert: false), en fichier opaque, dans le bucket privé', async () => {
    // Arrange
    const { client, calls } = fakeStorageClient();
    const envelope = bytes(1_041, 9);

    // Act
    const result = await createSupabaseMediaStore(client).upload(ADDRESS, envelope);

    // Assert
    expect(result).toBe('stored');
    expect(calls).toEqual([
      {
        bucket: ITEM_MEDIA_BUCKET,
        method: 'upload',
        args: [
          `${CALENDAR_ID}/${ITEM_ID}/2/photo`,
          envelope,
          { contentType: 'application/octet-stream', upsert: false },
        ],
      },
    ]);
    expect(ITEM_MEDIA_BUCKET).toBe('item-media');
  });

  it.each([
    ['409 en texte', '409'],
    ['409 en nombre', 409],
  ])('renvoie exists pour un fichier déjà présent (%s), sans code technique', async (_l, code) => {
    // Arrange
    const { client } = fakeStorageClient({
      uploadError: { statusCode: code, message: 'The resource already exists' },
    });

    // Act + Assert
    await expect(createSupabaseMediaStore(client).upload(ADDRESS, bytes(10))).resolves.toBe(
      'exists',
    );
    expect(technicalOutput()).toBe('');
  });

  it.each([
    ['500', { statusCode: '500', message: `panne ${ITEM_ID}` }],
    ['413', { statusCode: 413, message: 'trop gros' }],
    ['sans statut', { message: 'réseau' }],
  ])(
    'renvoie failed avec un code technique anonyme pour une autre erreur (%s)',
    async (_l, err) => {
      // Arrange
      const { client } = fakeStorageClient({ uploadError: err });

      // Act
      const result = await createSupabaseMediaStore(client).upload(ADDRESS, bytes(10));

      // Assert
      expect(result).toBe('failed');
      expect(technicalEvents()).toEqual(['media_upload_failed']);
      expect(technicalOutput()).not.toContain(ITEM_ID);
    },
  );
});

describe('createSupabaseMediaStore.purge (N1)', () => {
  const PREFIX = `${CALENDAR_ID}/${ITEM_ID}`;

  /**
   * Chemins supprimés pendant le test.
   *
   * @param calls - Journal du faux stockage.
   * @returns Les chemins passés à `remove`.
   */
  function removed(calls: ReturnType<typeof fakeStorageClient>['calls']): unknown[] {
    return calls.filter((call) => call.method === 'remove').flatMap((call) => call.args);
  }

  it('ne supprime que les révisions strictement inférieures à celle gardée', async () => {
    // Arrange : révisions 1, 2, 3 (gardée), 4 (plus récente, autre onglet), et des noms parasites.
    const { client, calls } = fakeStorageClient({
      listResult: {
        data: ['1', '2', '3', '4', 'photo', '01', '.emptyFolderPlaceholder'].map((name) => ({
          name,
        })),
        error: null,
      },
    });

    // Act
    await createSupabaseMediaStore(client).purge(CALENDAR_ID, ITEM_ID, 3);

    // Assert
    expect(calls[0]).toEqual({
      bucket: ITEM_MEDIA_BUCKET,
      method: 'list',
      args: [PREFIX, { limit: 100 }],
    });
    expect(removed(calls)).toEqual([
      [`${PREFIX}/1/photo`, `${PREFIX}/1/thumbnail`, `${PREFIX}/2/photo`, `${PREFIX}/2/thumbnail`],
    ]);
    expect(technicalOutput()).toBe('');
  });

  it('supprime toutes les révisions quand rien n’est gardé (retrait)', async () => {
    // Arrange
    const { client, calls } = fakeStorageClient({
      listResult: { data: [{ name: '1' }, { name: '7' }, { name: 'x' }], error: null },
    });

    // Act
    await createSupabaseMediaStore(client).purge(CALENDAR_ID, ITEM_ID, null);

    // Assert
    expect(removed(calls)).toEqual([
      [`${PREFIX}/1/photo`, `${PREFIX}/1/thumbnail`, `${PREFIX}/7/photo`, `${PREFIX}/7/thumbnail`],
    ]);
  });

  it('n’appelle pas remove quand il n’y a rien à supprimer', async () => {
    // Arrange
    const { client, calls } = fakeStorageClient({
      listResult: { data: [{ name: '2' }, { name: '3' }], error: null },
    });

    // Act
    await createSupabaseMediaStore(client).purge(CALENDAR_ID, ITEM_ID, 2);

    // Assert
    expect(removed(calls)).toEqual([]);
  });

  it.each([
    ['la liste échoue', { listResult: { data: null, error: { message: `liste ${ITEM_ID}` } } }],
    [
      'la suppression échoue',
      {
        listResult: { data: [{ name: '1' }], error: null },
        removeError: { message: `suppression ${ITEM_ID}` },
      },
    ],
    ['le stockage lève', { listThrows: true }],
  ] as const)(
    'signale un code technique anonyme, sans lever, quand %s',
    async (_label, settings) => {
      // Arrange
      const { client } = fakeStorageClient(settings);

      // Act + Assert
      await expect(
        createSupabaseMediaStore(client).purge(CALENDAR_ID, ITEM_ID, 2),
      ).resolves.toBeUndefined();
      expect(technicalEvents()).toEqual(['media_purge_failed']);
      expect(technicalOutput()).not.toContain(ITEM_ID);
      expect(technicalOutput()).not.toContain(CALENDAR_ID);
    },
  );
});
