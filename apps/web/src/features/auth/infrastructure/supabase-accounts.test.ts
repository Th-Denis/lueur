/**
 * Tests des adaptateurs du profil, de l'appareil et du pseudo, avec un faux
 * client Supabase (aucune base).
 *
 * Règles protégées :
 * - une session = un appareil : pas de seconde ligne si la session en a déjà
 *   une ; appareil enregistré en `web` pour la session vérifiée ;
 * - `23514` à l'insertion d'un appareil = plafond atteint (et non une panne) ;
 * - `set_pseudo` : identité tirée de la session ; `23505` (pris OU gelé) donne
 *   un seul résultat ; `23514` et `42501` sont des refus ; tout autre code est
 *   une panne signalée sans détail (règle 5).
 * Les tests d'accès réels (RLS) sont en pgTAP et en e2e.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import type { VerifiedSession } from '../application/ports';
import { createSupabaseAccountRepository, createSupabasePseudoRegistry } from './supabase-accounts';

/** Résultat simulé d'une requête PostgREST. */
interface QueryResult {
  readonly data?: unknown;
  readonly error: { code: string; message: string } | null;
}

/** Résultats simulés, par opération. */
interface FakeResults {
  profileUpsert: QueryResult;
  deviceSelect: QueryResult;
  deviceInsert: QueryResult;
  pseudoSelect: QueryResult;
}

/** Session de test. */
const SESSION: VerifiedSession = {
  userId: '0190f0f0-0000-7000-8000-000000000001',
  sessionId: '0190f0f0-0000-7000-8000-0000000000aa',
  authenticationMethods: [],
  assuranceLevel: 'aal1',
};

/** Erreur de base factice dont le message ne doit jamais sortir. */
const dbError = (code: string) => ({ code, message: `détail interne ${code}` });

/**
 * Faux client utilisateur : enregistre les opérations et renvoie les résultats réglés.
 *
 * @param results - Résultats à renvoyer.
 * @returns Le client et le journal des opérations.
 */
function fakeUserClient(results: FakeResults) {
  const operations: { table: string; op: string; args: unknown[] }[] = [];
  const from = (table: string) => ({
    upsert: (...args: unknown[]) => {
      operations.push({ table, op: 'upsert', args });
      return Promise.resolve(results.profileUpsert);
    },
    insert: (...args: unknown[]) => {
      operations.push({ table, op: 'insert', args });
      return Promise.resolve(results.deviceInsert);
    },
    select: (columns: string) => ({
      eq: (column: string, value: unknown) => ({
        maybeSingle: () => {
          operations.push({ table, op: 'select', args: [columns, column, value] });
          return Promise.resolve(table === 'devices' ? results.deviceSelect : results.pseudoSelect);
        },
      }),
    }),
  });
  return { client: { from } as unknown as LueurSupabaseClient, operations };
}

let results: FakeResults;
let errorOutput: MockInstance<typeof console.error>;

