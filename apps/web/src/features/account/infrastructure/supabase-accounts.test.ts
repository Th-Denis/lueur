/**
 * Tests de l'adaptateur Supabase de la suppression du compte (ADR 0049), avec
 * un faux client Supabase (aucune base).
 *
 * Règles protégées :
 * - appel de la seule fonction `delete_own_account`, SANS argument : la base
 *   lit l'identité dans le JWT, le serveur ne lui transmet aucun
 *   identifiant (ADR 0008, 0012) ;
 * - réponses reconnues : `deleted` et `reauthentication_required` renvoyées
 *   telles quelles, sans événement technique ;
 * - erreur `42501` (pas de compte, ou appareil non vérifié) → `refused`,
 *   sans événement technique ;
 * - toute autre erreur → `failed` et événement fermé
 *   `account_deletion_failed` ;
 * - réponse inattendue (autre texte, `null`, objet, casse différente) →
 *   `failed` et même événement (refus fermé) ;
 * - aucune donnée sensible dans le journal technique : ni message ni détail
 *   de la base, ni la réponse brute (règle 5).
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import { TEST_SESSION } from '../../auth/application/test-doubles';
import { createSupabaseAccountRemover } from './supabase-accounts';

/** Résultat simulé d'un appel RPC PostgREST. */
interface RpcResult {
  readonly data: unknown;
  readonly error: { code: string; message: string; details: string; hint: string } | null;
}

/** Erreur de base factice dont le contenu ne doit jamais sortir. */
const dbError = (code: string) => ({
  code,
  message: `détail interne ${code}`,
  details: 'alice@exemple.test',
  hint: 'indice interne',
});

/**
 * Faux client utilisateur : enregistre les appels RPC et renvoie le résultat
 * réglé.
 *
 * @param result - Réponse de la fausse base.
 * @returns Le client et l'espion de `rpc`.
 */
function fakeUserClient(result: RpcResult) {
  const rpc = vi.fn<(name: string) => Promise<RpcResult>>(() => Promise.resolve(result));
  return { client: { rpc } as unknown as LueurSupabaseClient, rpc };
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
  return output
    .flatMap((spy) => spy.mock.calls.map((call) => call.map(String).join(' ')))
    .join('\n');
}

/**
 * Codes techniques écrits.
 *
 * @returns Les événements, dans l'ordre.
 */
function technicalEvents(): string[] {
  return output.flatMap((spy) =>
    spy.mock.calls.map((call) => (JSON.parse(String(call[0])) as { event: string }).event),
  );
}

describe('createSupabaseAccountRemover.deleteOwnAccount', () => {
  it('appelle delete_own_account sans aucun argument (identité lue par la base dans le JWT)', async () => {
    // Arrange
    const { client, rpc } = fakeUserClient({ data: 'deleted', error: null });

    // Act
    await createSupabaseAccountRemover(client).deleteOwnAccount();

    // Assert
    expect(rpc).toHaveBeenCalledExactlyOnceWith('delete_own_account');
  });

  it.each(['deleted', 'reauthentication_required'] as const)(
    'renvoie la réponse %s de la base, sans événement technique',
    async (response) => {
      // Arrange
      const { client } = fakeUserClient({ data: response, error: null });

      // Act
      const result = await createSupabaseAccountRemover(client).deleteOwnAccount();

      // Assert
      expect(result).toBe(response);
      expect(technicalEvents()).toEqual([]);
    },
  );

  it('erreur 42501 (appareil non vérifié ou pas de compte) : refused, sans événement technique', async () => {
    // Arrange
    const { client } = fakeUserClient({ data: null, error: dbError('42501') });

    // Act
    const result = await createSupabaseAccountRemover(client).deleteOwnAccount();

    // Assert
    expect(result).toBe('refused');
    expect(technicalEvents()).toEqual([]);
  });

  it.each(['XX000', '57014', 'PGRST301', '23503'])(
    'autre erreur (%s) : failed et code fermé, sans le contenu de l’erreur',
    async (code) => {
      // Arrange
      const { client } = fakeUserClient({ data: null, error: dbError(code) });

      // Act
      const result = await createSupabaseAccountRemover(client).deleteOwnAccount();

      // Assert
      expect(result).toBe('failed');
      expect(technicalEvents()).toEqual(['account_deletion_failed']);
      expect(technicalOutput()).not.toContain('détail interne');
      expect(technicalOutput()).not.toContain('alice@exemple.test');
      expect(technicalOutput()).not.toContain('indice interne');
    },
  );

  it.each([
    ['texte inconnu', 'supprimé-avec-secret-interne'],
    ['casse différente', 'DELETED'],
    ['null', null],
    ['objet', { outcome: 'deleted' }],
    ['booléen', true],
  ])(
    'réponse inattendue (%s) : failed et code fermé, sans la réponse brute',
    async (_label, data) => {
      // Arrange
      const { client } = fakeUserClient({ data, error: null });

      // Act
      const result = await createSupabaseAccountRemover(client).deleteOwnAccount();

      // Assert
      expect(result).toBe('failed');
      expect(technicalEvents()).toEqual(['account_deletion_failed']);
      expect(technicalOutput()).not.toContain('secret-interne');
    },
  );
});

