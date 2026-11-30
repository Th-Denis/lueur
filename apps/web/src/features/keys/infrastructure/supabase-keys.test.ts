/**
 * Tests des adaptateurs des clés (client utilisateur, sous RLS) et des défis
 * de vérification d'appareil (enveloppes service_role), avec un faux client
 * Supabase (aucune base).
 *
 * Règles protégées :
 * - lectures filtrées sur le compte et la session vérifiés, jeu ACTIF
 *   seulement (`superseded_at` nul) ; bytea relus depuis `\x…`, toute autre
 *   forme est une panne ;
 * - `42501` (RLS) = refus, `23505` = conflit pour les clés mais sauvegarde
 *   « déjà écrite » (dépôt idempotent) ; tout autre code = panne signalée par
 *   l'événement fermé `key_store_unavailable`, sans le message de la base
 *   (règle 5) ;
 * - défis : consommation booléenne stricte, toute autre réponse est une panne
 *   (jamais un défi « consommé » par défaut) ;
 * - remise de la sauvegarde (3c-2) : P0002 = introuvable, 23514 = limite du
 *   compte, toute autre erreur ou toute ligne de forme inattendue (enveloppe
 *   qui n'est pas un bytea de 169 octets, paramètres Argon2id hors bornes,
 *   zéro ou plusieurs lignes) = panne : rien de douteux ne part vers le
 *   navigateur ;
 * - reprise d'une inscription abandonnée (3c-2) : 42501 = refus générique.
 * Les tests d'accès réels (RLS, enveloppes) sont en pgTAP.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { VerifiedSession } from '../../auth/application/ports';
import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import type { FirstKeySet } from '../application/ports';
import { createSupabaseDeviceVerification, createSupabaseKeyRepository } from './supabase-keys';

/** Résultat simulé d'une requête PostgREST. */
interface QueryResult {
  readonly data?: unknown;
  readonly error: { code: string; message: string } | null;
}

/** Résultats simulés, par opération. */
interface FakeResults {
  keySelect: QueryResult;
  deviceSelect: QueryResult;
  backupSelect: QueryResult;
  keyInsert: QueryResult;
  backupInsert: QueryResult;
}

/** Opération enregistrée par le faux client. */
interface Operation {
  readonly table: string;
  readonly op: 'select' | 'insert';
  readonly args: unknown[];
  readonly filters: string[];
}

/** Session de test. */
const SESSION: VerifiedSession = {
  userId: '0190f0f0-0000-7000-8000-000000000001',
  sessionId: '0190f0f0-0000-7000-8000-0000000000aa',
  authenticationMethods: [],
  assuranceLevel: 'aal1',
};

/** Identifiant du jeu actif. */
const KEY_ID = '0190f0f0-0000-7000-8000-0000000000c1';

/** Jeu de clés de test (octets lisibles en hexadécimal). */
const KEY_SET: FirstKeySet = {
  encryptionPublicKey: new Uint8Array(32).fill(0x01),
  signingPublicKey: new Uint8Array(32).fill(0x02),
  backupEnvelope: new Uint8Array(169).fill(0x03),
  kdfParams: {
    algorithm: 'argon2id13',
    opsLimit: 3,
    memLimitBytes: 67_108_864,
    salt: '00112233445566778899aabbccddeeff',
  },
};

/**
 * Bytea PostgREST de `length` octets identiques.
 *
 * @param byte - Octet répété (deux chiffres hexadécimaux).
 * @param length - Nombre d'octets.
 * @returns Le texte `\x…`.
 */
function bytea(byte: string, length = 32): string {
  return `\\x${byte.repeat(length)}`;
}

/** Erreur de base factice dont le message ne doit jamais sortir. */
const dbError = (code: string) => ({ code, message: `détail interne ${code}` });

/**
 * Faux client utilisateur : enregistre les opérations (et leurs filtres) et
 * renvoie les résultats réglés.
 *
 * @param results - Résultats à renvoyer.
 * @returns Le client et le journal des opérations.
 */
function fakeUserClient(results: FakeResults) {
  const operations: Operation[] = [];
  const selectResult = (table: string): QueryResult => {
    if (table === 'user_keys') return results.keySelect;
    if (table === 'devices') return results.deviceSelect;
    return results.backupSelect;
  };
  const from = (table: string) => ({
    insert: (...args: unknown[]) => {
      operations.push({ table, op: 'insert', args, filters: [] });
      return Promise.resolve(table === 'user_keys' ? results.keyInsert : results.backupInsert);
    },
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
          operations.push({ table, op: 'select', args: [columns], filters });
          return Promise.resolve(selectResult(table));
        },
      };
      return builder;
    },
  });
  return { client: { from } as unknown as LueurSupabaseClient, operations };
}

