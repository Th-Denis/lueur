/**
 * Tests du magasin des sauvegardes par passkey (ADR 0032, PR 2 et 3), avec un faux
 * client Supabase service_role (aucune base).
 *
 * Règles protégées :
 * - jeu actif : lecture filtrée sur le compte et `superseded_at` nul ; bytea
 *   relu depuis `\x…`, toute autre forme est une panne ;
 * - enregistrement : enveloppe transmise en bytea `\x…` (hexadécimal), avec
 *   le compte, la session et le jeu fournis par le cas d'usage ;
 * - traduction fermée des SQLSTATE : 42501 = refus, 40001 = jeu périmé,
 *   23514 AVEC le HINT `lueur_passkey_backup_limit` (comparaison stricte) =
 *   limite des 5 passkeys, 23514 sans ce HINT = limite de débit ; tout autre
 *   code = panne signalée par l'événement fermé `key_store_unavailable` ;
 * - retrait (migration 20261211090000, relecture 0032, N1) : un seul appel
 *   RPC, sans lecture préalable de la liste ; `removed` si et seulement si
 *   la base renvoie le booléen VRAI (comparaison stricte), sinon `absent` ;
 * - remise (PR 3) : P0002 = `not_found`, 23514 = `limit_reached` (compteur
 *   commun avec la phrase), tout autre code = panne ; enveloppe revalidée
 *   (une seule ligne, bytea `\x…`, exactement 169 octets), sinon panne ;
 * - liste : forme revalidée ligne à ligne (ligne douteuse écartée), jamais
 *   d'enveloppe dans la sortie, même si la base en renvoyait une ;
 * - aucun message de la base, aucune enveloppe ni aucun identifiant de
 *   passkey ou de compte dans le journal (règle 5).
 * Les tests d'accès réels (droits, compteurs) sont en pgTAP (044).
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import { createSupabasePasskeyStore, PASSKEY_LIMIT_DATABASE_HINT } from './supabase-passkeys';

/** Erreur PostgREST simulée. */
interface FakeError {
  readonly code: string;
  readonly message: string;
  readonly hint?: string | null;
}

/** Résultat simulé d'une requête PostgREST. */
interface QueryResult {
  readonly data?: unknown;
  readonly error: FakeError | null;
}

/** Compte de test. */
const USER_ID = '0190f0f0-0000-7000-8000-000000000001';
/** Session de test. */
const SESSION_ID = '0190f0f0-0000-7000-8000-0000000000aa';
/** Jeu de clés actif. */
const KEY_ID = '0190f0f0-0000-7000-8000-0000000000c1';
/** Identifiant de passkey de test. */
const CREDENTIAL_ID = 'AAECAwQFBgcICQoLDA0ODw';
/** Autre passkey du compte. */
const OTHER_CREDENTIAL_ID = 'ZZECAwQFBgcICQoLDA0ODw';
/** Enveloppe de test (169 octets 0xab). */
const ENVELOPE = new Uint8Array(169).fill(0xab);

/**
 * Erreur de base factice dont le message ne doit jamais sortir.
 *
 * @param code - SQLSTATE.
 * @param hint - HINT éventuel.
 * @returns L'erreur.
 */
function dbError(code: string, hint: string | null = null): FakeError {
  return { code, message: `détail interne ${code} ${CREDENTIAL_ID}`, hint };
}

/** Ligne de liste valide, telle que PostgREST la renvoie. */
const ROW = {
  credential_id: CREDENTIAL_ID,
  created_at: '2026-12-01T09:00:00+00:00',
  last_used_at: null,
  for_active_key_set: true,
};

/** Résultats simulés, par opération. */
interface FakeResults {
  keySelect: QueryResult;
  rpc: Record<string, QueryResult>;
}

/**
 * Faux client service_role : enregistre les lectures (avec filtres) et les
 * RPC, renvoie les résultats réglés.
 *
 * @param results - Résultats à renvoyer.
 * @returns Le client, les lectures et l'espion de `rpc`.
 */
