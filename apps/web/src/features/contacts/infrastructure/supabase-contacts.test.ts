/**
 * Tests des adaptateurs Supabase des contacts (étape 4b, ADR 0013), avec de
 * faux clients (aucune base).
 *
 * Règles protégées :
 * - lecture (client utilisateur, RLS) : colonnes toujours NOMMÉES (jamais de
 *   `select *`, qui renvoie 42501 sur `user_keys` et lirait des colonnes non
 *   prévues) ; contacts du compte, invitations reçues en attente ; lectures
 *   bornées ; pseudos joints depuis `contact_profiles` ; une ligne dont le
 *   pseudo n'est pas visible est ignorée ; toute erreur → `null` et code
 *   technique fermé, sans message de la base (règle 5) ;
 * - écritures (service_role) : identité et session tirées de la session
 *   vérifiée ; voie email OU pseudo, jamais les deux ; codes SQLSTATE 42501 →
 *   `forbidden`, 23514 → `throttled` (envoi), P0002 → `not_found` (réponses),
 *   tout autre code → panne signalée sans détail ; l'envoi renvoie toujours
 *   `processed` seul, quelle que soit la valeur renvoyée par la base (aucun
 *   compte à prévenir depuis l'étape 8b-1, ADR 0023, D2) ; retrait `false` →
 *   `not_found` ;
 * - étape 4c : jeu de clés ACTIF du contact et vérification stockée convertis
 *   de `\x` hexadécimal en base64url ; toute valeur de forme ou de taille
 *   inattendue devient `null` (jamais envoyée telle quelle au navigateur) ;
 *   le jeu d'un autre compte n'est jamais attribué au contact ;
 *   `set_contact_verification` reçoit la signature en `\x` hexadécimal,
 *   `false` → `not_found`, codes traduits sans détail ni signature au journal.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { VerifiedSession } from '../../auth/application/ports';
import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import { createSupabaseContactDirectory, createSupabaseContactWriter } from './supabase-contacts';

/** Session de test. */
const SESSION: VerifiedSession = {
  userId: '0190f0f0-0000-7000-8000-000000000001',
  sessionId: '0190f0f0-0000-7000-8000-0000000000aa',
  authenticationMethods: [],
  assuranceLevel: 'aal1',
};
/** Comptes et invitation de test. */
const BEA = '0190f0f0-0000-7000-8000-0000000000c2';
const MARC = '0190f0f0-0000-7000-8000-0000000000c3';
const HIDDEN = '0190f0f0-0000-7000-8000-0000000000c9';
const INVITATION_ID = '0190f0f0-0000-7000-8000-0000000000e1';
const HIDDEN_INVITATION_ID = '0190f0f0-0000-7000-8000-0000000000e9';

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
 * Faux client utilisateur : enregistre les lectures et renvoie le résultat
 * réglé pour chaque table.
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
      };
      return chain;
    },
  });
  return { client: { from } as unknown as LueurSupabaseClient, reads };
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

/** Résultats nominaux des quatre lectures (sans clés ni vérification). */
function nominalReads(): Record<string, QueryResult> {
  return {
    contacts: {
      data: [
        { contact_id: BEA, verified_key_id: null, verification_signature: null },
        { contact_id: HIDDEN, verified_key_id: null, verification_signature: null },
      ],
      error: null,
    },
    user_keys: { data: [], error: null },
    contact_invitations: {
      data: [
        { id: INVITATION_ID, inviter_id: MARC },
        { id: HIDDEN_INVITATION_ID, inviter_id: HIDDEN },
      ],
      error: null,
    },
    contact_profiles: {
      data: [
        { user_id: BEA, pseudo: 'bea' },
        { user_id: MARC, pseudo: 'marc' },
        // Lignes incomplètes de la vue : jamais affichées.
        { user_id: HIDDEN, pseudo: null },
        { user_id: null, pseudo: 'fantome' },
      ],
      error: null,
    },
  };
}

