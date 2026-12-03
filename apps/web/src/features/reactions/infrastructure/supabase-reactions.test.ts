/**
 * Tests de l'adaptateur Supabase des réactions (ADR 0036), avec de faux
 * clients (aucune base).
 *
 * Règles protégées :
 * - écritures (service_role) : paramètres RPC EXACTS de
 *   `set_item_reaction` et `delete_item_reaction` ; compte et session tirés
 *   de la session vérifiée ; octets en `\x` hexadécimal ; jamais d'appel au
 *   client utilisateur ;
 * - traduction des SQLSTATE : 42501 → `forbidden`, P0002 → `not_found`,
 *   40001 → `stale`, 22023 → `invalid_input`, tout autre code → `failed`
 *   avec l'événement technique `reaction_store_unavailable`, SANS le message
 *   de la base (règle 5) ; le retrait (tombe signée : `p_revision`,
 *   `p_author_signature`) traduit les codes exactement comme l'écriture ;
 * - lectures (client utilisateur, RLS) : colonnes NOMMÉES, filtrées sur le
 *   compte de la session (auteur pour `readMine`, expéditeur pour
 *   `listForSender`) et sur l'item ou le calendrier ; lecture du calendrier
 *   bornée ; chaque ligne revalidée (UUID, révision entière ≥ 1, tailles
 *   exactes 2 096 / 2 096 / 64) ; une tombe (DEUX scellés null, signature
 *   de 64 octets) est rendue avec ses scellés à `null` ; un seul scellé null
 *   est une ligne mal formée ; ligne mal formée écartée de la liste, et
 *   `null` (indisponible, jamais `none`) pour `readMine` ; erreur → `null`
 *   et événement technique.
 */
import { bytesToHex } from '@lueur/core';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import type { VerifiedSession } from '../../auth/application/ports';
import { createSupabaseReactionStore } from './supabase-reactions';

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
const BEA = '0190f0f0-0000-7000-8000-0000000000c2';
/** Colonnes attendues, toujours nommées. */
const COLUMNS =
  'item_id, author_id, revision, sealed_for_sender, sealed_for_author, author_signature';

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
 * Ligne valide de `public.item_reactions`.
 *
 * @param authorId - Auteur.
 * @param overrides - Colonnes à remplacer.
 * @returns La ligne.
 */
function row(authorId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    item_id: ITEM_ID,
    author_id: authorId,
    revision: 2,
    sealed_for_sender: bytea(bytes(2096, 1)),
    sealed_for_author: bytea(bytes(2096, 2)),
    author_signature: bytea(bytes(64, 3)),
    ...overrides,
  };
}

/**
 * Réaction attendue pour une ligne valide.
 *
 * @param authorId - Auteur.
 * @returns La réaction.
 */