function fakeServiceClient(results: FakeResults) {
  const reads: { table: string; columns: string; filters: string[] }[] = [];
  const rpc = vi.fn<(name: string, args: Record<string, unknown>) => Promise<QueryResult>>((name) =>
    Promise.resolve(results.rpc[name] ?? { data: null, error: null }),
  );
  const from = (table: string) => ({
    select: (columns: string) => {
      const filters: string[] = [];
      const builder = {
        eq: (column: string, value: unknown) => {
          filters.push(`${column}=${String(value)}`);
          return builder;
        },
        is: (column: string, value: unknown) => {
          filters.push(`${column} is ${String(value)}`);
          return builder;
        },
        maybeSingle: () => {
          reads.push({ table, columns, filters });
          return Promise.resolve(results.keySelect);
        },
      };
      return builder;
    },
  });
  return {
    // Fonctions par le client service_role ; le jeu de clés actif par le
    // client de l'utilisateur (RLS) : chacun n'a que ce qu'il doit servir.
    store: createSupabasePasskeyStore(
      { rpc } as unknown as LueurSupabaseClient,
      { from } as unknown as LueurSupabaseClient,
    ),
    reads,
    rpc,
  };
}

let results: FakeResults;
let errorOutput: MockInstance<typeof console.error>;
let warnOutput: MockInstance<typeof console.warn>;