describe('createSupabaseContactDirectory', () => {
  it('joint les pseudos aux contacts et aux invitations reçues', async () => {
    // Arrange
    const { client } = fakeUserClient(nominalReads());

    // Act
    const overview = await createSupabaseContactDirectory(client).readOverview(SESSION);

    // Assert : les lignes sans pseudo visible sont ignorées.
    expect(overview).toEqual({
      contacts: [{ userId: BEA, pseudo: 'bea', keys: null, verification: null }],
      invitations: [{ id: INVITATION_ID, inviterPseudo: 'marc' }],
    });
    expect(technicalOutput()).toBe('');
  });

  it('nomme ses colonnes et filtre sur le compte de la session', async () => {
    // Arrange
    const { client, reads } = fakeUserClient(nominalReads());

    // Act
    await createSupabaseContactDirectory(client).readOverview(SESSION);

    // Assert
    expect(reads).toEqual([
      {
        table: 'contacts',
        columns: 'contact_id, verified_key_id, verification_signature',
        filters: [`owner_id=${SESSION.userId}`, 'limit 500'],
      },
      {
        table: 'contact_invitations',
        columns: 'id, inviter_id',
        filters: [
          `invitee_id=${SESSION.userId}`,
          'status=pending',
          'order created_at {"ascending":false}',
          'limit 100',
        ],
      },
      { table: 'contact_profiles', columns: 'user_id, pseudo', filters: ['limit 600'] },
      {
        table: 'user_keys',
        columns: 'id, user_id, enc_public_key, sign_public_key',
        filters: ['superseded_at is null', 'limit 501'],
      },
    ]);
    for (const read of reads) {
      expect(read.columns).not.toContain('*');
    }
  });

  it('ne lit jamais le fuseau, l’email ni les invitations envoyées', async () => {
    // Arrange
    const { client, reads } = fakeUserClient(nominalReads());

    // Act
    await createSupabaseContactDirectory(client).readOverview(SESSION);

    // Assert
    const columns = reads.map((read) => read.columns).join(',');
    expect(columns).not.toMatch(/timezone|email|invitee_id/);
    expect(reads.flatMap((read) => read.filters)).not.toContain(`inviter_id=${SESSION.userId}`);
  });

  it.each(['contacts', 'contact_invitations', 'contact_profiles', 'user_keys'])(
    'renvoie null et un code fermé si la lecture de %s échoue',
    async (table) => {
      // Arrange
      const { client } = fakeUserClient({
        ...nominalReads(),
        [table]: { data: null, error: dbError('42501') },
      });

      // Act
      const overview = await createSupabaseContactDirectory(client).readOverview(SESSION);

      // Assert
      expect(overview).toBeNull();
      expect(technicalEvents()).toEqual(['contact_store_unavailable']);
      expect(technicalOutput()).not.toContain('détail interne');
    },
  );
});

describe('createSupabaseContactWriter : envoi', () => {
  it('appelle send_contact_invitation par pseudo, sans paramètre email', async () => {
    // Arrange
    const { client, calls } = fakeServiceClient({ data: BEA, error: null });

    // Act
    const result = await createSupabaseContactWriter(client).sendInvitation(SESSION, {
      kind: 'pseudo',
      pseudo: 'bea',
    });

    // Assert : aucun identifiant du compte visé dans le résultat, même si la
    // base en renvoyait un (anti-énumération, ADR 0023, D2).
    expect(result).toEqual({ outcome: 'processed' });
    expect(JSON.stringify(result)).not.toContain(BEA);
    expect(calls).toEqual([
      {
        name: 'send_contact_invitation',
        args: {
          p_inviter_id: SESSION.userId,
          p_session_id: SESSION.sessionId,
          p_invitee_pseudo: 'bea',
        },
      },
    ]);
  });

  it('appelle send_contact_invitation par email, sans paramètre pseudo', async () => {
    // Arrange
    const { client, calls } = fakeServiceClient({ data: BEA, error: null });

    // Act
    await createSupabaseContactWriter(client).sendInvitation(SESSION, {
      kind: 'email',
      email: 'bea@exemple.test',
    });

    // Assert
    expect(calls[0]?.args).toEqual({
      p_inviter_id: SESSION.userId,
      p_session_id: SESSION.sessionId,
      p_invitee_email: 'bea@exemple.test',
    });
  });

  it.each([
    ['NULL (toujours renvoyé depuis l’étape 8b-1)', null],
    ['une valeur qui n’est pas un texte', 42],
    ['un identifiant de compte (ancienne forme)', BEA],
  ])('renvoie processed seul quand la base renvoie %s', async (_label, data) => {
    // Arrange
    const { client } = fakeServiceClient({ data, error: null });

    // Act
    const result = await createSupabaseContactWriter(client).sendInvitation(SESSION, {
      kind: 'pseudo',
      pseudo: 'bea',
    });

    // Assert
    expect(result).toEqual({ outcome: 'processed' });
  });

  it.each([
    ['42501', { outcome: 'forbidden' }, []],
    ['23514', { outcome: 'throttled' }, []],
    ['P0002', { outcome: 'failed' }, []],
    ['22023', { outcome: 'failed' }, ['contact_store_unavailable']],
    ['XX000', { outcome: 'failed' }, ['contact_store_unavailable']],
  ] as const)('traduit le code %s', async (code, expected, events) => {
    // Arrange
    const { client } = fakeServiceClient({ data: null, error: dbError(code) });

    // Act
    const result = await createSupabaseContactWriter(client).sendInvitation(SESSION, {
      kind: 'pseudo',
      pseudo: 'bea',
    });

    // Assert
    expect(result).toEqual(expected);
    if (code !== 'P0002') {
      expect(technicalEvents()).toEqual(events);
    }
    expect(technicalOutput()).not.toContain('détail interne');
    expect(technicalOutput()).not.toContain('bea');
  });
});

