/**
 * Tests du magasin des transferts entre appareils (ADR 0047, PR B), avec un
 * faux client Supabase service_role (aucune base).
 *
 * Règles protégées :
 * - chaque opération appelle SA fonction de la base, avec le compte, la
 *   session et les données fournies par le cas d'usage ; clés et enveloppe
 *   transmises en bytea `\x…` (hexadécimal minuscule) ;
 * - traduction fermée des SQLSTATE : 42501, P0002, 23514, 40001 selon
 *   l'opération ; tout autre code = panne signalée par l'événement fermé
 *   `key_store_unavailable`, sans aucun détail ;
 * - formes renvoyées revalidées (défense en profondeur) : ligne manquante,
 *   plateforme inconnue, clé de la source autre que 32 octets, enveloppe
 *   autre que 169 octets, bytea sans `\x` → panne, jamais une donnée douteuse
 *   vers le navigateur ;
 * - jeu actif : délégué au magasin des passkeys (lecture sous RLS) ;
 * - aucun message de la base, aucune clé, enveloppe ni identifiant dans le
 *   journal (règle 5).
 * Les tests d'accès réels (propriété, expiration, usage unique, budget) sont
 * en pgTAP (053).
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import { createSupabaseDeviceTransferStore } from './supabase-device-transfers';

/** Erreur PostgREST simulée. */
interface FakeError {
  readonly code: string;
  readonly message: string;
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
/** Transfert de test. */
const TRANSFER_ID = '0190f0f0-0000-7000-8000-0000000000d1';
/** Jeu de clés actif. */
const KEY_ID = '0190f0f0-0000-7000-8000-0000000000c1';
/** Échéance renvoyée par la base. */
const EXPIRES_AT = '2026-12-17T10:05:00+00:00';
/** Clé éphémère de la cible (32 octets 0xcd). */
const TARGET_KEY = new Uint8Array(32).fill(0xcd);
/** Clé éphémère de la source (32 octets 0xef). */
const SOURCE_KEY = new Uint8Array(32).fill(0xef);
/** Enveloppe de test (169 octets 0xab). */
const ENVELOPE = new Uint8Array(169).fill(0xab);

/**
 * Erreur de base factice dont le message ne doit jamais sortir.
 *
 * @param code - SQLSTATE.
 * @returns L'erreur.
 */
function dbError(code: string): FakeError {
  return { code, message: `détail interne ${code} ${TRANSFER_ID}` };
}

/**
 * Faux client service_role : enregistre les RPC et renvoie les résultats
 * réglés ; faux magasin des passkeys pour le jeu actif.
 *
 * @param results - Résultats par fonction de la base.
 * @returns Le magasin, l'espion de `rpc` et celui du jeu actif.
 */
function fakeStore(results: Record<string, QueryResult>) {
  const rpc = vi.fn<(name: string, args: Record<string, unknown>) => Promise<QueryResult>>((name) =>
    Promise.resolve(results[name] ?? { data: null, error: null }),
  );
  const activeKeySet = vi.fn<
    (userId: string) => Promise<{ id: string; signingPublicKey: Uint8Array }>
  >(() => Promise.resolve({ id: KEY_ID, signingPublicKey: new Uint8Array(32).fill(2) }));
  return {
    store: createSupabaseDeviceTransferStore({ rpc } as unknown as LueurSupabaseClient, {
      activeKeySet,
    }),
    rpc,
    activeKeySet,
  };
}

let results: Record<string, QueryResult>;
let errorOutput: MockInstance<typeof console.error>;
let warnOutput: MockInstance<typeof console.warn>;

beforeEach(() => {
  results = {};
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

/** Vérifie que le journal ne contient aucune donnée (règle 5). */
function expectJournalWithoutData(): void {
  const lines = journal();
  expect(lines).not.toContain('détail interne');
  expect(lines).not.toContain(TRANSFER_ID);
  expect(lines).not.toContain(USER_ID);
  expect(lines).not.toContain(SESSION_ID);
  expect(lines).not.toContain('abab');
  expect(lines).not.toContain('cdcd');
  expect(lines).not.toContain('efef');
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

/** Vérifie que rien n'a été journalisé. */
function expectNothingReported(): void {
  expect(errorOutput).not.toHaveBeenCalled();
  expect(warnOutput).not.toHaveBeenCalled();
}

describe('activeKeySet', () => {
  it('délègue la lecture du jeu actif au magasin des passkeys (client utilisateur, RLS)', async () => {
    // Arrange
    const { store, rpc, activeKeySet } = fakeStore(results);

    // Act
    const result = await store.activeKeySet(USER_ID);

    // Assert
    expect(result).toEqual({ id: KEY_ID, signingPublicKey: new Uint8Array(32).fill(2) });
    expect(activeKeySet).toHaveBeenCalledExactlyOnceWith(USER_ID);
    expect(rpc).not.toHaveBeenCalled();
  });
});

describe('start', () => {
  /** Ligne renvoyée par start_device_transfer. */
  const ROW = { transfer_id: TRANSFER_ID, expires_at: EXPIRES_AT };

  /**
   * Ouvre un transfert de test.
   *
   * @returns Le résultat et l'espion de `rpc`.
   */
  async function start() {
    const { store, rpc } = fakeStore(results);
    const result = await store.start(USER_ID, SESSION_ID, TARGET_KEY);
    return { result, rpc };
  }

  beforeEach(() => {
    results['start_device_transfer'] = { data: [ROW], error: null };
  });

  it('appelle start_device_transfer avec la clé de la cible en bytea \\x…', async () => {
    // Act
    const { result, rpc } = await start();

    // Assert
    expect(result).toEqual({ status: 'started', transferId: TRANSFER_ID, expiresAt: EXPIRES_AT });
    expect(rpc).toHaveBeenCalledExactlyOnceWith('start_device_transfer', {
      p_user_id: USER_ID,
      p_session_id: SESSION_ID,
      p_target_public_key: `\\x${'cd'.repeat(32)}`,
    });
    expectNothingReported();
  });

  it.each([
    ['42501', 'forbidden'],
    ['P0002', 'forbidden'],
    ['23514', 'throttled'],
  ] as const)('traduit %s en %s, sans rien journaliser', async (code, status) => {
    // Arrange
    results['start_device_transfer'] = { error: dbError(code) };

    // Act
    const { result } = await start();

    // Assert
    expect(result).toEqual({ status });
    expectNothingReported();
  });

  it.each(['40001', '22023', 'XX000', ''])(
    'traite le code %j comme une panne, signalée sans détail',
    async (code) => {
      // Arrange
      results['start_device_transfer'] = { error: dbError(code) };

      // Act
      const { result } = await start();

      // Assert
      expect(result).toEqual({ status: 'failed' });
      expectReportedWithoutDetail();
    },
  );

  it.each([
    ['aucune ligne', []],
    ['deux lignes', [ROW, ROW]],
    ['ligne nulle', [null]],
    ['objet au lieu d’un tableau', ROW],
    ['null', null],
    ['identifiant manquant', [{ expires_at: EXPIRES_AT }]],
    ['identifiant non textuel', [{ ...ROW, transfer_id: 42 }]],
    ['échéance manquante', [{ transfer_id: TRANSFER_ID }]],
  ])('refuse une réponse de forme inattendue (%s) : panne signalée', async (_label, data) => {
    // Arrange
    results['start_device_transfer'] = { data, error: null };

    // Act
    const { result } = await start();

    // Assert
    expect(result).toEqual({ status: 'failed' });
    expectReportedWithoutDetail();
  });
});

describe('join', () => {
  /** Ligne renvoyée par join_device_transfer. */
  const ROW = {
    target_device_name: 'Firefox sur Linux',
    target_device_platform: 'web',
    target_device_created_at: '2026-12-17T09:59:00+00:00',
    expires_at: EXPIRES_AT,
  };

  /**
   * Rejoint le transfert de test.
   *
   * @returns Le résultat et l'espion de `rpc`.
   */
  async function join() {
    const { store, rpc } = fakeStore(results);
    const result = await store.join(USER_ID, SESSION_ID, TRANSFER_ID, TARGET_KEY, SOURCE_KEY);
    return { result, rpc };
  }

  beforeEach(() => {
    results['join_device_transfer'] = { data: [ROW], error: null };
  });

  it('appelle join_device_transfer avec les deux clés en bytea \\x… et relit l’appareil cible', async () => {
    // Act
    const { result, rpc } = await join();

    // Assert
    expect(result).toEqual({
      status: 'joined',
      deviceName: 'Firefox sur Linux',
      devicePlatform: 'web',
      deviceCreatedAt: '2026-12-17T09:59:00+00:00',
      expiresAt: EXPIRES_AT,
    });
    expect(rpc).toHaveBeenCalledExactlyOnceWith('join_device_transfer', {
      p_user_id: USER_ID,
      p_session_id: SESSION_ID,
      p_transfer_id: TRANSFER_ID,
      p_target_public_key: `\\x${'cd'.repeat(32)}`,
      p_source_public_key: `\\x${'ef'.repeat(32)}`,
    });
    expectNothingReported();
  });

  it.each(['web', 'ios', 'android'] as const)('accepte la plateforme %s', async (platform) => {
    // Arrange
    results['join_device_transfer'] = {
      data: [{ ...ROW, target_device_platform: platform }],
      error: null,
    };

    // Act
    const { result } = await join();

    // Assert
    expect(result).toMatchObject({ status: 'joined', devicePlatform: platform });
  });

  it.each([
    ['42501', 'forbidden'],
    ['P0002', 'not_found'],
    ['23514', 'throttled'],
  ] as const)('traduit %s en %s, sans rien journaliser', async (code, status) => {
    // Arrange
    results['join_device_transfer'] = { error: dbError(code) };

    // Act
    const { result } = await join();

    // Assert
    expect(result).toEqual({ status });
    expectNothingReported();
  });

  it.each(['40001', '22023', 'XX000', ''])(
    'traite le code %j comme une panne, signalée sans détail',
    async (code) => {
      // Arrange
      results['join_device_transfer'] = { error: dbError(code) };

      // Act
      const { result } = await join();

      // Assert
      expect(result).toEqual({ status: 'failed' });
      expectReportedWithoutDetail();
    },
  );

  it.each([
    ['aucune ligne', []],
    ['ligne nulle', [null]],
    ['null', null],
    ['nom manquant', [{ ...ROW, target_device_name: undefined }]],
    ['nom non textuel', [{ ...ROW, target_device_name: 42 }]],
    ['plateforme inconnue', [{ ...ROW, target_device_platform: 'windows' }]],
    ['plateforme en majuscules', [{ ...ROW, target_device_platform: 'WEB' }]],
    ['plateforme non textuelle', [{ ...ROW, target_device_platform: 1 }]],
    ['date d’ajout manquante', [{ ...ROW, target_device_created_at: null }]],
    ['échéance manquante', [{ ...ROW, expires_at: null }]],
  ])('refuse une réponse de forme inattendue (%s) : panne signalée', async (_label, data) => {
    // Arrange
    results['join_device_transfer'] = { data, error: null };

    // Act
    const { result } = await join();

    // Assert
    expect(result).toEqual({ status: 'failed' });
    expectReportedWithoutDetail();
  });
});

describe('poll', () => {
  /**
   * Interroge le transfert de test.
   *
   * @returns Le résultat et l'espion de `rpc`.
   */
  async function poll() {
    const { store, rpc } = fakeStore(results);
    const result = await store.poll(USER_ID, SESSION_ID, TRANSFER_ID);
    return { result, rpc };
  }

  it('appelle poll_device_transfer et rend « en attente » sans clé avant la jonction', async () => {
    // Arrange
    results['poll_device_transfer'] = {
      data: [{ source_public_key: null, sealed: false }],
      error: null,
    };

    // Act
    const { result, rpc } = await poll();

    // Assert
    expect(result).toEqual({ status: 'pending', sourcePublicKey: null, sealed: false });
    expect(rpc).toHaveBeenCalledExactlyOnceWith('poll_device_transfer', {
      p_user_id: USER_ID,
      p_session_id: SESSION_ID,
      p_transfer_id: TRANSFER_ID,
    });
    expectNothingReported();
  });

  it('relit la clé de la source depuis \\x… une fois le transfert rejoint et scellé', async () => {
    // Arrange
    results['poll_device_transfer'] = {
      data: [{ source_public_key: `\\x${'ef'.repeat(32)}`, sealed: true }],
      error: null,
    };

    // Act
    const { result } = await poll();

    // Assert
    expect(result).toEqual({ status: 'pending', sourcePublicKey: SOURCE_KEY, sealed: true });
  });

  it('traduit P0002 en not_found, sans rien journaliser', async () => {
    // Arrange
    results['poll_device_transfer'] = { error: dbError('P0002') };

    // Act
    const { result } = await poll();

    // Assert
    expect(result).toEqual({ status: 'not_found' });
    expectNothingReported();
  });

  it.each(['42501', '23514', '40001', 'XX000', ''])(
    'traite le code %j comme une panne, signalée sans détail',
    async (code) => {
      // Arrange
      results['poll_device_transfer'] = { error: dbError(code) };

      // Act
      const { result } = await poll();

      // Assert
      expect(result).toEqual({ status: 'failed' });
      expectReportedWithoutDetail();
    },
  );

  it.each([
    ['aucune ligne', []],
    ['ligne nulle', [null]],
    ['null', null],
    ['état du dépôt manquant', [{ source_public_key: null }]],
    ['état du dépôt non booléen', [{ source_public_key: null, sealed: 'true' }]],
    ['clé de 31 octets', [{ source_public_key: `\\x${'ef'.repeat(31)}`, sealed: false }]],
    ['clé de 33 octets', [{ source_public_key: `\\x${'ef'.repeat(33)}`, sealed: false }]],
    ['clé sans préfixe \\x', [{ source_public_key: 'ef'.repeat(32), sealed: false }]],
    [
      'clé en hexadécimal invalide',
      [{ source_public_key: `\\x${'zz'.repeat(32)}`, sealed: false }],
    ],
    ['clé non textuelle', [{ source_public_key: 42, sealed: false }]],
    ['clé absente (undefined)', [{ sealed: false }]],
  ])('refuse une réponse de forme inattendue (%s) : panne signalée', async (_label, data) => {
    // Arrange
    results['poll_device_transfer'] = { data, error: null };

    // Act
    const { result } = await poll();

    // Assert
    expect(result).toEqual({ status: 'failed' });
    expectReportedWithoutDetail();
  });
});

describe('seal', () => {
  /**
   * Dépose l'enveloppe de test.
   *
   * @returns Le résultat et l'espion de `rpc`.
   */
  async function seal() {
    const { store, rpc } = fakeStore(results);
    const result = await store.seal(USER_ID, SESSION_ID, TRANSFER_ID, ENVELOPE, KEY_ID);
    return { result, rpc };
  }

  it('appelle seal_device_transfer avec l’enveloppe en bytea \\x… et le jeu fourni', async () => {
    // Arrange
    results['seal_device_transfer'] = { data: null, error: null };

    // Act
    const { result, rpc } = await seal();

    // Assert
    expect(result).toBe('sealed');
    expect(rpc).toHaveBeenCalledExactlyOnceWith('seal_device_transfer', {
      p_user_id: USER_ID,
      p_session_id: SESSION_ID,
      p_transfer_id: TRANSFER_ID,
      p_envelope: `\\x${'ab'.repeat(169)}`,
      p_user_key_id: KEY_ID,
    });
    expectNothingReported();
  });

  it.each([
    ['42501', 'forbidden'],
    ['P0002', 'not_found'],
    ['40001', 'stale_keys'],
  ] as const)('traduit %s en %s, sans rien journaliser', async (code, status) => {
    // Arrange
    results['seal_device_transfer'] = { error: dbError(code) };

    // Act
    const { result } = await seal();

    // Assert
    expect(result).toBe(status);
    expectNothingReported();
  });

  it.each(['23514', '22023', 'XX000', ''])(
    'traite le code %j comme une panne, signalée sans détail',
    async (code) => {
      // Arrange
      results['seal_device_transfer'] = { error: dbError(code) };

      // Act
      const { result } = await seal();

      // Assert
      expect(result).toBe('failed');
      expectReportedWithoutDetail();
    },
  );
});

describe('deliver', () => {
  /** Ligne renvoyée par deliver_device_transfer. */
  const ROW = { envelope: `\\x${'ab'.repeat(169)}` };

  /**
   * Relève l'enveloppe du transfert de test.
   *
   * @returns Le résultat et l'espion de `rpc`.
   */
  async function deliver() {
    const { store, rpc } = fakeStore(results);
    const result = await store.deliver(USER_ID, SESSION_ID, TRANSFER_ID);
    return { result, rpc };
  }

  beforeEach(() => {
    results['deliver_device_transfer'] = { data: [ROW], error: null };
  });

  it('appelle deliver_device_transfer et relit l’enveloppe depuis \\x…', async () => {
    // Act
    const { result, rpc } = await deliver();

    // Assert
    expect(result).toEqual({ status: 'delivered', envelope: ENVELOPE });
    expect(rpc).toHaveBeenCalledExactlyOnceWith('deliver_device_transfer', {
      p_user_id: USER_ID,
      p_session_id: SESSION_ID,
      p_transfer_id: TRANSFER_ID,
    });
    expectNothingReported();
  });

  it.each([
    ['P0002', 'not_found'],
    ['23514', 'limit_reached'],
    ['40001', 'stale_keys'],
  ] as const)('traduit %s en %s, sans rien journaliser', async (code, status) => {
    // Arrange
    results['deliver_device_transfer'] = { error: dbError(code) };

    // Act
    const { result } = await deliver();

    // Assert
    expect(result).toEqual({ status });
    expectNothingReported();
  });

  it.each(['42501', '22023', 'XX000', ''])(
    'traite le code %j comme une panne, signalée sans détail',
    async (code) => {
      // Arrange
      results['deliver_device_transfer'] = { error: dbError(code) };

      // Act
      const { result } = await deliver();

      // Assert
      expect(result).toEqual({ status: 'failed' });
      expectReportedWithoutDetail();
    },
  );

  it.each([
    ['168 octets', [{ envelope: `\\x${'ab'.repeat(168)}` }]],
    ['170 octets', [{ envelope: `\\x${'ab'.repeat(170)}` }]],
    ['sans préfixe \\x', [{ envelope: 'ab'.repeat(169) }]],
    ['hexadécimal invalide', [{ envelope: `\\x${'zz'.repeat(169)}` }]],
    ['enveloppe non textuelle', [{ envelope: 42 }]],
    ['sans enveloppe', [{}]],
    ['ligne nulle', [null]],
    ['aucune ligne', []],
    ['deux lignes', [ROW, ROW]],
    ['objet au lieu d’un tableau', ROW],
    ['null', null],
  ])(
    'refuse une réponse de forme inattendue (%s) : panne signalée, aucune enveloppe rendue',
    async (_label, data) => {
      // Arrange
      results['deliver_device_transfer'] = { data, error: null };

      // Act
      const { result } = await deliver();

      // Assert
      expect(result).toEqual({ status: 'failed' });
      expectReportedWithoutDetail();
    },
  );
});

describe('cancel', () => {
  /**
   * Annule le transfert de test.
   *
   * @returns Le résultat et l'espion de `rpc`.
   */
  async function cancel() {
    const { store, rpc } = fakeStore(results);
    const result = await store.cancel(USER_ID, SESSION_ID, TRANSFER_ID);
    return { result, rpc };
  }

  it.each([true, false])(
    'appelle cancel_device_transfer et rend le booléen de la base (%s)',
    async (deleted) => {
      // Arrange
      results['cancel_device_transfer'] = { data: deleted, error: null };

      // Act
      const { result, rpc } = await cancel();

      // Assert
      expect(result).toBe(deleted);
      expect(rpc).toHaveBeenCalledExactlyOnceWith('cancel_device_transfer', {
        p_user_id: USER_ID,
        p_session_id: SESSION_ID,
        p_transfer_id: TRANSFER_ID,
      });
      expectNothingReported();
    },
  );

  it('traduit P0002 (session close) en « rien à annuler », sans rien journaliser', async () => {
    // Arrange
    results['cancel_device_transfer'] = { error: dbError('P0002') };

    // Act
    const { result } = await cancel();

    // Assert
    expect(result).toBe(false);
    expectNothingReported();
  });

  it.each(['42501', '23514', '40001', 'XX000', ''])(
    'traite le code %j comme une panne, signalée sans détail',
    async (code) => {
      // Arrange
      results['cancel_device_transfer'] = { error: dbError(code) };

      // Act
      const { result } = await cancel();

      // Assert
      expect(result).toBe('failed');
      expectReportedWithoutDetail();
    },
  );
});