function expected(authorId: string) {
  return {
    itemId: ITEM_ID,
    authorId,
    revision: 2,
    sealedForSender: base64Url(bytes(2096, 1)),
    sealedForAuthor: base64Url(bytes(2096, 2)),
    signature: base64Url(bytes(64, 3)),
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
 * Faux client utilisateur : enregistre les lectures. `limit` et
 * `maybeSingle` terminent la chaîne.
 *
 * @param result - Résultat de toute lecture.
 * @returns Le client et le journal.
 */
function fakeUserClient(result: QueryResult) {
  const reads: Read[] = [];
  const rpcCalls: string[] = [];
  const from = (table: string) => ({
    select: (columns: string) => {
      const read: Read = { table, columns, filters: [] };
      reads.push(read);
      const resolved = Promise.resolve(result);
      const chain: Record<string, unknown> = {
        eq: (column: string, value: unknown) => {
          read.filters.push(`${column}=${String(value)}`);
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
  const rpc = (name: string) => {
    rpcCalls.push(name);
    return Promise.resolve({ data: null, error: null });
  };
  return { client: { from, rpc } as unknown as LueurSupabaseClient, reads, rpcCalls };
}

/**
 * Faux client service_role : enregistre les appels RPC.
 *
 * @param result - Résultat de toute fonction.
 * @returns Le client et le journal.
 */
function fakeServiceClient(result: QueryResult = { error: null }) {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const rpc = (name: string, args: Record<string, unknown>) => {
    calls.push({ name, args });
    return Promise.resolve({ data: result.data ?? null, error: result.error });
  };
  const from = () => {
    throw new Error('le client service_role ne doit pas lire de table');
  };
  return { client: { rpc, from } as unknown as LueurSupabaseClient, calls };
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

/** Entrée validée de l'écriture (octets décodés par Zod). */
const WRITE_INPUT = {
  itemId: ITEM_ID,
  revision: 3,
  sealedForSender: bytes(2096, 4),
  sealedForAuthor: bytes(2096, 5),
  signature: bytes(64, 6),
};

describe('createSupabaseReactionStore.write', () => {
  it('appelle set_item_reaction avec les paramètres exacts, identité tirée de la session', async () => {
    // Arrange
    const user = fakeUserClient({ data: null, error: null });
    const service = fakeServiceClient();

    // Act
    const result = await createSupabaseReactionStore(user.client, service.client).write(
      SESSION,
      WRITE_INPUT,
    );

    // Assert
    expect(result).toBe('done');
    expect(service.calls).toEqual([
      {
        name: 'set_item_reaction',
        args: {
          p_user_id: SESSION.userId,
          p_session_id: SESSION.sessionId,
          p_item_id: ITEM_ID,
          p_revision: 3,
          p_sealed_for_sender: bytea(bytes(2096, 4)),
          p_sealed_for_author: bytea(bytes(2096, 5)),
          p_author_signature: bytea(bytes(64, 6)),
        },
      },
    ]);
    expect(user.reads).toEqual([]);
    expect(user.rpcCalls).toEqual([]);
  });

  it.each([
    ['42501', 'forbidden'],
    ['P0002', 'not_found'],
    ['40001', 'stale'],
    ['22023', 'invalid_input'],
  ])('traduit le SQLSTATE %s en %s, sans événement technique', async (code, expectedResult) => {
    // Arrange
    const service = fakeServiceClient({ error: dbError(code) });

    // Act
    const result = await createSupabaseReactionStore(
      fakeUserClient({ error: null }).client,
      service.client,
    ).write(SESSION, WRITE_INPUT);

    // Assert
    expect(result).toBe(expectedResult);
    expect(technicalEvents()).toEqual([]);
  });

  it.each(['XX000', '23505', '55000', ''])(
    'traduit tout autre code (%s) en failed, signalé sans le message de la base',
    async (code) => {
      // Arrange
      const service = fakeServiceClient({ error: dbError(code) });

      // Act
      const result = await createSupabaseReactionStore(
        fakeUserClient({ error: null }).client,
        service.client,
      ).write(SESSION, WRITE_INPUT);

      // Assert
      expect(result).toBe('failed');
      expect(technicalEvents()).toEqual(['reaction_store_unavailable']);
      expect(technicalOutput()).not.toContain('détail interne');
      expect(technicalOutput()).not.toContain('bea@exemple.test');
      expect(technicalOutput()).not.toContain(ITEM_ID);
      expect(technicalOutput()).not.toContain(SESSION.userId);
    },
  );
});

/** Entrée validée du retrait : tombe signée à la révision suivante. */
const REMOVE_INPUT = { itemId: ITEM_ID, revision: 4, signature: bytes(64, 7) };

describe('createSupabaseReactionStore.remove', () => {
  it('appelle delete_item_reaction avec les paramètres exacts, signature en hexadécimal', async () => {
    // Arrange
    const user = fakeUserClient({ error: null });
    const service = fakeServiceClient();

    // Act
    const result = await createSupabaseReactionStore(user.client, service.client).remove(
      SESSION,
      REMOVE_INPUT,
    );

    // Assert
    expect(result).toBe('done');
    expect(service.calls).toEqual([
      {
        name: 'delete_item_reaction',
        args: {
          p_user_id: SESSION.userId,
          p_session_id: SESSION.sessionId,
          p_item_id: ITEM_ID,
          p_revision: 4,
          p_author_signature: bytea(bytes(64, 7)),
        },
      },
    ]);
    expect(user.reads).toEqual([]);
  });

  it.each([
    ['42501', 'forbidden'],
    ['P0002', 'not_found'],
    ['40001', 'stale'],
    ['22023', 'invalid_input'],
  ])('traduit le SQLSTATE %s en %s, comme l’écriture', async (code, expectedResult) => {
    // Arrange
    const service = fakeServiceClient({ error: dbError(code) });

    // Act
    const result = await createSupabaseReactionStore(
      fakeUserClient({ error: null }).client,
      service.client,
    ).remove(SESSION, REMOVE_INPUT);

    // Assert
    expect(result).toBe(expectedResult);
    expect(technicalEvents()).toEqual([]);
  });

  it.each(['XX000', '23505'])(
    'traduit tout autre code (%s) en failed, signalé sans détail',
    async (code) => {
      // Arrange
      const service = fakeServiceClient({ error: dbError(code) });

      // Act
      const result = await createSupabaseReactionStore(
        fakeUserClient({ error: null }).client,
        service.client,
      ).remove(SESSION, REMOVE_INPUT);

      // Assert
      expect(result).toBe('failed');
      expect(technicalEvents()).toEqual(['reaction_store_unavailable']);
      expect(technicalOutput()).not.toContain('détail interne');
    },
  );
});

/** Tombe attendue (réaction retirée). */
function expectedTombstone(authorId: string) {
  return { ...expected(authorId), sealedForSender: null, sealedForAuthor: null };
}

/** Ligne de tombe : scellés absents, signature de retrait. */
function tombstoneRow(authorId: string): Record<string, unknown> {
  return row(authorId, { sealed_for_sender: null, sealed_for_author: null });
}

/** Lignes mal formées : chacune doit être écartée. */
const MALFORMED_ROWS: readonly [string, Record<string, unknown>][] = [
  ['item non UUID', { item_id: 'pas-un-uuid' }],
  ['item en majuscules', { item_id: ITEM_ID.toUpperCase() }],
  ['auteur absent', { author_id: null }],
  ['auteur non UUID', { author_id: 42 }],
  ['révision 0', { revision: 0 }],
  ['révision décimale', { revision: 1.5 }],
  ['révision en texte', { revision: '2' }],
  ['scellé expéditeur de 2 095 octets', { sealed_for_sender: bytea(bytes(2095)) }],
  ['scellé expéditeur de 2 097 octets', { sealed_for_sender: bytea(bytes(2097)) }],
  ['scellé auteur de 2 095 octets', { sealed_for_author: bytea(bytes(2095)) }],
  ['signature de 63 octets', { author_signature: bytea(bytes(63)) }],
  ['signature de 65 octets', { author_signature: bytea(bytes(65)) }],
  ['scellé sans préfixe \\x', { sealed_for_sender: bytesToHex(bytes(2096)) }],
  ['scellé hexadécimal invalide', { sealed_for_author: `\\x${'zz'.repeat(2096)}` }],
  ['signature null', { author_signature: null }],
  ['un seul scellé null (expéditeur)', { sealed_for_sender: null }],
  ['un seul scellé null (auteur)', { sealed_for_author: null }],
  [
    'tombe sans signature',
    { sealed_for_sender: null, sealed_for_author: null, author_signature: null },
  ],
  [
    'tombe à la signature de 63 octets',
    { sealed_for_sender: null, sealed_for_author: null, author_signature: bytea(bytes(63)) },
  ],
];

describe('createSupabaseReactionStore.readMine', () => {
  it('lit ma réaction : colonnes nommées, filtrée sur l’item et sur mon compte', async () => {
    // Arrange
    const user = fakeUserClient({ data: row(SESSION.userId), error: null });

    // Act
    const result = await createSupabaseReactionStore(
      user.client,
      fakeServiceClient().client,
    ).readMine(SESSION, ITEM_ID);

    // Assert
    expect(result).toEqual(expected(SESSION.userId));
    expect(user.reads).toEqual([
      {
        table: 'item_reactions',
        columns: COLUMNS,
        filters: [`item_id=${ITEM_ID}`, `author_id=${SESSION.userId}`, 'maybeSingle'],
      },
    ]);
  });

  it('rend none s’il n’y a pas de ligne', async () => {
    // Arrange
    const user = fakeUserClient({ data: null, error: null });

    // Act & Assert
    expect(
      await createSupabaseReactionStore(user.client, fakeServiceClient().client).readMine(
        SESSION,
        ITEM_ID,
      ),
    ).toBe('none');
  });

  it.each(MALFORMED_ROWS)(
    'rend null (indisponible, jamais « aucune ») pour une ligne mal formée (%s)',
    async (_label, overrides) => {
      // Arrange
      const user = fakeUserClient({ data: row(SESSION.userId, overrides), error: null });

      // Act
      const result = await createSupabaseReactionStore(
        user.client,
        fakeServiceClient().client,
      ).readMine(SESSION, ITEM_ID);

      // Assert : « aucune » ferait repartir le client à la révision 1.
      expect(result).toBeNull();
      expect(technicalEvents()).toEqual(['reaction_store_unavailable']);
    },
  );

  it('rend ma tombe (scellés null, révision et signature gardées)', async () => {
    // Arrange
    const user = fakeUserClient({ data: tombstoneRow(SESSION.userId), error: null });

    // Act & Assert
    expect(
      await createSupabaseReactionStore(user.client, fakeServiceClient().client).readMine(
        SESSION,
        ITEM_ID,
      ),
    ).toEqual(expectedTombstone(SESSION.userId));
  });

  it('rend null sur une erreur, signalée sans le message de la base', async () => {
    // Arrange
    const user = fakeUserClient({ data: null, error: dbError('XX000') });

    // Act
    const result = await createSupabaseReactionStore(
      user.client,
      fakeServiceClient().client,
    ).readMine(SESSION, ITEM_ID);

    // Assert
    expect(result).toBeNull();
    expect(technicalEvents()).toEqual(['reaction_store_unavailable']);
    expect(technicalOutput()).not.toContain('détail interne');
  });
});

describe('createSupabaseReactionStore.listForSender', () => {
  it('lit les réactions du calendrier : jointure sur l’item, filtres calendrier et expéditeur, bornée', async () => {
    // Arrange
    const user = fakeUserClient({ data: [row(BEA)], error: null });

    // Act
    const result = await createSupabaseReactionStore(
      user.client,
      fakeServiceClient().client,
    ).listForSender(SESSION, CALENDAR_ID);

    // Assert
    expect(result).toEqual([expected(BEA)]);
    expect(user.reads).toEqual([
      {
        table: 'item_reactions',
        columns: `${COLUMNS}, items!inner(calendar_id, sender_id)`,
        filters: [
          `items.calendar_id=${CALENDAR_ID}`,
          `items.sender_id=${SESSION.userId}`,
          'limit 6000',
        ],
      },
    ]);
  });

  it.each(MALFORMED_ROWS)(
    'écarte une ligne mal formée (%s) et garde les autres',
    async (_label, overrides) => {
      // Arrange
      const user = fakeUserClient({
        data: [row(BEA, overrides), row(SESSION.userId)],
        error: null,
      });

      // Act
      const result = await createSupabaseReactionStore(
        user.client,
        fakeServiceClient().client,
      ).listForSender(SESSION, CALENDAR_ID);

      // Assert
      expect(result).toEqual([expected(SESSION.userId)]);
    },
  );

  it('rend les tombes avec les réactions (l’expéditeur en a besoin contre le rejeu)', async () => {
    // Arrange
    const user = fakeUserClient({ data: [tombstoneRow(BEA), row(SESSION.userId)], error: null });

    // Act
    const result = await createSupabaseReactionStore(
      user.client,
      fakeServiceClient().client,
    ).listForSender(SESSION, CALENDAR_ID);

    // Assert
    expect(result).toEqual([expectedTombstone(BEA), expected(SESSION.userId)]);
  });

  it('rend null sur une erreur, signalée sans détail', async () => {
    // Arrange
    const user = fakeUserClient({ data: null, error: dbError('PGRST301') });

    // Act
    const result = await createSupabaseReactionStore(
      user.client,
      fakeServiceClient().client,
    ).listForSender(SESSION, CALENDAR_ID);

    // Assert
    expect(result).toBeNull();
    expect(technicalEvents()).toEqual(['reaction_store_unavailable']);
    expect(technicalOutput()).not.toContain('détail interne');
    expect(technicalOutput()).not.toContain(CALENDAR_ID);
  });
});