let results: FakeResults;
let errorOutput: MockInstance<typeof console.error>;

beforeEach(() => {
  results = {
    keySelect: {
      data: { id: KEY_ID, enc_public_key: bytea('01'), sign_public_key: bytea('02') },
      error: null,
    },
    deviceSelect: { data: { verified_at: null }, error: null },
    backupSelect: { data: null, error: null },
    keyInsert: { error: null },
    backupInsert: { error: null },
  };
  errorOutput = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * Vérifie qu'une seule panne a été signalée, par l'événement fermé, sans
 * aucun détail de la base.
 */
function expectReportedWithoutDetail(): void {
  expect(errorOutput).toHaveBeenCalledOnce();
  const line = String(errorOutput.mock.calls[0]?.[0]);
  expect(JSON.parse(line)).toMatchObject({ level: 'error', event: 'key_store_unavailable' });
  expect(line).not.toContain('détail interne');
}

describe('getStatus', () => {
  /**
   * Lit l'état avec le faux client.
   *
   * @returns L'état et les opérations effectuées.
   */
  async function readStatus() {
    const { client, operations } = fakeUserClient(results);
    const status = await createSupabaseKeyRepository(client).getStatus(SESSION);
    return { status, operations };
  }

  it('lit le jeu ACTIF du compte, l’appareil de la session, puis la sauvegarde de ce jeu', async () => {
    // Act
    const { operations } = await readStatus();

    // Assert
    expect(operations).toEqual([
      {
        table: 'user_keys',
        op: 'select',
        args: ['id, enc_public_key, sign_public_key'],
        filters: [`user_id=${SESSION.userId}`, 'superseded_at is null'],
      },
      {
        table: 'devices',
        op: 'select',
        args: ['verified_at'],
        filters: [`session_id=${SESSION.sessionId}`],
      },
      {
        table: 'user_key_backups',
        op: 'select',
        args: ['user_key_id'],
        filters: [`user_key_id=${KEY_ID}`],
      },
    ]);
  });

  it('relit les clés publiques depuis les bytea \\x…', async () => {
    // Act
    const { status } = await readStatus();

    // Assert
    expect(status).toEqual({
      activeSigningPublicKey: new Uint8Array(32).fill(0x02),
      activeEncryptionPublicKey: new Uint8Array(32).fill(0x01),
      backupStored: false,
      deviceVerified: false,
    });
  });

  it('signale la sauvegarde présente et l’appareil vérifié', async () => {
    // Arrange
    results.backupSelect = { data: { user_key_id: KEY_ID }, error: null };
    results.deviceSelect = { data: { verified_at: '2026-12-01T09:00:00Z' }, error: null };

    // Act
    const { status } = await readStatus();

    // Assert
    expect(status).toMatchObject({ backupStored: true, deviceVerified: true });
  });

  it('traite une sauvegarde invisible (RLS, appareil non vérifié) comme absente, sans panne', async () => {
    // Arrange : la RLS masque la ligne, PostgREST renvoie « aucune ligne ».
    results.backupSelect = { data: null, error: null };

    // Act
    const { status } = await readStatus();

    // Assert
    expect(status?.backupStored).toBe(false);
    expect(errorOutput).not.toHaveBeenCalled();
  });

  it('sans jeu publié : clés nulles, sans lire de sauvegarde', async () => {
    // Arrange
    results.keySelect = { data: null, error: null };
    results.deviceSelect = { data: { verified_at: '2026-12-01T09:00:00Z' }, error: null };

    // Act
    const { status, operations } = await readStatus();

    // Assert
    expect(status).toEqual({
      activeSigningPublicKey: null,
      activeEncryptionPublicKey: null,
      backupStored: false,
      deviceVerified: true,
    });
    expect(operations.some((operation) => operation.table === 'user_key_backups')).toBe(false);
  });

  it('appareil introuvable pour la session : non vérifié', async () => {
    // Arrange
    results.deviceSelect = { data: null, error: null };

    // Act + Assert
    expect((await readStatus()).status?.deviceVerified).toBe(false);
  });

  it.each(['keySelect', 'deviceSelect', 'backupSelect'] as const)(
    'renvoie null sur une erreur de %s, signalée sans détail',
    async (operation) => {
      // Arrange
      results[operation] = { data: null, error: dbError('42501') };

      // Act
      const { status } = await readStatus();

      // Assert
      expect(status).toBeNull();
      expectReportedWithoutDetail();
    },
  );

  it.each([
    ['sans préfixe \\x', { sign_public_key: '02'.repeat(32) }],
    ['hexadécimal invalide', { enc_public_key: '\\xzz' }],
    ['valeur non textuelle', { sign_public_key: 42 }],
    ['valeur absente', { enc_public_key: null }],
  ])('renvoie null sur un bytea inattendu (%s)', async (_label, override) => {
    // Arrange
    results.keySelect = {
      data: { id: KEY_ID, enc_public_key: bytea('01'), sign_public_key: bytea('02'), ...override },
      error: null,
    };

    // Act
    const { status } = await readStatus();

    // Assert
    expect(status).toBeNull();
    expectReportedWithoutDetail();
  });
});

describe('insertKeySet', () => {
  /**
   * Publie le jeu de test avec le faux client.
   *
   * @returns Le résultat et les opérations effectuées.
   */
  async function insert() {
    const { client, operations } = fakeUserClient(results);
    const result = await createSupabaseKeyRepository(client).insertKeySet(SESSION, KEY_SET);
    return { result, operations };
  }

  it('n’insère que les clés PUBLIQUES, au nom du compte de la session, en bytea', async () => {
    // Act
    const { result, operations } = await insert();

    // Assert
    expect(result).toBe('written');
    expect(operations).toEqual([
      {
        table: 'user_keys',
        op: 'insert',
        args: [
          {
            user_id: SESSION.userId,
            enc_public_key: bytea('01'),
            sign_public_key: bytea('02'),
          },
        ],
        filters: [],
      },
    ]);
  });

  it.each([
    ['42501', 'refused'],
    ['23505', 'conflict'],
  ] as const)('traduit %s en %s, sans signaler de panne', async (code, expected) => {
    // Arrange
    results.keyInsert = { error: dbError(code) };

    // Act
    const { result } = await insert();

    // Assert
    expect(result).toBe(expected);
    expect(errorOutput).not.toHaveBeenCalled();
  });

  it.each(['23514', '23503', '08006', ''])(
    'traduit un autre code (%j) en panne signalée sans détail',
    async (code) => {
      // Arrange
      results.keyInsert = { error: dbError(code) };

      // Act
      const { result } = await insert();

      // Assert
      expect(result).toBe('failed');
      expectReportedWithoutDetail();
    },
  );
});

describe('insertBackup', () => {
  /**
   * Dépose la sauvegarde de test avec le faux client.
   *
   * @returns Le résultat et les opérations effectuées.
   */
  async function insert() {
    const { client, operations } = fakeUserClient(results);
    const result = await createSupabaseKeyRepository(client).insertBackup(SESSION, KEY_SET);
    return { result, operations };
  }

  it('rattache la sauvegarde CHIFFRÉE au jeu actif du compte de la session', async () => {
    // Act
    const { result, operations } = await insert();

    // Assert
    expect(result).toBe('written');
    expect(operations).toEqual([
      {
        table: 'user_keys',
        op: 'select',
        args: ['id'],
        filters: [`user_id=${SESSION.userId}`, 'superseded_at is null'],
      },
      {
        table: 'user_key_backups',
        op: 'insert',
        args: [
          {
            user_key_id: KEY_ID,
            encrypted_private_key_backup: bytea('03', 169),
            kdf_params: KEY_SET.kdfParams,
          },
        ],
        filters: [],
      },
    ]);
  });

  it('traite 23505 (sauvegarde déjà déposée) comme écrite, sans panne', async () => {
    // Arrange
    results.backupInsert = { error: dbError('23505') };

    // Act
    const { result } = await insert();

    // Assert
    expect(result).toBe('written');
    expect(errorOutput).not.toHaveBeenCalled();
  });

  it('traduit 42501 en refus, sans signaler de panne', async () => {
    // Arrange
    results.backupInsert = { error: dbError('42501') };

    // Act
    const { result } = await insert();

    // Assert
    expect(result).toBe('refused');
    expect(errorOutput).not.toHaveBeenCalled();
  });

  it.each(['23514', '23503', '08006'])(
    'traduit un autre code (%j) en panne signalée sans détail',
    async (code) => {
      // Arrange
      results.backupInsert = { error: dbError(code) };

      // Act
      const { result } = await insert();

      // Assert
      expect(result).toBe('failed');
      expectReportedWithoutDetail();
    },
  );

  it.each<[string, QueryResult]>([
    ['aucun jeu actif', { data: null, error: null }],
    ['erreur de lecture', { data: null, error: dbError('42501') }],
  ])('échoue sans rien insérer (%s)', async (_label, keySelect) => {
    // Arrange
    results.keySelect = keySelect;

    // Act
    const { result, operations } = await insert();

    // Assert
    expect(result).toBe('failed');
    expect(operations.some((operation) => operation.op === 'insert')).toBe(false);
    expectReportedWithoutDetail();
  });
});

describe('createSupabaseDeviceVerification', () => {
  /** Défi de test. */
  const CHALLENGE = new Uint8Array(32).fill(0xab);

  /**
   * Faux client service_role.
   *
   * @param result - Résultat renvoyé par `rpc`.
   * @returns Le client et l'espion de `rpc`.
   */
  function fakeServiceClient(result: QueryResult) {
    const rpc = vi.fn<(name: string, args: Record<string, unknown>) => Promise<QueryResult>>(() =>
      Promise.resolve(result),
    );
    return {
      verification: createSupabaseDeviceVerification({ rpc } as unknown as LueurSupabaseClient),
      rpc,
    };
  }

  describe('issueChallenge', () => {
    it('enregistre le défi en bytea pour le compte et la session donnés', async () => {
      // Arrange
      const { verification, rpc } = fakeServiceClient({ data: null, error: null });

      // Act
      const issued = await verification.issueChallenge(
        SESSION.userId,
        SESSION.sessionId,
        CHALLENGE,
      );

      // Assert
      expect(issued).toBe(true);
      expect(rpc).toHaveBeenCalledExactlyOnceWith('issue_device_challenge', {
        p_user_id: SESSION.userId,
        p_session_id: SESSION.sessionId,
        p_challenge: bytea('ab'),
      });
    });

    it('renvoie false sur une erreur, signalée sans détail', async () => {
      // Arrange
      const { verification } = fakeServiceClient({ data: null, error: dbError('P0002') });

      // Act + Assert
      await expect(
        verification.issueChallenge(SESSION.userId, SESSION.sessionId, CHALLENGE),
      ).resolves.toBe(false);
      expectReportedWithoutDetail();
    });
  });

  describe('consumeChallenge', () => {
    it('consomme le défi du compte et de la session donnés', async () => {
      // Arrange
      const { verification, rpc } = fakeServiceClient({ data: true, error: null });

      // Act
      const consumed = await verification.consumeChallenge(
        SESSION.userId,
        SESSION.sessionId,
        CHALLENGE,
      );

      // Assert
      expect(consumed).toBe('consumed');
      expect(rpc).toHaveBeenCalledExactlyOnceWith('consume_device_challenge', {
        p_user_id: SESSION.userId,
        p_session_id: SESSION.sessionId,
        p_challenge: bytea('ab'),
      });
      expect(errorOutput).not.toHaveBeenCalled();
    });

    it('traduit false en défi invalide, sans panne', async () => {
      // Arrange
      const { verification } = fakeServiceClient({ data: false, error: null });

      // Act + Assert
      await expect(
        verification.consumeChallenge(SESSION.userId, SESSION.sessionId, CHALLENGE),
      ).resolves.toBe('invalid');
      expect(errorOutput).not.toHaveBeenCalled();
    });

    it.each<[string, QueryResult]>([
      ['null', { data: null, error: null }],
      ['texte « true »', { data: 'true', error: null }],
      ['nombre 1', { data: 1, error: null }],
      ['tableau', { data: [true], error: null }],
      ['erreur avec true', { data: true, error: dbError('08006') }],
    ])(
      'traduit une réponse inattendue (%s) en panne, jamais en défi consommé',
      async (_label, result) => {
        // Arrange
        const { verification } = fakeServiceClient(result);

        // Act
        const consumed = await verification.consumeChallenge(
          SESSION.userId,
          SESSION.sessionId,
          CHALLENGE,
        );

        // Assert
        expect(consumed).toBe('failed');
        expectReportedWithoutDetail();
      },
    );
  });

  describe('activeKeyBackupExists', () => {
    it.each([true, false])(
      'renvoie la réponse booléenne de la base (%s) pour le compte donné, sans panne',
      async (exists) => {
        // Arrange
        const { verification, rpc } = fakeServiceClient({ data: exists, error: null });

        // Act
        const result = await verification.activeKeyBackupExists(SESSION.userId);

        // Assert
        expect(result).toBe(exists);
        expect(rpc).toHaveBeenCalledExactlyOnceWith('active_key_backup_exists', {
          p_user_id: SESSION.userId,
        });
        expect(errorOutput).not.toHaveBeenCalled();
      },
    );

    it.each<[string, QueryResult]>([
      ['null', { data: null, error: null }],
      ['texte « true »', { data: 'true', error: null }],
      ['nombre 1', { data: 1, error: null }],
      ['tableau', { data: [true], error: null }],
      ['erreur avec true', { data: true, error: dbError('42501') }],
      ['erreur avec false', { data: false, error: dbError('08006') }],
    ])(
      'traduit une réponse inattendue (%s) en null, signalée sans détail',
      async (_label, result) => {
        // Arrange
        const { verification } = fakeServiceClient(result);

        // Act
        const exists = await verification.activeKeyBackupExists(SESSION.userId);

        // Assert
        expect(exists).toBeNull();
        expectReportedWithoutDetail();
      },
    );
  });

  describe('markDeviceVerified', () => {
    it('marque l’appareil de la session donnée', async () => {
      // Arrange
      const { verification, rpc } = fakeServiceClient({ data: null, error: null });

      // Act
      const marked = await verification.markDeviceVerified(SESSION.userId, SESSION.sessionId);

      // Assert
      expect(marked).toBe(true);
      expect(rpc).toHaveBeenCalledExactlyOnceWith('mark_device_verified', {
        p_user_id: SESSION.userId,
        p_session_id: SESSION.sessionId,
      });
    });

    it('renvoie false sur une erreur, signalée sans détail', async () => {
      // Arrange
      const { verification } = fakeServiceClient({ data: null, error: dbError('42501') });

      // Act + Assert
      await expect(
        verification.markDeviceVerified(SESSION.userId, SESSION.sessionId),
      ).resolves.toBe(false);
      expectReportedWithoutDetail();
    });
  });

  describe('deliverKeyBackup', () => {
    /** Paramètres Argon2id valides, tels que renvoyés par la base (jsonb). */
    const KDF_PARAMS = {
      algorithm: 'argon2id13',
      opsLimit: 3,
      memLimitBytes: 67_108_864,
      salt: '00112233445566778899aabbccddeeff',
    } as const;

    /** Ligne renvoyée par `deliver_key_backup` (fonction SETOF : un tableau). */
    const ROW = { encrypted_private_key_backup: bytea('03', 169), kdf_params: KDF_PARAMS };

    it('remet l’enveloppe relue du bytea et les paramètres, pour le compte et la session donnés', async () => {
      // Arrange
      const { verification, rpc } = fakeServiceClient({ data: [ROW], error: null });

      // Act
      const delivery = await verification.deliverKeyBackup(SESSION.userId, SESSION.sessionId);

      // Assert
      expect(delivery).toEqual({
        status: 'delivered',
        backup: { envelope: new Uint8Array(169).fill(0x03), kdfParams: KDF_PARAMS },
      });
      expect(rpc).toHaveBeenCalledExactlyOnceWith('deliver_key_backup', {
        p_user_id: SESSION.userId,
        p_session_id: SESSION.sessionId,
      });
      expect(errorOutput).not.toHaveBeenCalled();
    });

    it.each([
      ['P0002', 'not_found'],
      ['23514', 'limit_reached'],
    ] as const)('traduit %s en %s, sans signaler de panne', async (code, status) => {
      // Arrange : même avec une ligne, l'erreur l'emporte.
      const { verification } = fakeServiceClient({ data: [ROW], error: dbError(code) });

      // Act
      const delivery = await verification.deliverKeyBackup(SESSION.userId, SESSION.sessionId);

      // Assert
      expect(delivery).toEqual({ status });
      expect(errorOutput).not.toHaveBeenCalled();
    });

    it.each(['42501', '08006', '22023', 'PGRST116'])(
      'traduit toute autre erreur (%s) en panne, signalée sans détail ni sauvegarde',
      async (code) => {
        // Arrange
        const { verification } = fakeServiceClient({ data: [ROW], error: dbError(code) });

        // Act
        const delivery = await verification.deliverKeyBackup(SESSION.userId, SESSION.sessionId);

        // Assert
        expect(delivery).toEqual({ status: 'failed' });
        expectReportedWithoutDetail();
      },
    );

    it.each<[string, unknown]>([
      ['aucune ligne', []],
      ['deux lignes', [ROW, ROW]],
      ['null', null],
      ['objet seul au lieu d’un tableau', ROW],
      ['ligne null', [null]],
      ['ligne texte', ['texte']],
      ['enveloppe absente', [{ kdf_params: KDF_PARAMS }]],
      ['enveloppe de 168 octets', [{ ...ROW, encrypted_private_key_backup: bytea('03', 168) }]],
      ['enveloppe de 170 octets', [{ ...ROW, encrypted_private_key_backup: bytea('03', 170) }]],
      ['enveloppe sans préfixe \\x', [{ ...ROW, encrypted_private_key_backup: '03'.repeat(169) }]],
      [
        'enveloppe en hexadécimal majuscule',
        [{ ...ROW, encrypted_private_key_backup: `\\x${'AB'.repeat(169)}` }],
      ],
      [
        'enveloppe hexadécimale impaire',
        [{ ...ROW, encrypted_private_key_backup: `${bytea('03', 169)}0` }],
      ],
      ['enveloppe en tableau d’octets', [{ ...ROW, encrypted_private_key_backup: [3, 3, 3] }]],
      ['paramètres absents', [{ encrypted_private_key_backup: ROW.encrypted_private_key_backup }]],
      ['paramètres en texte JSON', [{ ...ROW, kdf_params: JSON.stringify(KDF_PARAMS) }]],
      ['opsLimit affaibli', [{ ...ROW, kdf_params: { ...KDF_PARAMS, opsLimit: 1 } }]],
      ['mémoire affaiblie', [{ ...ROW, kdf_params: { ...KDF_PARAMS, memLimitBytes: 8_388_608 } }]],
      ['autre algorithme', [{ ...ROW, kdf_params: { ...KDF_PARAMS, algorithm: 'scrypt' } }]],
      ['sel trop court', [{ ...ROW, kdf_params: { ...KDF_PARAMS, salt: '0011' } }]],
      ['champ inconnu', [{ ...ROW, kdf_params: { ...KDF_PARAMS, extra: true } }]],
    ])(
      'refuse une ligne de forme inattendue (%s) : panne, aucune sauvegarde remise',
      async (_label, data) => {
        // Arrange
        const { verification } = fakeServiceClient({ data, error: null });

        // Act
        const delivery = await verification.deliverKeyBackup(SESSION.userId, SESSION.sessionId);

        // Assert
        expect(delivery).toEqual({ status: 'failed' });
        expect(delivery).not.toHaveProperty('backup');
        expectReportedWithoutDetail();
      },
    );
  });

  describe('resetAbandonedSignup', () => {
    it('réinitialise pour le compte et la session donnés', async () => {
      // Arrange
      const { verification, rpc } = fakeServiceClient({ data: null, error: null });

      // Act
      const reset = await verification.resetAbandonedSignup(SESSION.userId, SESSION.sessionId);

      // Assert
      expect(reset).toBe('reset');
      expect(rpc).toHaveBeenCalledExactlyOnceWith('reset_abandoned_signup', {
        p_user_id: SESSION.userId,
        p_session_id: SESSION.sessionId,
      });
      expect(errorOutput).not.toHaveBeenCalled();
    });

    it('traduit 42501 en refus, sans signaler de panne', async () => {
      // Arrange
      const { verification } = fakeServiceClient({ data: null, error: dbError('42501') });

      // Act + Assert
      await expect(
        verification.resetAbandonedSignup(SESSION.userId, SESSION.sessionId),
      ).resolves.toBe('refused');
      expect(errorOutput).not.toHaveBeenCalled();
    });

    it.each(['P0002', '23514', '08006'])(
      'traduit toute autre erreur (%s) en panne, signalée sans détail',
      async (code) => {
        // Arrange
        const { verification } = fakeServiceClient({ data: null, error: dbError(code) });

        // Act + Assert
        await expect(
          verification.resetAbandonedSignup(SESSION.userId, SESSION.sessionId),
        ).resolves.toBe('failed');
        expectReportedWithoutDetail();
      },
    );
  });
});