beforeEach(() => {
  results = {
    keySelect: { data: { id: KEY_ID, sign_public_key: `\\x${'02'.repeat(32)}` }, error: null },
    rpc: {
      register_passkey_backup: { data: null, error: null },
      remove_passkey_backup: { data: null, error: null },
      list_passkey_backups: { data: [ROW], error: null },
    },
  };
  errorOutput = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  warnOutput = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * Tout ce qui a été écrit dans le journal technique.
 *
 * @returns Les lignes, concaténées.
 */
function journal(): string {
  return [...errorOutput.mock.calls, ...warnOutput.mock.calls]
    .map((call) => call.map(String).join(' '))
    .join('\n');
}

/**
 * Vérifie qu'une seule panne a été signalée, par l'événement fermé, sans
 * aucun détail de la base ni identifiant.
 */
function expectReportedWithoutDetail(): void {
  expect(errorOutput).toHaveBeenCalledOnce();
  const line = String(errorOutput.mock.calls[0]?.[0]);
  expect(JSON.parse(line)).toMatchObject({ level: 'error', event: 'key_store_unavailable' });
  expectJournalWithoutData();
}

/** Vérifie que le journal ne contient aucune donnée (règle 5). */
function expectJournalWithoutData(): void {
  const lines = journal();
  expect(lines).not.toContain('détail interne');
  expect(lines).not.toContain(CREDENTIAL_ID);
  expect(lines).not.toContain(USER_ID);
  expect(lines).not.toContain(SESSION_ID);
  expect(lines).not.toContain('abab');
}

describe('activeKeySet', () => {
  it('lit le jeu ACTIF du compte et relit sa clé de signature depuis \\x…', async () => {
    // Arrange
    const { store, reads } = fakeServiceClient(results);

    // Act
    const active = await store.activeKeySet(USER_ID);

    // Assert
    expect(active).toEqual({ id: KEY_ID, signingPublicKey: new Uint8Array(32).fill(2) });
    expect(reads).toEqual([
      {
        table: 'user_keys',
        columns: 'id, sign_public_key',
        filters: [`user_id=${USER_ID}`, 'superseded_at is null'],
      },
    ]);
    expect(errorOutput).not.toHaveBeenCalled();
  });

  it('renvoie null sans jeu actif, sans panne', async () => {
    // Arrange
    results.keySelect = { data: null, error: null };
    const { store } = fakeServiceClient(results);

    // Act + Assert
    await expect(store.activeKeySet(USER_ID)).resolves.toBeNull();
    expect(errorOutput).not.toHaveBeenCalled();
  });

  it('signale une panne de lecture sans détail de la base', async () => {
    // Arrange
    results.keySelect = { error: dbError('42501') };
    const { store } = fakeServiceClient(results);

    // Act + Assert
    await expect(store.activeKeySet(USER_ID)).resolves.toBe('failed');
    expectReportedWithoutDetail();
  });

  it.each([
    ['sans préfixe \\x', '02'.repeat(32)],
    ['nombre', 42],
    ['hexadécimal invalide', '\\xzz'],
  ])('traite une clé de forme inattendue (%s) comme une panne', async (_label, value) => {
    // Arrange
    results.keySelect = { data: { id: KEY_ID, sign_public_key: value }, error: null };
    const { store } = fakeServiceClient(results);

    // Act + Assert
    await expect(store.activeKeySet(USER_ID)).resolves.toBe('failed');
    expectReportedWithoutDetail();
  });
});

describe('register', () => {
  /**
   * Enregistre l'enveloppe de test.
   *
   * @returns Le résultat et l'espion de `rpc`.
   */
  async function register() {
    const { store, rpc } = fakeServiceClient(results);
    const result = await store.register(USER_ID, SESSION_ID, CREDENTIAL_ID, ENVELOPE, KEY_ID);
    return { result, rpc };
  }

  it('appelle register_passkey_backup avec l’enveloppe en bytea \\x…', async () => {
    // Act
    const { result, rpc } = await register();

    // Assert
    expect(result).toBe('ok');
    expect(rpc).toHaveBeenCalledExactlyOnceWith('register_passkey_backup', {
      p_user_id: USER_ID,
      p_session_id: SESSION_ID,
      p_credential_id: CREDENTIAL_ID,
      p_envelope: `\\x${'ab'.repeat(169)}`,
      p_user_key_id: KEY_ID,
    });
    expect(errorOutput).not.toHaveBeenCalled();
  });

  it.each([
    ['42501', null, 'forbidden'],
    ['40001', null, 'stale_keys'],
    ['23514', PASSKEY_LIMIT_DATABASE_HINT, 'limit_reached'],
    ['23514', null, 'throttled'],
    // Comparaison stricte du HINT : un HINT voisin n'est pas la limite.
    ['23514', `${PASSKEY_LIMIT_DATABASE_HINT}_x`, 'throttled'],
    ['23514', PASSKEY_LIMIT_DATABASE_HINT.toUpperCase(), 'throttled'],
  ] as const)('traduit %s (HINT %j) en %s, sans rien journaliser', async (code, hint, expected) => {
    // Arrange
    results.rpc['register_passkey_backup'] = { error: dbError(code, hint) };

    // Act
    const { result } = await register();

    // Assert
    expect(result).toBe(expected);
    expect(errorOutput).not.toHaveBeenCalled();
  });

  it.each(['22023', 'P0001', '57014', ''])(
    'traite le code %j comme une panne, signalée sans détail ni enveloppe',
    async (code) => {
      // Arrange
      results.rpc['register_passkey_backup'] = { error: dbError(code) };

      // Act
      const { result } = await register();

      // Assert
      expect(result).toBe('failed');
      expectReportedWithoutDetail();
    },
  );
});

describe('remove', () => {
  /**
   * Retire la passkey de test.
   *
   * @returns Le résultat et l'espion de `rpc`.
   */
  async function remove() {
    const { store, rpc } = fakeServiceClient(results);
    const result = await store.remove(USER_ID, SESSION_ID, CREDENTIAL_ID);
    return { result, rpc };
  }

  it('« removed » seulement si la base dit que CET appel a supprimé, sans lecture préalable (N1)', async () => {
    // Arrange : la fonction renvoie VRAI (une ligne supprimée par cet appel).
    results.rpc['remove_passkey_backup'] = { data: true, error: null };

    // Act
    const { result, rpc } = await remove();

    // Assert : un seul appel, celui du retrait, avec le compte et la session
    // fournis par le cas d'usage ; aucune liste lue avant.
    expect(result).toBe('removed');
    expect(rpc.mock.calls).toEqual([
      [
        'remove_passkey_backup',
        { p_user_id: USER_ID, p_session_id: SESSION_ID, p_credential_id: CREDENTIAL_ID },
      ],
    ]);
    expect(errorOutput).not.toHaveBeenCalled();
  });

  it.each([
    ['false (passkey inconnue, déjà retirée ou d’un autre compte)', false],
    ['null (ancienne fonction void)', null],
    // Comparaison stricte : seule la valeur booléenne VRAI déclenche l'email.
    ['le texte "true"', 'true'],
    ['le nombre 1', 1],
    ['le tableau [true]', [true]],
  ])('« absent » quand la base renvoie %s (aucun email en aval)', async (_label, data) => {
    // Arrange
    results.rpc['remove_passkey_backup'] = { data, error: null };

    // Act
    const { result } = await remove();

    // Assert
    expect(result).toBe('absent');
    expect(errorOutput).not.toHaveBeenCalled();
  });

  it('« absent » même si la liste du compte contient la passkey : la liste n’est plus juge', async () => {
    // Arrange : la liste dirait « présente » ; le retrait, lui, n'a rien supprimé.
    results.rpc['list_passkey_backups'] = { data: [ROW], error: null };
    results.rpc['remove_passkey_backup'] = { data: false, error: null };

    // Act
    const { result, rpc } = await remove();

    // Assert
    expect(result).toBe('absent');
    expect(rpc.mock.calls.map(([name]) => name)).toEqual(['remove_passkey_backup']);
  });

  it.each([
    ['42501', null, 'forbidden', false],
    ['23514', null, 'throttled', false],
    // Le retrait ne connaît ni jeu périmé ni limite de 5 : panne signalée.
    ['40001', null, 'failed', true],
    ['23514', PASSKEY_LIMIT_DATABASE_HINT, 'failed', true],
    ['22023', null, 'failed', true],
    ['XX000', null, 'failed', true],
  ] as const)(
    'retrait en erreur %s (HINT %j) : %s, journal sans donnée',
    async (code, hint, expected, reported) => {
      // Arrange : erreur, même si la base renvoyait (à tort) VRAI.
      results.rpc['remove_passkey_backup'] = { data: true, error: dbError(code, hint) };

      // Act
      const { result } = await remove();

      // Assert
      expect(result).toBe(expected);
      if (reported) {
        expectReportedWithoutDetail();
      } else {
        expect(errorOutput).not.toHaveBeenCalled();
      }
      expectJournalWithoutData();
    },
  );
});

describe('deliver', () => {
  /** Ligne renvoyée par deliver_passkey_backup (PostgREST : tableau). */
  const DELIVERED_ROW = { user_key_id: KEY_ID, envelope: `\\x${'ab'.repeat(169)}` };

  /**
   * Demande l'enveloppe de la passkey de test.
   *
   * @returns Le résultat et l'espion de `rpc`.
   */
  async function deliver() {
    const { store, rpc } = fakeServiceClient(results);
    const result = await store.deliver(USER_ID, SESSION_ID, CREDENTIAL_ID);
    return { result, rpc };
  }

  beforeEach(() => {
    results.rpc['deliver_passkey_backup'] = { data: [DELIVERED_ROW], error: null };
  });

  it('appelle deliver_passkey_backup pour le compte, la session et la passkey, et relit l’enveloppe', async () => {
    // Act
    const { result, rpc } = await deliver();

    // Assert
    expect(result).toEqual({ status: 'delivered', envelope: ENVELOPE });
    expect(rpc).toHaveBeenCalledExactlyOnceWith('deliver_passkey_backup', {
      p_user_id: USER_ID,
      p_session_id: SESSION_ID,
      p_credential_id: CREDENTIAL_ID,
    });
    expect(errorOutput).not.toHaveBeenCalled();
  });

  it.each([
    ['P0002', 'not_found'],
    ['23514', 'limit_reached'],
  ] as const)('traduit %s en %s, sans rien journaliser', async (code, status) => {
    // Arrange
    results.rpc['deliver_passkey_backup'] = { error: dbError(code) };

    // Act
    const { result } = await deliver();

    // Assert
    expect(result).toEqual({ status });
    expect(errorOutput).not.toHaveBeenCalled();
  });

  it.each(['42501', '22023', '40001', 'XX000', ''])(
    'traite le code %j comme une panne, signalée sans détail',
    async (code) => {
      // Arrange
      results.rpc['deliver_passkey_backup'] = { error: dbError(code) };

      // Act
      const { result } = await deliver();

      // Assert
      expect(result).toEqual({ status: 'failed' });
      expectReportedWithoutDetail();
    },
  );

  it.each([
    ['168 octets', [{ ...DELIVERED_ROW, envelope: `\\x${'ab'.repeat(168)}` }]],
    ['170 octets', [{ ...DELIVERED_ROW, envelope: `\\x${'ab'.repeat(170)}` }]],
    ['sans préfixe \\x', [{ ...DELIVERED_ROW, envelope: 'ab'.repeat(169) }]],
    ['hexadécimal invalide', [{ ...DELIVERED_ROW, envelope: `\\x${'zz'.repeat(169)}` }]],
    ['enveloppe non textuelle', [{ ...DELIVERED_ROW, envelope: 42 }]],
    ['sans enveloppe', [{ user_key_id: KEY_ID }]],
    ['ligne nulle', [null]],
    ['aucune ligne', []],
    ['deux lignes', [DELIVERED_ROW, DELIVERED_ROW]],
    ['objet au lieu d’un tableau', DELIVERED_ROW],
    ['null', null],
  ])(
    'refuse une réponse de forme inattendue (%s) : panne signalée, aucune enveloppe rendue',
    async (_label, data) => {
      // Arrange
      results.rpc['deliver_passkey_backup'] = { data, error: null };

      // Act
      const { result } = await deliver();

      // Assert
      expect(result).toEqual({ status: 'failed' });
      expectReportedWithoutDetail();
    },
  );
});

describe('list', () => {
  /**
   * Liste les passkeys.
   *
   * @returns Le résultat.
   */
  async function list() {
    const { store } = fakeServiceClient(results);
    return store.list(USER_ID, SESSION_ID);
  }

  it('relit chaque ligne en résumé, sans aucune enveloppe', async () => {
    // Arrange : la base renverrait (à tort) une enveloppe : elle ne sort pas.
    results.rpc['list_passkey_backups'] = {
      data: [
        ROW,
        {
          credential_id: OTHER_CREDENTIAL_ID,
          created_at: '2026-12-01T10:00:00+00:00',
          last_used_at: '2026-12-01T11:00:00+00:00',
          for_active_key_set: false,
          envelope: `\\x${'ab'.repeat(169)}`,
        },
      ],
      error: null,
    };

    // Act
    const passkeys = await list();

    // Assert
    expect(passkeys).toEqual([
      {
        credentialId: CREDENTIAL_ID,
        createdAt: '2026-12-01T09:00:00+00:00',
        lastUsedAt: null,
        forActiveKeySet: true,
      },
      {
        credentialId: OTHER_CREDENTIAL_ID,
        createdAt: '2026-12-01T10:00:00+00:00',
        lastUsedAt: '2026-12-01T11:00:00+00:00',
        forActiveKeySet: false,
      },
    ]);
    expect(JSON.stringify(passkeys)).not.toContain('abab');
  });

  it.each([
    ['nulle', null],
    ['texte', 'ligne'],
    ['sans credential_id', { ...ROW, credential_id: undefined }],
    ['credential_id non textuel', { ...ROW, credential_id: 12 }],
    ['created_at non textuel', { ...ROW, created_at: 3 }],
    ['for_active_key_set non booléen', { ...ROW, for_active_key_set: 'true' }],
  ])('écarte une ligne de forme inattendue (%s)', async (_label, row) => {
    // Arrange
    results.rpc['list_passkey_backups'] = { data: [row, ROW], error: null };

    // Act
    const passkeys = await list();

    // Assert
    expect(passkeys).toHaveLength(1);
  });

  it('lit une date de dernière remise non textuelle comme absente', async () => {
    // Arrange
    results.rpc['list_passkey_backups'] = { data: [{ ...ROW, last_used_at: 5 }], error: null };

    // Act + Assert
    await expect(list()).resolves.toEqual([expect.objectContaining({ lastUsedAt: null })]);
  });

  it('renvoie une liste vide si la base ne renvoie pas de tableau', async () => {
    // Arrange
    results.rpc['list_passkey_backups'] = { data: null, error: null };

    // Act + Assert
    await expect(list()).resolves.toEqual([]);
  });

  it('42501 : refus, sans rien journaliser', async () => {
    // Arrange
    results.rpc['list_passkey_backups'] = { error: dbError('42501') };

    // Act + Assert
    await expect(list()).resolves.toBe('forbidden');
    expect(errorOutput).not.toHaveBeenCalled();
  });

  it('autre code : panne signalée sans détail', async () => {
    // Arrange
    results.rpc['list_passkey_backups'] = { error: dbError('XX000') };

    // Act + Assert
    await expect(list()).resolves.toBe('failed');
    expectReportedWithoutDetail();
  });
});
