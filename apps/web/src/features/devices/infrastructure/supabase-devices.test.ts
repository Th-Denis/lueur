/**
 * Tests des adaptateurs de la gestion des appareils (étape 3d, ADR 0012), avec
 * de faux clients Supabase (aucune base, aucun GoTrue).
 *
 * Règles protégées :
 * - registre (client utilisateur, RLS) : liste filtrée sur le compte, les
 *   appareils actifs (non révoqués, liés à une session) ; aucune colonne
 *   `push_token` lue, aucun identifiant de session renvoyé (seul `current`
 *   en est déduit) ;
 * - déconnexion : filtres `id`, `user_id`, `revoked_at` nul, `session_id` non
 *   nul ET différent de la session courante (jamais l'appareil courant) ;
 *   `42501` → réauthentification demandée ; zéro ligne → `not_found` ; toute
 *   autre erreur → panne signalée par un code fermé, sans message de la base ;
 * - enregistreur (service_role) : booléen strict, `false` → refus neutre ;
 * - ouvreur de session de preuve : client NEUF par ouverture ; 429/5xx/réseau
 *   → panne, 400 → refus ; TOTP refusé → session fermée puis refus ; claims
 *   sans `session_id` UUID → session fermée puis panne ; ni email, ni mot de
 *   passe, ni code, ni jeton dans les codes techniques (règle 5).
 * Les décisions d'accès réelles (trigger, preuve en base) sont en pgTAP (027).
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { VerifiedSession } from '../../auth/application/ports';
import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import {
  createSupabaseDeviceRegistry,
  createSupabaseProofSessionOpener,
  createSupabaseReauthenticationRecorder,
} from './supabase-devices';

/** Session de test. */
const SESSION: VerifiedSession = {
  userId: '0190f0f0-0000-7000-8000-000000000001',
  sessionId: '0190f0f0-0000-7000-8000-0000000000aa',
  authenticationMethods: [],
  assuranceLevel: 'aal1',
};
/** Session d'un autre appareil du compte. */
const OTHER_SESSION_ID = '0190f0f0-0000-7000-8000-0000000000ab';
/** Appareil visé. */
const DEVICE_ID = '0190f0f0-0000-7000-8000-0000000000d2';
/** Session de preuve. */
const PROOF_SESSION_ID = '0190f0f0-0000-7000-8000-0000000000bb';
/** Identifiants saisis (jamais réels) : ne doivent jamais apparaître dans un log. */
const EMAIL = 'alice@exemple.test';
const PASSWORD = 'une phrase de passe de test';
const CODE = '123456';
const FACTOR_ID = '0190f0f0-0000-7000-8000-0000000000f1';
const ACCESS_TOKEN = 'eyJ.jeton-de-preuve.secret';

/** Résultat simulé d'une requête PostgREST. */
interface QueryResult {
  readonly data?: unknown;
  readonly error: { code: string; message: string } | null;
}

/** Erreur de base factice dont le message ne doit jamais sortir. */
const dbError = (code: string) => ({ code, message: `détail interne ${code}` });

/** Opération enregistrée par le faux client. */
interface Operation {
  readonly table: string;
  readonly op: 'select' | 'update';
  readonly args: unknown[];
  readonly filters: string[];
}

/**
 * Faux client utilisateur : enregistre les chaînes PostgREST et renvoie le
 * résultat réglé pour la table.
 *
 * @param results - Résultat par table et opération.
 * @returns Le client et le journal des opérations.
 */