/** Réponses à une invitation : méthode et fonction de la base. */
const RESPONSES = [
  ['acceptInvitation', 'accept_contact_invitation'],
  ['declineInvitation', 'decline_contact_invitation'],
] as const;

describe.each(RESPONSES)('createSupabaseContactWriter : %s', (method, rpcName) => {
  it(`appelle ${rpcName} avec la session vérifiée`, async () => {
    // Arrange
    const { client, calls } = fakeServiceClient({ data: MARC, error: null });

    // Act
    const result = await createSupabaseContactWriter(client)[method](SESSION, INVITATION_ID);

    // Assert
    expect(result).toBe('done');
    expect(calls).toEqual([
      {
        name: rpcName,
        args: {
          p_user_id: SESSION.userId,
          p_session_id: SESSION.sessionId,
          p_invitation_id: INVITATION_ID,
        },
      },
    ]);
  });

  it.each([
    ['42501', 'forbidden', []],
    ['P0002', 'not_found', []],
    ['22023', 'failed', ['contact_store_unavailable']],
    ['XX000', 'failed', ['contact_store_unavailable']],
  ] as const)('traduit le code %s', async (code, expected, events) => {
    // Arrange
    const { client } = fakeServiceClient({ data: null, error: dbError(code) });

    // Act
    const result = await createSupabaseContactWriter(client)[method](SESSION, INVITATION_ID);

    // Assert
    expect(result).toBe(expected);
    expect(technicalEvents()).toEqual(events);
    expect(technicalOutput()).not.toContain('détail interne');
  });
});

describe('createSupabaseContactWriter : retrait', () => {
  it('appelle remove_contact avec la session vérifiée ; true → done', async () => {
    // Arrange
    const { client, calls } = fakeServiceClient({ data: true, error: null });

    // Act
    const result = await createSupabaseContactWriter(client).removeContact(SESSION, BEA);

    // Assert
    expect(result).toBe('done');
    expect(calls).toEqual([
      {
        name: 'remove_contact',
        args: { p_user_id: SESSION.userId, p_session_id: SESSION.sessionId, p_contact_id: BEA },
      },
    ]);
  });

  it('traduit false (pas un contact, ou compte d’un tiers) en not_found', async () => {
    // Arrange
    const { client } = fakeServiceClient({ data: false, error: null });

    // Act + Assert
    await expect(createSupabaseContactWriter(client).removeContact(SESSION, BEA)).resolves.toBe(
      'not_found',
    );
    expect(technicalOutput()).toBe('');
  });

  it.each([
    ['42501', 'forbidden', []],
    ['P0002', 'not_found', []],
    ['XX000', 'failed', ['contact_store_unavailable']],
  ] as const)('traduit le code %s', async (code, expected, events) => {
    // Arrange
    const { client } = fakeServiceClient({ data: null, error: dbError(code) });

    // Act
    const result = await createSupabaseContactWriter(client).removeContact(SESSION, BEA);

    // Assert
    expect(result).toBe(expected);
    expect(technicalEvents()).toEqual(events);
  });
});