beforeEach(() => {
  results = {
    profileUpsert: { error: null },
    deviceSelect: { data: null, error: null },
    deviceInsert: { error: null },
    pseudoSelect: { data: { pseudo: 'alice' }, error: null },
  };
  errorOutput = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('setUpSession', () => {
  /**
   * Lance la mise en place avec le faux client.
   *
   * @returns Le résultat et les opérations effectuées.
   */
  async function setUp() {
    const { client, operations } = fakeUserClient(results);
    const result = await createSupabaseAccountRepository(client).setUpSession({
      session: SESSION,
      timezone: 'Pacific/Kiritimati',
      deviceName: 'Firefox sur Linux',
    });
    return { result, operations };
  }

  it('crée le profil sans écraser un profil existant, puis l’appareil web de la session', async () => {
    // Act
    const { result, operations } = await setUp();

    // Assert
    expect(result).toBe('ready');
    expect(operations).toEqual([
      {
        table: 'profiles',
        op: 'upsert',
        args: [
          { user_id: SESSION.userId, timezone: 'Pacific/Kiritimati' },
          { onConflict: 'user_id', ignoreDuplicates: true },
        ],
      },
      { table: 'devices', op: 'select', args: ['id', 'session_id', SESSION.sessionId] },
      {
        table: 'devices',
        op: 'insert',
        args: [
          {
            user_id: SESSION.userId,
            name: 'Firefox sur Linux',
            platform: 'web',
            session_id: SESSION.sessionId,
          },
        ],
      },
    ]);
  });

  it('n’enregistre pas un second appareil pour une session qui en a déjà un', async () => {
    // Arrange
    results.deviceSelect = { data: { id: 'appareil' }, error: null };

    // Act
    const { result, operations } = await setUp();

    // Assert
    expect(result).toBe('ready');
    expect(operations.some((operation) => operation.op === 'insert')).toBe(false);
  });

  it('traduit 23514 à l’insertion de l’appareil en plafond atteint, sans le signaler comme panne', async () => {
    // Arrange
    results.deviceInsert = { error: dbError('23514') };

    // Act
    const { result } = await setUp();

    // Assert
    expect(result).toBe('device_limit_reached');
    expect(errorOutput).not.toHaveBeenCalled();
  });

  it.each([
    ['profileUpsert', '42501'],
    ['deviceSelect', '42501'],
    ['deviceInsert', '23505'],
    ['deviceInsert', '23503'],
  ] as const)(
    'traduit une erreur de %s (%s) en échec signalé sans détail',
    async (operation, code) => {
      // Arrange
      results[operation] = { error: dbError(code) };

      // Act
      const { result } = await setUp();

      // Assert
      expect(result).toBe('failed');
      const line = String(errorOutput.mock.calls[0]?.[0]);
      expect(JSON.parse(line)).toMatchObject({ event: 'account_setup_failed' });
      expect(line).not.toContain('détail interne');
    },
  );

  it('s’arrête dès l’échec du profil, sans toucher aux appareils', async () => {
    // Arrange
    results.profileUpsert = { error: dbError('23514') };

    // Act
    const { operations } = await setUp();

    // Assert
    expect(operations.map((operation) => operation.table)).toEqual(['profiles']);
  });
});

describe('getPseudo', () => {
  it('lit le pseudo du compte demandé', async () => {
    // Arrange
    const { client, operations } = fakeUserClient(results);

    // Act
    const pseudo = await createSupabaseAccountRepository(client).getPseudo(SESSION.userId);

    // Assert
    expect(pseudo).toBe('alice');
    expect(operations).toEqual([
      { table: 'profiles', op: 'select', args: ['pseudo', 'user_id', SESSION.userId] },
    ]);
  });

  it.each<[QueryResult, string]>([
    [{ data: null, error: null }, 'aucun profil'],
    [{ data: { pseudo: null }, error: null }, 'pseudo non choisi'],
    [{ data: null, error: dbError('42501') }, 'erreur'],
  ])('renvoie null (%o : %s)', async (pseudoSelect) => {
    // Arrange
    results.pseudoSelect = pseudoSelect;
    const { client } = fakeUserClient(results);

    // Act + Assert
    await expect(createSupabaseAccountRepository(client).getPseudo(SESSION.userId)).resolves.toBe(
      null,
    );
  });
});

describe('createSupabasePseudoRegistry', () => {
  /**
   * Faux client service_role pour `set_pseudo`.
   *
   * @param error - Erreur à renvoyer.
   * @returns Le client et l'espion de `rpc`.
   */
  function fakeServiceClient(error: { code: string; message: string } | null) {
    const rpc = vi.fn<(name: string, args: Record<string, unknown>) => Promise<QueryResult>>(() =>
      Promise.resolve({ data: null, error }),
    );
    return { client: { rpc } as unknown as LueurSupabaseClient, rpc };
  }

  it('appelle set_pseudo avec l’identité et la session vérifiées', async () => {
    // Arrange
    const { client, rpc } = fakeServiceClient(null);

    // Act
    const result = await createSupabasePseudoRegistry(client).setPseudo(SESSION, 'alice');

    // Assert
    expect(result).toBe('set');
    expect(rpc).toHaveBeenCalledExactlyOnceWith('set_pseudo', {
      p_user_id: SESSION.userId,
      p_pseudo: 'alice',
      p_session_id: SESSION.sessionId,
    });
  });

  it.each([
    ['23505', 'unavailable'],
    ['23514', 'rejected'],
    ['42501', 'rejected'],
  ] as const)('traduit %s en %s, sans signaler de panne', async (code, expected) => {
    // Arrange
    const { client } = fakeServiceClient(dbError(code));

    // Act
    const result = await createSupabasePseudoRegistry(client).setPseudo(SESSION, 'alice');

    // Assert
    expect(result).toBe(expected);
    expect(errorOutput).not.toHaveBeenCalled();
  });

  it.each(['P0002', '22023', '08006', ''])(
    'traduit un autre code (%j) en panne signalée sans détail',
    async (code) => {
      // Arrange
      const { client } = fakeServiceClient(dbError(code));

      // Act
      const result = await createSupabasePseudoRegistry(client).setPseudo(SESSION, 'alice');

      // Assert
      expect(result).toBe('failed');
      expect(String(errorOutput.mock.calls[0]?.[0])).not.toContain('détail interne');
    },
  );
});
