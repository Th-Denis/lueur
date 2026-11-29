/**
 * Tests de l'adaptateur d'administration de Supabase Auth (API admin,
 * service_role) avec un faux client : aucune requête réseau.
 *
 * Règles protégées :
 * - l'adresse vient de Supabase Auth pour le compte demandé ; toute réponse
 *   incomplète donne `null` (aucun email envoyé à une adresse douteuse) ;
 * - la suppression d'un facteur vise le facteur ET le compte demandés ; tout
 *   échec donne `false` (le cas d'usage refuse alors, refus fermé) ;
 * - aucune erreur levée vers l'appelant, aucun message de GoTrue relayé ni
 *   journalisé (règle 5) : seul `auth_provider_error` est émis.
 */
import { AuthApiError } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import { createSupabaseAdministration } from './supabase-administration';

/** Compte et facteur de test. */
const USER_ID = '0190f0f0-0000-7000-8000-000000000001';
const FACTOR_ID = '0190f0f0-0000-7000-8000-0000000000f1';

/** Message interne de GoTrue, qui ne doit jamais sortir. */
const INTERNAL = 'détail interne de GoTrue';

/** Réponse simulée de `getUserById`. */
interface UserResponse {
  readonly data: { user: { email?: unknown } | null };
  readonly error: AuthApiError | null;
}

/**
 * Faux client service_role.
 *
 * @returns L'adaptateur et les méthodes espionnées de l'API admin.
 */
function fakeAdmin() {
  const getUserById = vi.fn((): Promise<UserResponse> =>
    Promise.resolve({ data: { user: { email: 'alice@exemple.test' } }, error: null }),
  );
  const deleteFactor = vi.fn((): Promise<{ data: unknown; error: AuthApiError | null }> =>
    Promise.resolve({ data: { id: FACTOR_ID }, error: null }),
  );
  const client = { auth: { admin: { getUserById, mfa: { deleteFactor } } } };
  return {
    administration: createSupabaseAdministration(client as unknown as LueurSupabaseClient),
    getUserById,
    deleteFactor,
  };
}

let output: MockInstance<typeof console.error>[];

/**
 * Tout ce qui a été écrit dans le journal technique.
 *
 * @returns Les lignes, concaténées.
 */
function technicalOutput(): string {
  return output.flatMap((spy) => spy.mock.calls.map((call) => String(call[0]))).join('\n');
}

beforeEach(() => {
  output = [
    vi.spyOn(console, 'warn').mockImplementation(() => undefined),
    vi.spyOn(console, 'error').mockImplementation(() => undefined),
  ];
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('getEmail', () => {
  it('lit l’adresse du compte demandé', async () => {
    // Arrange
    const { administration, getUserById } = fakeAdmin();

    // Act + Assert
    expect(await administration.getEmail(USER_ID)).toBe('alice@exemple.test');
    expect(getUserById).toHaveBeenCalledExactlyOnceWith(USER_ID);
    expect(technicalOutput()).toBe('');
  });

  it.each<[UserResponse, string]>([
    [{ data: { user: null }, error: new AuthApiError(INTERNAL, 404, 'user_not_found') }, 'erreur'],
    [{ data: { user: null }, error: null }, 'compte absent'],
    [{ data: { user: {} }, error: null }, 'adresse absente'],
    [{ data: { user: { email: '' } }, error: null }, 'adresse vide'],
    [{ data: { user: { email: 42 } }, error: null }, 'adresse non textuelle'],
    [
      {
        data: { user: { email: 'alice@exemple.test' } },
        error: new AuthApiError(INTERNAL, 500, 'x'),
      },
      'adresse accompagnée d’une erreur',
    ],
  ])('renvoie null, signalé sans détail (%o : %s)', async (response) => {
    // Arrange
    const { administration, getUserById } = fakeAdmin();
    getUserById.mockResolvedValue(response);

    // Act + Assert
    expect(await administration.getEmail(USER_ID)).toBeNull();
    expect(technicalOutput()).toContain('auth_provider_error');
    expect(technicalOutput()).not.toContain(INTERNAL);
  });

  it('renvoie null sans lever quand le client lève (réseau)', async () => {
    // Arrange
    const { administration, getUserById } = fakeAdmin();
    getUserById.mockRejectedValue(new TypeError(INTERNAL));

    // Act + Assert
    await expect(administration.getEmail(USER_ID)).resolves.toBeNull();
    expect(technicalOutput()).not.toContain(INTERNAL);
  });
});

describe('deleteFactor', () => {
  it('supprime le facteur demandé, pour le compte demandé', async () => {
    // Arrange
    const { administration, deleteFactor } = fakeAdmin();

    // Act + Assert
    expect(await administration.deleteFactor(USER_ID, FACTOR_ID)).toBe(true);
    expect(deleteFactor).toHaveBeenCalledExactlyOnceWith({ id: FACTOR_ID, userId: USER_ID });
  });

  it('renvoie false, signalé sans détail, quand GoTrue refuse', async () => {
    // Arrange
    const { administration, deleteFactor } = fakeAdmin();
    deleteFactor.mockResolvedValue({ data: null, error: new AuthApiError(INTERNAL, 404, 'x') });

    // Act + Assert
    expect(await administration.deleteFactor(USER_ID, FACTOR_ID)).toBe(false);
    expect(technicalOutput()).toContain('auth_provider_error');
    expect(technicalOutput()).not.toContain(INTERNAL);
  });

  it('renvoie false sans lever quand le client lève', async () => {
    // Arrange
    const { administration, deleteFactor } = fakeAdmin();
    deleteFactor.mockRejectedValue(new TypeError(INTERNAL));

    // Act + Assert
    await expect(administration.deleteFactor(USER_ID, FACTOR_ID)).resolves.toBe(false);
    expect(technicalOutput()).not.toContain(INTERNAL);
  });
});