/**
 * bytea tel que PostgREST le renvoie : `\x` suivi d'hexadécimal.
 *
 * @param bytes - Octets.
 * @returns Le texte `\x…`.
 */
function bytea(bytes: Uint8Array): string {
  return `\\x${Buffer.from(bytes).toString('hex')}`;
}

/**
 * Octets de taille donnée, remplis d'une valeur.
 *
 * @param length - Taille.
 * @param value - Valeur.
 * @returns Les octets.
 */
function filled(length: number, value: number): Uint8Array {
  return new Uint8Array(length).fill(value);
}

/** Jeu de clés actif de BEA (étape 4c) et jeu du compte de la session. */
const BEA_KEY_ID = '0190f0f0-0000-7000-8000-0000000000f2';
const OWN_KEY_ID = '0190f0f0-0000-7000-8000-0000000000f1';
const BEA_ENC = filled(32, 0xb1);
const BEA_SIGN = filled(32, 0xb2);
const SIGNATURE = Uint8Array.from({ length: 64 }, (_value, index) => index);

/** Jeu actif du compte de la session (lisible par la RLS, jamais attribué à un contact). */
const OWN_KEY_ROW = {
  id: OWN_KEY_ID,
  user_id: SESSION.userId,
  enc_public_key: bytea(filled(32, 1)),
  sign_public_key: bytea(filled(32, 2)),
};
/** Jeu actif de BEA. */
const BEA_KEY_ROW = {
  id: BEA_KEY_ID,
  user_id: BEA,
  enc_public_key: bytea(BEA_ENC),
  sign_public_key: bytea(BEA_SIGN),
};

/**
 * Lectures nominales, avec clés et vérification pour BEA.
 *
 * @param overrides - Remplacements de la ligne de contact de BEA et des jeux.
 * @returns Les résultats par table.
 */
function readsWithKeys(
  overrides: {
    contactRow?: Record<string, unknown>;
    keyRows?: Record<string, unknown>[];
  } = {},
): Record<string, QueryResult> {
  return {
    ...nominalReads(),
    contacts: {
      data: [
        {
          contact_id: BEA,
          verified_key_id: BEA_KEY_ID,
          verification_signature: bytea(SIGNATURE),
          ...overrides.contactRow,
        },
      ],
      error: null,
    },
    user_keys: { data: overrides.keyRows ?? [OWN_KEY_ROW, BEA_KEY_ROW], error: null },
  };
}

/**
 * Lit la vue et renvoie l'unique contact (BEA).
 *
 * @param results - Résultats par table.
 * @returns Le contact lu.
 */
async function readBea(results: Record<string, QueryResult>) {
  const { client } = fakeUserClient(results);
  const overview = await createSupabaseContactDirectory(client).readOverview(SESSION);
  expect(overview?.contacts).toHaveLength(1);
  return overview?.contacts[0];
}