/**
 * Client simulé pour la lecture de l'appareil courant : enregistre la chaîne
 * de filtres et renvoie le résultat réglé.
 *
 * @param result - Lignes ou erreur renvoyées.
 * @returns Le client et le journal des filtres appliqués.
 */
function fakeDeviceClient(result: { data: unknown[] | null; error: RpcResult['error'] }) {
  const filters: string[] = [];
  const builder: Record<string, unknown> = {};
  for (const method of ['select', 'eq', 'is', 'not']) {
    builder[method] = (...args: unknown[]) => {
      filters.push(`${method}(${args.map(String).join(',')})`);
      return builder;
    };
  }
  builder['limit'] = () => Promise.resolve(result);
  const from = vi.fn((table: string) => {
    filters.push(`from(${table})`);
    return builder;
  });
  return { client: { from } as unknown as LueurSupabaseClient, filters };
}

/** Session de test (identifiants factices des doublures). */
const SESSION = TEST_SESSION;

describe('createSupabaseAccountRemover : currentDeviceIsVerified (relecture N4)', () => {
  it('filtre l’appareil de la session, actif et vérifié, du compte de la session', async () => {
    // Arrange
    const { client, filters } = fakeDeviceClient({ data: [{ id: 'd' }], error: null });

    // Act
    const result = await createSupabaseAccountRemover(client).currentDeviceIsVerified(SESSION);

    // Assert
    expect(result).toBe(true);
    expect(filters).toEqual([
      'from(devices)',
      'select(id)',
      `eq(user_id,${SESSION.userId})`,
      `eq(session_id,${SESSION.sessionId})`,
      'is(revoked_at,null)',
      'not(verified_at,is,null)',
    ]);
  });

  it('aucune ligne vérifiée : false', async () => {
    // Arrange
    const { client } = fakeDeviceClient({ data: [], error: null });

    // Act
    const result = await createSupabaseAccountRemover(client).currentDeviceIsVerified(SESSION);

    // Assert
    expect(result).toBe(false);
    expect(technicalEvents()).toEqual([]);
  });

  it('erreur de lecture : null et code fermé, sans le détail de la base', async () => {
    // Arrange
    const { client } = fakeDeviceClient({ data: null, error: dbError('XX000') });

    // Act
    const result = await createSupabaseAccountRemover(client).currentDeviceIsVerified(SESSION);

    // Assert
    expect(result).toBeNull();
    expect(technicalEvents()).toEqual(['device_store_unavailable']);
    expect(technicalOutput()).not.toContain('alice@exemple.test');
  });
});