function fakeUserClient(results: {
  devicesSelect?: QueryResult;
  devicesUpdate?: QueryResult;
  profilesSelect?: QueryResult;
}) {
  const operations: Operation[] = [];
  const builder = (operation: Operation, result: QueryResult | undefined) => {
    const resolved = Promise.resolve(result ?? { data: null, error: dbError('XX000') });
    const chain: Record<string, unknown> = {
      eq: (column: string, value: unknown) => {
        operation.filters.push(`${column}=${String(value)}`);
        return chain;
      },
      neq: (column: string, value: unknown) => {
        operation.filters.push(`${column}<>${String(value)}`);
        return chain;
      },
      is: (column: string, value: unknown) => {
        operation.filters.push(`${column} is ${String(value)}`);
        return chain;
      },
      not: (column: string, operator: string, value: unknown) => {
        operation.filters.push(`${column} not ${operator} ${String(value)}`);
        return chain;
      },
      order: (column: string, options: unknown) => {
        operation.filters.push(`order ${column} ${JSON.stringify(options)}`);
        return chain;
      },
      limit: (count: number) => {
        operation.filters.push(`limit ${String(count)}`);
        return resolved;
      },
      maybeSingle: () => resolved,
      select: (columns: string) => {
        operation.filters.push(`returning ${columns}`);
        return resolved;
      },
    };
    return chain;
  };
  const from = (table: string) => ({
    select: (columns: string) => {
      const operation: Operation = { table, op: 'select', args: [columns], filters: [] };
      operations.push(operation);
      return builder(
        operation,
        table === 'devices' ? results.devicesSelect : results.profilesSelect,
      );
    },
    update: (values: unknown) => {
      const operation: Operation = { table, op: 'update', args: [values], filters: [] };
      operations.push(operation);
      return builder(operation, results.devicesUpdate);
    },
  });
  return { client: { from } as unknown as LueurSupabaseClient, operations };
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
 * Codes techniques écrits.
 *
 * @returns Les événements, dans l'ordre.
 */
function technicalEvents(): string[] {
  return output.flatMap((spy) =>
    spy.mock.calls.map((call) => (JSON.parse(String(call[0])) as { event: string }).event),
  );
}

/** Ligne `devices` telle que PostgREST la renverrait. */
function deviceRow(overrides: Record<string, unknown> = {}) {
  return {
    id: DEVICE_ID,
    name: 'Firefox sur Linux',
    platform: 'web',
    created_at: '2026-11-29T08:00:00+00:00',
    last_seen_at: '2026-11-30T20:00:00+00:00',
    verified_at: '2026-11-29T08:05:00+00:00',
    session_id: OTHER_SESSION_ID,
    ...overrides,
  };
}

describe('createSupabaseDeviceRegistry.listActive', () => {
  it('lit les appareils ACTIFS du compte, sans jeton push, les plus récents d’abord', async () => {
    // Arrange
    const { client, operations } = fakeUserClient({ devicesSelect: { data: [], error: null } });

    // Act
    await createSupabaseDeviceRegistry(client).listActive(SESSION);

    // Assert
    expect(operations).toHaveLength(1);
    const [operation] = operations;
    expect(operation?.table).toBe('devices');
    expect(String(operation?.args[0])).not.toContain('push_token');
    expect(operation?.filters).toEqual([
      `user_id=${SESSION.userId}`,
      'revoked_at is null',
      'session_id not is null',
      'order last_seen_at {"ascending":false}',
      'limit 50',
    ]);
  });

  it('renvoie des résumés sans identifiant de session ni jeton push ; « current » déduit du JWT', async () => {
    // Arrange
    const { client } = fakeUserClient({
      devicesSelect: {
        data: [
          deviceRow({ id: 'courant', session_id: SESSION.sessionId }),
          deviceRow({ verified_at: null, push_token: 'jeton-push-secret' }),
        ],
        error: null,
      },
    });

    // Act
    const devices = await createSupabaseDeviceRegistry(client).listActive(SESSION);

    // Assert
    expect(devices).toEqual([
      {
        id: 'courant',
        name: 'Firefox sur Linux',
        platform: 'web',
        createdAt: new Date('2026-11-29T08:00:00Z'),
        lastSeenAt: new Date('2026-11-30T20:00:00Z'),
        verified: true,
        current: true,
      },
      {
        id: DEVICE_ID,
        name: 'Firefox sur Linux',
        platform: 'web',
        createdAt: new Date('2026-11-29T08:00:00Z'),
        lastSeenAt: new Date('2026-11-30T20:00:00Z'),
        verified: false,
        current: false,
      },
    ]);
    const serialized = JSON.stringify(devices);
    expect(serialized).not.toContain(SESSION.sessionId);
    expect(serialized).not.toContain(OTHER_SESSION_ID);
    expect(serialized).not.toContain('jeton-push-secret');
  });

  it('panne de la base : null et code fermé, sans le message de la base', async () => {
    // Arrange
    const { client } = fakeUserClient({ devicesSelect: { data: null, error: dbError('XX000') } });

    // Act
    const devices = await createSupabaseDeviceRegistry(client).listActive(SESSION);

    // Assert
    expect(devices).toBeNull();
    expect(technicalEvents()).toEqual(['device_store_unavailable']);
    expect(technicalOutput()).not.toContain('détail interne');
  });
});

describe('createSupabaseDeviceRegistry.readTimezone', () => {
  it('lit le fuseau du profil du compte', async () => {
    // Arrange
    const { client, operations } = fakeUserClient({
      profilesSelect: { data: { timezone: 'Etc/GMT+12' }, error: null },
    });

    // Act
    const timezone = await createSupabaseDeviceRegistry(client).readTimezone(SESSION);

    // Assert
    expect(timezone).toBe('Etc/GMT+12');
    expect(operations).toEqual([
      {
        table: 'profiles',
        op: 'select',
        args: ['timezone'],
        filters: [`user_id=${SESSION.userId}`],
      },
    ]);
  });

  it.each([
    ['profil absent', { data: null, error: null }],
    ['erreur', { data: null, error: dbError('XX000') }],
  ])('renvoie null (%s)', async (_label, profilesSelect) => {
    // Arrange
    const { client } = fakeUserClient({ profilesSelect });

    // Act + Assert
    expect(await createSupabaseDeviceRegistry(client).readTimezone(SESSION)).toBeNull();
  });
});

describe('createSupabaseDeviceRegistry.revokeOther', () => {
  it('révoque seulement un AUTRE appareil actif du compte (filtres complets)', async () => {
    // Arrange
    const { client, operations } = fakeUserClient({
      devicesUpdate: { data: [{ id: DEVICE_ID }], error: null },
    });

    // Act
    const result = await createSupabaseDeviceRegistry(client).revokeOther(SESSION, DEVICE_ID);

    // Assert
    expect(result).toBe('revoked');
    expect(operations).toHaveLength(1);
    const [operation] = operations;
    expect(operation?.table).toBe('devices');
    expect(operation?.op).toBe('update');
    // Seule la date de révocation est écrite (l'heure est remplacée en base).
    expect(Object.keys(operation?.args[0] as object)).toEqual(['revoked_at']);
    expect(operation?.filters).toEqual([
      `id=${DEVICE_ID}`,
      `user_id=${SESSION.userId}`,
      'revoked_at is null',
      'session_id not is null',
      `session_id<>${SESSION.sessionId}`,
      'returning id',
    ]);
  });

  it('aucune ligne modifiée (autre compte, déjà révoqué, appareil courant) : not_found', async () => {
    // Arrange
    const { client } = fakeUserClient({ devicesUpdate: { data: [], error: null } });

    // Act + Assert
    expect(await createSupabaseDeviceRegistry(client).revokeOther(SESSION, DEVICE_ID)).toBe(
      'not_found',
    );
    expect(technicalEvents()).toEqual([]);
  });

  it('42501 du trigger : reauthentication_required, sans code technique', async () => {
    // Arrange
    const { client } = fakeUserClient({ devicesUpdate: { data: null, error: dbError('42501') } });

    // Act + Assert
    expect(await createSupabaseDeviceRegistry(client).revokeOther(SESSION, DEVICE_ID)).toBe(
      'reauthentication_required',
    );
    expect(technicalEvents()).toEqual([]);
  });

  it('autre erreur : failed, code fermé sans le message de la base', async () => {
    // Arrange
    const { client } = fakeUserClient({ devicesUpdate: { data: null, error: dbError('23514') } });

    // Act + Assert
    expect(await createSupabaseDeviceRegistry(client).revokeOther(SESSION, DEVICE_ID)).toBe(
      'failed',
    );
    expect(technicalEvents()).toEqual(['device_store_unavailable']);
    expect(technicalOutput()).not.toContain('détail interne');
    expect(technicalOutput()).not.toContain(DEVICE_ID);
  });
});

/**
 * Faux client service_role : `rpc` renvoie le résultat réglé.
 *
 * @param result - Réponse de la RPC.
 * @returns Le client et l'espion de `rpc`.
 */
function fakeServiceClient(result: QueryResult) {
  const rpc = vi.fn(() => Promise.resolve(result));
  return { client: { rpc } as unknown as LueurSupabaseClient, rpc };
}

describe('createSupabaseReauthenticationRecorder', () => {
  it('appelle record_session_reauthentication avec le compte, la session et la preuve', async () => {
    // Arrange
    const { client, rpc } = fakeServiceClient({ data: true, error: null });

    // Act
    const result = await createSupabaseReauthenticationRecorder(client).record(
      SESSION.userId,
      SESSION.sessionId,
      PROOF_SESSION_ID,
    );

    // Assert
    expect(result).toBe('recorded');
    expect(rpc).toHaveBeenCalledWith('record_session_reauthentication', {
      p_user_id: SESSION.userId,
      p_session_id: SESSION.sessionId,
      p_proof_session_id: PROOF_SESSION_ID,
    });
  });

  it.each([
    ['false', false],
    ['null', null],
  ])('réponse %s : refus neutre (jamais « enregistré » par défaut)', async (_label, data) => {
    // Arrange
    const { client } = fakeServiceClient({ data, error: null });

    // Act
    const result = await createSupabaseReauthenticationRecorder(client).record(
      SESSION.userId,
      SESSION.sessionId,
      PROOF_SESSION_ID,
    );

    // Assert
    expect(result).toBe('refused');
    expect(technicalEvents()).toEqual(['reauthentication_proof_refused']);
  });

  it('erreur : failed, code fermé sans le message de la base ni les identifiants', async () => {
    // Arrange
    const { client } = fakeServiceClient({ data: null, error: dbError('22023') });

    // Act
    const result = await createSupabaseReauthenticationRecorder(client).record(
      SESSION.userId,
      SESSION.sessionId,
      PROOF_SESSION_ID,
    );

    // Assert
    expect(result).toBe('failed');
    expect(technicalEvents()).toEqual(['device_store_unavailable']);
    for (const secret of ['détail interne', SESSION.userId, SESSION.sessionId, PROOF_SESSION_ID]) {
      expect(technicalOutput()).not.toContain(secret);
    }
  });
});

/** Erreur supabase-js simulée. */
type FakeAuthError = { status?: number; message: string; code?: string } | null;

/** Réglages du faux client GoTrue. */
interface AuthSettings {
  signInError: FakeAuthError;
  totpError: FakeAuthError;
  claims: unknown;
  claimsError: FakeAuthError;
  signOutError: FakeAuthError;
}

/**
 * Faux client anonyme isolé : enregistre les appels à `auth`.
 *
 * @param settings - Réponses de GoTrue.
 * @returns Le client et le journal des appels.
 */
function fakeAnonClient(settings: AuthSettings) {
  const calls: string[] = [];
  const auth = {
    signInWithPassword: vi.fn(() => {
      calls.push('signInWithPassword');
      return Promise.resolve({
        data: settings.signInError === null ? { session: { access_token: ACCESS_TOKEN } } : {},
        error: settings.signInError,
      });
    }),
    mfa: {
      challengeAndVerify: vi.fn(() => {
        calls.push('challengeAndVerify');
        return Promise.resolve({ data: null, error: settings.totpError });
      }),
    },
    getClaims: vi.fn(() => {
      calls.push('getClaims');
      return Promise.resolve({
        data: settings.claims === undefined ? null : { claims: settings.claims },
        error: settings.claimsError,
      });
    }),
    signOut: vi.fn((options: unknown) => {
      calls.push(`signOut ${JSON.stringify(options)}`);
      return Promise.resolve({ error: settings.signOutError });
    }),
  };
  return { client: { auth } as unknown as LueurSupabaseClient, auth, calls };
}

/** Contexte d'un jeton de notre projet. */
const CONTEXT = {
  iss: 'https://projet.example/auth/v1',
  aud: 'authenticated',
  role: 'authenticated',
};

describe('createSupabaseProofSessionOpener', () => {
  let settings: AuthSettings;

  beforeEach(() => {
    settings = {
      signInError: null,
      totpError: null,
      claims: { ...CONTEXT, session_id: PROOF_SESSION_ID, sub: SESSION.userId },
      claimsError: null,
      signOutError: null,
    };
  });

  /**
   * Ouvre une session de preuve avec un faux client neuf.
   *
   * @param totp - Facteur à prouver, ou `null`.
   * @returns Le résultat, le faux client et la fabrique espionnée.
   */
  async function open(totp: { factorId: string; code: string } | null = null) {
    const fake = fakeAnonClient(settings);
    const factory = vi.fn(() => fake.client);
    const result = await createSupabaseProofSessionOpener(factory, CONTEXT.iss).open(
      EMAIL,
      PASSWORD,
      totp,
    );
    return { result, fake, factory };
  }

  /** Vérifie qu'aucun identifiant ni jeton n'a été écrit dans les journaux. */
  function expectNoSecretLogged(): void {
    for (const secret of [EMAIL, PASSWORD, CODE, ACCESS_TOKEN, PROOF_SESSION_ID, 'GoTrue dit']) {
      expect(technicalOutput()).not.toContain(secret);
    }
  }

  it('mot de passe accepté : ouvre la session de preuve et n’en renvoie que l’identifiant', async () => {
    // Act
    const { result, fake, factory } = await open();

    // Assert
    expect(factory).toHaveBeenCalledOnce();
    expect(fake.auth.signInWithPassword).toHaveBeenCalledWith({ email: EMAIL, password: PASSWORD });
    expect(fake.calls).toEqual(['signInWithPassword', 'getClaims']);
    expect(result).toEqual({
      outcome: 'opened',
      proofSessionId: PROOF_SESSION_ID,
      discard: expect.any(Function) as unknown,
    });
    expect(JSON.stringify(result)).not.toContain(ACCESS_TOKEN);
    expect(technicalEvents()).toEqual([]);
  });

  it('crée un client NEUF à chaque ouverture (aucun état partagé entre requêtes)', async () => {
    // Arrange
    const factory = vi.fn(() => fakeAnonClient(settings).client);
    const opener = createSupabaseProofSessionOpener(factory, CONTEXT.iss);

    // Act
    await opener.open(EMAIL, PASSWORD, null);
    await opener.open(EMAIL, PASSWORD, null);

    // Assert
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it('jeton d’un autre contexte : session fermée, unavailable', async () => {
    // Arrange
    settings.claims = {
      ...CONTEXT,
      iss: 'https://autre.example/auth/v1',
      session_id: PROOF_SESSION_ID,
    };

    // Act
    const { result, fake } = await open();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(fake.calls).toContain('signOut {"scope":"local"}');
  });

  it('avec MFA : prouve le TOTP sur la même session avant de lire les claims', async () => {
    // Act
    const { result, fake } = await open({ factorId: FACTOR_ID, code: CODE });

    // Assert
    expect(result.outcome).toBe('opened');
    expect(fake.calls).toEqual(['signInWithPassword', 'challengeAndVerify', 'getClaims']);
    expect(fake.auth.mfa.challengeAndVerify).toHaveBeenCalledWith({
      factorId: FACTOR_ID,
      code: CODE,
    });
  });

  it('discard ferme la session de preuve localement (jamais les autres sessions)', async () => {
    // Arrange
    const { result, fake } = await open();
    if (result.outcome !== 'opened') throw new Error('session de preuve attendue');

    // Act
    await result.discard();

    // Assert
    expect(fake.auth.signOut).toHaveBeenCalledWith({ scope: 'local' });
    expect(technicalEvents()).toEqual([]);
  });

  it('discard qui échoue : code reauthentication_session_not_closed, sans donnée', async () => {
    // Arrange
    settings.signOutError = { status: 500, message: 'GoTrue dit non' };
    const { result } = await open();
    if (result.outcome !== 'opened') throw new Error('session de preuve attendue');

    // Act
    await result.discard();

    // Assert
    expect(technicalEvents()).toEqual(['reauthentication_session_not_closed']);
    expectNoSecretLogged();
  });

  it.each([
    ['400 (identifiants refusés)', 400],
    ['422', 422],
  ])('mot de passe refusé (%s) : rejected, rien d’autre appelé', async (_label, status) => {
    // Arrange
    settings.signInError = { status, message: 'GoTrue dit : Invalid login credentials' };

    // Act
    const { result, fake } = await open({ factorId: FACTOR_ID, code: CODE });

    // Assert
    expect(result).toEqual({ outcome: 'rejected' });
    expect(fake.calls).toEqual(['signInWithPassword']);
    expect(technicalEvents()).toEqual([]);
  });

  it.each([
    ['429 (limite par IP, IP du serveur)', 429],
    ['500', 500],
    ['503', 503],
    ['réseau (statut 0)', 0],
    ['statut absent', undefined],
  ])(
    'panne de GoTrue à la connexion (%s) : unavailable, jamais rejected',
    async (_label, status) => {
      // Arrange
      settings.signInError = { status, message: 'GoTrue dit : panne' } as FakeAuthError;

      // Act
      const { result, fake } = await open();

      // Assert
      expect(result).toEqual({ outcome: 'unavailable' });
      expect(fake.calls).toEqual(['signInWithPassword']);
      expect(technicalEvents()).toEqual(['auth_provider_error']);
      expectNoSecretLogged();
    },
  );

  it('code TOTP refusé : la session de preuve ouverte est fermée, puis rejected', async () => {
    // Arrange
    settings.totpError = { status: 422, message: 'GoTrue dit : Invalid TOTP code' };

    // Act
    const { result, fake } = await open({ factorId: FACTOR_ID, code: CODE });

    // Assert
    expect(result).toEqual({ outcome: 'rejected' });
    expect(fake.calls).toEqual([
      'signInWithPassword',
      'challengeAndVerify',
      'signOut {"scope":"local"}',
    ]);
    expectNoSecretLogged();
  });

  it('panne de GoTrue au TOTP : session fermée, unavailable', async () => {
    // Arrange
    settings.totpError = { status: 503, message: 'GoTrue dit : panne' };

    // Act
    const { result, fake } = await open({ factorId: FACTOR_ID, code: CODE });

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(fake.calls.at(-1)).toBe('signOut {"scope":"local"}');
    expect(technicalEvents()).toEqual(['auth_provider_error']);
  });

  it.each([
    ['session_id absent', { sub: SESSION.userId }],
    ['session_id non UUID', { session_id: 'pas-un-uuid' }],
    ['session_id non textuel', { session_id: 42 }],
    ['claims absents', undefined],
  ])('claims sans session_id valide (%s) : session fermée, unavailable', async (_label, claims) => {
    // Arrange
    settings.claims = claims;

    // Act
    const { result, fake } = await open();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(fake.calls).toEqual(['signInWithPassword', 'getClaims', 'signOut {"scope":"local"}']);
    expect(technicalEvents()).toEqual(['auth_provider_error']);
  });

  it('erreur de vérification du jeton (getClaims) : session fermée, unavailable', async () => {
    // Arrange
    settings.claimsError = { message: 'GoTrue dit : JWT invalide' };

    // Act
    const { result, fake } = await open();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(fake.calls.at(-1)).toBe('signOut {"scope":"local"}');
    expectNoSecretLogged();
  });
});