describe('createSupabaseContactDirectory : clés et vérification (4c)', () => {
  it('convertit le jeu actif et la vérification (\\x hex) en base64url', async () => {
    // Act
    const bea = await readBea(readsWithKeys());

    // Assert
    expect(bea).toEqual({
      userId: BEA,
      pseudo: 'bea',
      keys: {
        keyId: BEA_KEY_ID,
        encryptionPublicKey: Buffer.from(BEA_ENC).toString('base64url'),
        signingPublicKey: Buffer.from(BEA_SIGN).toString('base64url'),
      },
      verification: {
        keyId: BEA_KEY_ID,
        signature: Buffer.from(SIGNATURE).toString('base64url'),
      },
    });
    expect(technicalOutput()).toBe('');
  });

  it('n’attribue jamais au contact le jeu d’un autre compte (le sien compris)', async () => {
    // Arrange : seul le jeu du compte de la session est lisible.
    const results = readsWithKeys({ keyRows: [OWN_KEY_ROW] });

    // Act
    const bea = await readBea(results);

    // Assert : contact sans clés lisibles ; la vérification stockée reste une
    // simple donnée (le navigateur conclura « vérification impossible »).
    expect(bea?.keys).toBeNull();
    expect(bea?.verification?.keyId).toBe(BEA_KEY_ID);
  });

  it.each([
    ['clé de chiffrement de 31 octets', { enc_public_key: bytea(filled(31, 1)) }],
    ['clé de signature de 33 octets', { sign_public_key: bytea(filled(33, 1)) }],
    ['clé sans préfixe \\x', { enc_public_key: Buffer.from(BEA_ENC).toString('hex') }],
    ['clé en hexadécimal invalide', { sign_public_key: `\\x${'zz'.repeat(32)}` }],
    ['clé absente', { enc_public_key: null }],
    ['clé non textuelle', { sign_public_key: 42 }],
  ])('donne keys null pour une %s', async (_label, keyOverride) => {
    // Arrange
    const results = readsWithKeys({ keyRows: [{ ...BEA_KEY_ROW, ...keyOverride }] });

    // Act
    const bea = await readBea(results);

    // Assert
    expect(bea?.keys).toBeNull();
  });

  it('donne verification null pour un contact jamais vérifié', async () => {
    // Act
    const bea = await readBea(
      readsWithKeys({ contactRow: { verified_key_id: null, verification_signature: null } }),
    );

    // Assert
    expect(bea?.verification).toBeNull();
    expect(bea?.keys?.keyId).toBe(BEA_KEY_ID);
  });

  it.each([
    ['signature de 63 octets', { verification_signature: bytea(filled(63, 1)) }],
    ['signature de 65 octets', { verification_signature: bytea(filled(65, 1)) }],
    [
      'signature sans préfixe \\x',
      { verification_signature: Buffer.from(SIGNATURE).toString('hex') },
    ],
    ['signature absente avec un jeu', { verification_signature: null }],
    ['jeu absent avec une signature', { verified_key_id: null }],
    ['jeu non textuel', { verified_key_id: 7 }],
  ])('donne verification null pour une vérification mal formée (%s)', async (_label, row) => {
    // Act
    const bea = await readBea(readsWithKeys({ contactRow: row }));

    // Assert
    expect(bea?.verification).toBeNull();
  });
});

describe('createSupabaseContactWriter : vérification (4c)', () => {
  it('appelle set_contact_verification avec la session vérifiée et la signature en \\x hex ; true → done', async () => {
    // Arrange
    const { client, calls } = fakeServiceClient({ data: true, error: null });

    // Act
    const result = await createSupabaseContactWriter(client).verifyContact(
      SESSION,
      BEA,
      BEA_KEY_ID,
      SIGNATURE,
    );

    // Assert
    expect(result).toBe('done');
    expect(calls).toEqual([
      {
        name: 'set_contact_verification',
        args: {
          p_user_id: SESSION.userId,
          p_session_id: SESSION.sessionId,
          p_contact_id: BEA,
          p_key_id: BEA_KEY_ID,
          p_signature: `\\x${Buffer.from(SIGNATURE).toString('hex')}`,
        },
      },
    ]);
  });

  it('traduit false (pas un contact, IDOR, ou jeu qui n’est plus actif) en not_found', async () => {
    // Arrange
    const { client } = fakeServiceClient({ data: false, error: null });

    // Act
    const result = await createSupabaseContactWriter(client).verifyContact(
      SESSION,
      BEA,
      BEA_KEY_ID,
      SIGNATURE,
    );

    // Assert
    expect(result).toBe('not_found');
    expect(technicalOutput()).toBe('');
  });

  it.each([
    ['42501', 'forbidden', []],
    ['P0002', 'not_found', []],
    ['22023', 'failed', ['contact_store_unavailable']],
    ['XX000', 'failed', ['contact_store_unavailable']],
  ] as const)('traduit le code %s, sans détail de la base', async (code, expected, events) => {
    // Arrange
    const { client } = fakeServiceClient({ data: null, error: dbError(code) });

    // Act
    const result = await createSupabaseContactWriter(client).verifyContact(
      SESSION,
      BEA,
      BEA_KEY_ID,
      SIGNATURE,
    );

    // Assert
    expect(result).toBe(expected);
    expect(technicalEvents()).toEqual(events);
    expect(technicalOutput()).not.toContain('détail interne');
    expect(technicalOutput()).not.toContain(Buffer.from(SIGNATURE).toString('hex'));
  });
});
