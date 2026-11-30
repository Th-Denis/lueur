/**
 * Tests des adaptateurs Supabase des notifications (étape 7b-1, ADR 0020),
 * avec de faux clients (aucune base).
 *
 * Règles protégées :
 * - réservation (service_role) : RPC `claim_due_notifications` avec les
 *   paramètres EXACTS ; toute erreur → `null` ; une ligne mal formée
 *   (identifiant absent, non textuel ou non UUID) est ignorée, jamais servie ;
 *   `email` NULL (canal push, malgré le type généré), vide ou non textuel →
 *   `null`, jamais une chaîne inventée ;
 * - préférences : lecture sous le JWT (client utilisateur), colonne NOMMÉE
 *   et filtre sur le compte de la session ; panne ou ligne absente → `null`
 *   et code technique fermé ; écriture par `set_notification_preferences`
 *   avec le compte et la session de la session vérifiée ; 42501 →
 *   `forbidden`, tout autre code → `failed`, sans message de la base dans le
 *   journal (règle 5) ;
 * - abonnements push (7b-2, service_role) : `register_push_subscription` et
 *   `remove_push_subscription` avec le compte et la session de la session
 *   vérifiée et l'adresse, rien d'autre ; 22023 → `invalid`, 42501 →
 *   `forbidden`, tout autre code → `failed` sans message ni adresse dans le
 *   journal ;
 * - adresses à notifier : `push_endpoints_for` avec les comptes demandés,
 *   aucune requête pour une liste vide ; erreur ou réponse sans tableau →
 *   `null` ; ligne mal formée ignorée ; `forget_push_endpoint` avec
 *   l'adresse seule, une panne signalée sans l'adresse.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { VerifiedSession } from '../../auth/application/ports';
import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import {
  createSupabaseNotificationClaimer,
  createSupabaseNotificationSettingsStore,
  createSupabasePushEndpointDirectory,
  createSupabasePushSubscriptionStore,
} from './supabase-notifications';

/** Session de test. */
const SESSION: VerifiedSession = {
  userId: '0190f0f0-0000-7000-8000-000000000001',
  sessionId: '0190f0f0-0000-7000-8000-0000000000aa',
  authenticationMethods: [],
  assuranceLevel: 'aal1',
};
/** Comptes renvoyés par la base. */
const BEA = '0190f0f0-0000-7000-8000-0000000000b2';
const MARC = '0190f0f0-0000-7000-8000-0000000000c3';
/** Message d'erreur de la base qui cite une donnée : ne doit jamais sortir. */
const LEAKY_MESSAGE = 'duplicate key value: bea@exemple.test';

/** Résultat d'une requête du faux client. */
interface QueryResult {
  readonly data: unknown;
  readonly error: { code: string; message: string } | null;
}

/**
 * Erreur PostgREST factice.
 *
 * @param code - SQLSTATE.
 * @returns L'erreur, avec un message bavard.
 */
function dbError(code: string): { code: string; message: string } {
  return { code, message: LEAKY_MESSAGE };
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
    return Promise.resolve(result);
  };
  return { client: { rpc } as unknown as LueurSupabaseClient, calls };
}

/**
 * Faux client utilisateur : enregistre la table, les colonnes et les filtres.
 *
 * @param result - Résultat de `maybeSingle`.
 * @returns Le client et le journal des lectures.
 */
function fakeUserClient(result: QueryResult) {
  const reads: { table: string; columns: string; filters: string[] }[] = [];
  const from = (table: string) => ({
    select: (columns: string) => {
      const read = { table, columns, filters: [] as string[] };
      reads.push(read);
      const chain = {
        eq: (column: string, value: unknown) => {
          read.filters.push(`${column}=${String(value)}`);
          return chain;
        },
        maybeSingle: () => {
          read.filters.push('maybeSingle');
          return Promise.resolve(result);
        },
      };
      return chain;
    },
  });
  return { client: { from } as unknown as LueurSupabaseClient, reads };
}

/** Client qui échoue s'il est utilisé (vérifie le bon client pour chaque opération). */
const UNUSED_CLIENT = new Proxy(
  {},
  {
    get() {
      throw new Error('client inattendu');
    },
  },
) as unknown as LueurSupabaseClient;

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

describe('createSupabaseNotificationClaimer', () => {
  it('appelle claim_due_notifications avec le canal et la limite, sans autre paramètre', async () => {
    // Arrange
    const { client, calls } = fakeServiceClient({ data: [], error: null });

    // Act
    await createSupabaseNotificationClaimer(client).claimDue('email', 200);

    // Assert
    expect(calls).toEqual([
      { name: 'claim_due_notifications', args: { p_channel: 'email', p_limit: 200 } },
    ]);
  });

  it('renvoie les comptes et adresses réservés, dans l’ordre de la base', async () => {
    // Arrange
    const { client } = fakeServiceClient({
      data: [
        { recipient_id: BEA, email: 'bea@exemple.test' },
        { recipient_id: MARC, email: 'marc@exemple.test' },
      ],
      error: null,
    });

    // Act
    const claimed = await createSupabaseNotificationClaimer(client).claimDue('email', 200);

    // Assert
    expect(claimed).toEqual([
      { recipientId: BEA, email: 'bea@exemple.test' },
      { recipientId: MARC, email: 'marc@exemple.test' },
    ]);
  });

  it.each([
    ['NULL (canal push)', null],
    ['vide', ''],
    ['non textuel', 42],
    ['absent', undefined],
  ])('lit une adresse %s comme null, jamais comme une chaîne', async (_label, email) => {
    // Arrange
    const { client } = fakeServiceClient({ data: [{ recipient_id: BEA, email }], error: null });

    // Act
    const claimed = await createSupabaseNotificationClaimer(client).claimDue('push', 200);

    // Assert
    expect(claimed).toEqual([{ recipientId: BEA, email: null }]);
  });

  it.each([
    ['identifiant absent', { email: 'x@exemple.test' }],
    ['identifiant null', { recipient_id: null, email: 'x@exemple.test' }],
    ['identifiant numérique', { recipient_id: 7, email: 'x@exemple.test' }],
    ['identifiant non UUID', { recipient_id: 'pas-un-uuid', email: 'x@exemple.test' }],
    ['UUID en majuscules', { recipient_id: BEA.toUpperCase(), email: 'x@exemple.test' }],
    ['UUID suivi d’un texte', { recipient_id: `${BEA}\n`, email: 'x@exemple.test' }],
  ])('ignore une ligne mal formée (%s) et garde les autres', async (_label, row) => {
    // Arrange
    const { client } = fakeServiceClient({
      data: [row, { recipient_id: MARC, email: 'marc@exemple.test' }],
      error: null,
    });

    // Act
    const claimed = await createSupabaseNotificationClaimer(client).claimDue('email', 200);

    // Assert
    expect(claimed).toEqual([{ recipientId: MARC, email: 'marc@exemple.test' }]);
  });

  it.each(['42501', '22023', 'XX000', 'PGRST202'])(
    'renvoie null pour une erreur %s, sans le message de la base',
    async (code) => {
      // Arrange
      const { client } = fakeServiceClient({ data: null, error: dbError(code) });

      // Act
      const claimed = await createSupabaseNotificationClaimer(client).claimDue('email', 200);

      // Assert
      expect(claimed).toBeNull();
      expect(technicalOutput()).not.toContain(LEAKY_MESSAGE);
    },
  );
});

describe('createSupabaseNotificationClaimer : emails d’invitation (étape 8b-1, ADR 0023, D2)', () => {
  it('appelle claim_due_invitation_emails avec la seule limite', async () => {
    // Arrange
    const { client, calls } = fakeServiceClient({ data: [], error: null });

    // Act
    await createSupabaseNotificationClaimer(client).claimDueInvitationEmails(25);

    // Assert
    expect(calls).toEqual([{ name: 'claim_due_invitation_emails', args: { p_limit: 25 } }]);
  });

  it('renvoie les invités et adresses réservés, dans l’ordre de la base', async () => {
    // Arrange
    const { client } = fakeServiceClient({
      data: [
        { recipient_id: BEA, email: 'bea@exemple.test' },
        { recipient_id: MARC, email: 'marc@exemple.test' },
      ],
      error: null,
    });

    // Act
    const claimed = await createSupabaseNotificationClaimer(client).claimDueInvitationEmails(25);

    // Assert
    expect(claimed).toEqual([
      { recipientId: BEA, email: 'bea@exemple.test' },
      { recipientId: MARC, email: 'marc@exemple.test' },
    ]);
  });

  it.each([
    ['identifiant absent', { email: 'x@exemple.test' }],
    ['identifiant non UUID', { recipient_id: 'pas-un-uuid', email: 'x@exemple.test' }],
    [
      'UUID suivi d’un texte',
      {
        recipient_id: `${BEA}
`,
        email: 'x@exemple.test',
      },
    ],
  ])('ignore une ligne mal formée (%s) et garde les autres', async (_label, row) => {
    // Arrange
    const { client } = fakeServiceClient({
      data: [row, { recipient_id: MARC, email: 'marc@exemple.test' }],
      error: null,
    });

    // Act
    const claimed = await createSupabaseNotificationClaimer(client).claimDueInvitationEmails(25);

    // Assert
    expect(claimed).toEqual([{ recipientId: MARC, email: 'marc@exemple.test' }]);
  });

  it.each([
    ['NULL', null],
    ['vide', ''],
    ['non textuelle', 42],
  ])('lit une adresse %s comme null (comptée en échec, jamais envoyée)', async (_label, email) => {
    // Arrange
    const { client } = fakeServiceClient({ data: [{ recipient_id: BEA, email }], error: null });

    // Act
    const claimed = await createSupabaseNotificationClaimer(client).claimDueInvitationEmails(25);

    // Assert
    expect(claimed).toEqual([{ recipientId: BEA, email: null }]);
  });

  it.each([
    ['une erreur 42501', { data: null, error: dbError('42501') }],
    ['une erreur PGRST202 (fonction absente)', { data: null, error: dbError('PGRST202') }],
    ['une réponse sans tableau', { data: { recipient_id: BEA }, error: null }],
  ])('renvoie null pour %s, sans le message de la base', async (_label, result) => {
    // Arrange
    const { client } = fakeServiceClient(result);

    // Act
    const claimed = await createSupabaseNotificationClaimer(client).claimDueInvitationEmails(25);

    // Assert
    expect(claimed).toBeNull();
    expect(technicalOutput()).not.toContain(LEAKY_MESSAGE);
  });
});

describe('createSupabaseNotificationSettingsStore : lecture', () => {
  it('lit la seule colonne notify_by_email du profil du compte de la session', async () => {
    // Arrange
    const { client, reads } = fakeUserClient({ data: { notify_by_email: false }, error: null });

    // Act
    const settings = await createSupabaseNotificationSettingsStore(client, UNUSED_CLIENT).read(
      SESSION,
    );

    // Assert
    expect(settings).toEqual({ notifyByEmail: false });
    expect(reads).toEqual([
      {
        table: 'profiles',
        columns: 'notify_by_email',
        filters: [`user_id=${SESSION.userId}`, 'maybeSingle'],
      },
    ]);
  });

  it.each([
    ['erreur de la base', { data: null, error: dbError('XX000') }],
    ['profil absent', { data: null, error: null }],
  ])('renvoie null (%s), avec un code fermé et sans détail', async (_label, result) => {
    // Arrange
    const { client } = fakeUserClient(result);

    // Act
    const settings = await createSupabaseNotificationSettingsStore(client, UNUSED_CLIENT).read(
      SESSION,
    );

    // Assert
    expect(settings).toBeNull();
    expect(technicalOutput()).toContain('notification_store_unavailable');
    expect(technicalOutput()).not.toContain(LEAKY_MESSAGE);
    expect(technicalOutput()).not.toContain(SESSION.userId);
  });
});

describe('createSupabaseNotificationSettingsStore : écriture', () => {
  it.each([true, false])(
    'appelle set_notification_preferences avec le compte et la session vérifiés (%s)',
    async (notifyByEmail) => {
      // Arrange
      const { client, calls } = fakeServiceClient({ data: null, error: null });

      // Act
      const result = await createSupabaseNotificationSettingsStore(UNUSED_CLIENT, client).write(
        SESSION,
        { notifyByEmail },
      );

      // Assert
      expect(result).toBe('done');
      expect(calls).toEqual([
        {
          name: 'set_notification_preferences',
          args: {
            p_user_id: SESSION.userId,
            p_session_id: SESSION.sessionId,
            p_notify_by_email: notifyByEmail,
          },
        },
      ]);
    },
  );

  it('traduit 42501 (appareil non vérifié) en forbidden', async () => {
    // Arrange
    const { client } = fakeServiceClient({ data: null, error: dbError('42501') });

    // Act + Assert
    await expect(
      createSupabaseNotificationSettingsStore(UNUSED_CLIENT, client).write(SESSION, {
        notifyByEmail: false,
      }),
    ).resolves.toBe('forbidden');
  });

  it.each(['22023', 'XX000', '40001', 'PGRST202'])(
    'traduit tout autre code (%s) en failed, signalé sans détail',
    async (code) => {
      // Arrange
      const { client } = fakeServiceClient({ data: null, error: dbError(code) });

      // Act
      const result = await createSupabaseNotificationSettingsStore(UNUSED_CLIENT, client).write(
        SESSION,
        { notifyByEmail: false },
      );

      // Assert
      expect(result).toBe('failed');
      expect(technicalOutput()).toContain('notification_store_unavailable');
      expect(technicalOutput()).not.toContain(LEAKY_MESSAGE);
    },
  );
});

/** Adresse d'abonnement factice : ne doit jamais apparaître dans le journal. */
const PUSH_ENDPOINT = 'https://fcm.googleapis.com/fcm/send/appareil-secret';

describe('createSupabasePushSubscriptionStore', () => {
  it.each([
    ['register', 'register_push_subscription'],
    ['remove', 'remove_push_subscription'],
  ] as const)(
    '%s appelle %s avec le compte, la session et l’adresse, sans autre paramètre',
    async (operation, rpcName) => {
      // Arrange
      const { client, calls } = fakeServiceClient({ data: null, error: null });

      // Act
      const result = await createSupabasePushSubscriptionStore(client)[operation](
        SESSION,
        PUSH_ENDPOINT,
      );

      // Assert
      expect(result).toBe('done');
      expect(calls).toEqual([
        {
          name: rpcName,
          args: {
            p_user_id: SESSION.userId,
            p_session_id: SESSION.sessionId,
            p_endpoint: PUSH_ENDPOINT,
          },
        },
      ]);
    },
  );

  it.each([
    ['register', '22023', 'invalid'],
    ['register', '42501', 'forbidden'],
    ['remove', '22023', 'invalid'],
    ['remove', '42501', 'forbidden'],
  ] as const)(
    '%s traduit le code %s en %s, sans signalement',
    async (operation, code, expected) => {
      // Arrange
      const { client } = fakeServiceClient({ data: null, error: dbError(code) });

      // Act
      const result = await createSupabasePushSubscriptionStore(client)[operation](
        SESSION,
        PUSH_ENDPOINT,
      );

      // Assert : refus attendus, pas des pannes.
      expect(result).toBe(expected);
      expect(technicalOutput()).toBe('');
    },
  );

  it.each([
    ['register', 'XX000'],
    ['register', '23505'],
    ['register', 'PGRST202'],
    ['remove', '40001'],
    ['remove', 'PGRST202'],
  ] as const)(
    '%s traduit tout autre code (%s) en failed, signalé sans détail ni adresse',
    async (operation, code) => {
      // Arrange
      const { client } = fakeServiceClient({
        data: null,
        error: { code, message: `${LEAKY_MESSAGE} ${PUSH_ENDPOINT}` },
      });

      // Act
      const result = await createSupabasePushSubscriptionStore(client)[operation](
        SESSION,
        PUSH_ENDPOINT,
      );

      // Assert
      expect(result).toBe('failed');
      expect(technicalOutput()).toContain('notification_store_unavailable');
      expect(technicalOutput()).not.toContain(LEAKY_MESSAGE);
      expect(technicalOutput()).not.toContain('appareil-secret');
    },
  );
});

describe('createSupabasePushEndpointDirectory : adresses à notifier', () => {
  it('appelle push_endpoints_for avec les comptes demandés et renvoie les abonnements', async () => {
    // Arrange
    const { client, calls } = fakeServiceClient({
      data: [
        { user_id: BEA, endpoint: `${PUSH_ENDPOINT}-1` },
        { user_id: BEA, endpoint: `${PUSH_ENDPOINT}-2` },
        { user_id: MARC, endpoint: `${PUSH_ENDPOINT}-3` },
      ],
      error: null,
    });

    // Act
    const endpoints = await createSupabasePushEndpointDirectory(client).endpointsFor([BEA, MARC]);

    // Assert
    expect(calls).toEqual([{ name: 'push_endpoints_for', args: { p_user_ids: [BEA, MARC] } }]);
    expect(endpoints).toEqual([
      { userId: BEA, endpoint: `${PUSH_ENDPOINT}-1` },
      { userId: BEA, endpoint: `${PUSH_ENDPOINT}-2` },
      { userId: MARC, endpoint: `${PUSH_ENDPOINT}-3` },
    ]);
  });

  it('ne fait aucune requête pour une liste de comptes vide', async () => {
    // Arrange
    const { client, calls } = fakeServiceClient({ data: [], error: null });

    // Act
    const endpoints = await createSupabasePushEndpointDirectory(client).endpointsFor([]);

    // Assert
    expect(endpoints).toEqual([]);
    expect(calls).toEqual([]);
  });

  it.each([
    ['erreur de la base', { data: null, error: dbError('XX000') }],
    ['réponse sans tableau', { data: { endpoint: PUSH_ENDPOINT }, error: null }],
    ['réponse nulle', { data: null, error: null }],
  ])('renvoie null (%s), sans détail dans le journal', async (_label, result) => {
    // Arrange
    const { client } = fakeServiceClient(result);

    // Act
    const endpoints = await createSupabasePushEndpointDirectory(client).endpointsFor([BEA]);

    // Assert
    expect(endpoints).toBeNull();
    expect(technicalOutput()).not.toContain(LEAKY_MESSAGE);
    expect(technicalOutput()).not.toContain('appareil-secret');
  });

  it.each([
    ['compte absent', { endpoint: PUSH_ENDPOINT }],
    ['compte non UUID', { user_id: 'pas-un-uuid', endpoint: PUSH_ENDPOINT }],
    ['compte en majuscules', { user_id: BEA.toUpperCase(), endpoint: PUSH_ENDPOINT }],
    ['adresse absente', { user_id: BEA }],
    ['adresse vide', { user_id: BEA, endpoint: '' }],
    ['adresse non textuelle', { user_id: BEA, endpoint: 42 }],
  ])('ignore une ligne mal formée (%s) et garde les autres', async (_label, row) => {
    // Arrange
    const { client } = fakeServiceClient({
      data: [row, { user_id: MARC, endpoint: `${PUSH_ENDPOINT}-ok` }],
      error: null,
    });

    // Act
    const endpoints = await createSupabasePushEndpointDirectory(client).endpointsFor([BEA, MARC]);

    // Assert
    expect(endpoints).toEqual([{ userId: MARC, endpoint: `${PUSH_ENDPOINT}-ok` }]);
  });
});

describe('createSupabasePushEndpointDirectory : oubli d’un abonnement expiré', () => {
  it('appelle forget_push_endpoint avec la seule adresse', async () => {
    // Arrange
    const { client, calls } = fakeServiceClient({ data: null, error: null });

    // Act
    await createSupabasePushEndpointDirectory(client).forget(PUSH_ENDPOINT);

    // Assert
    expect(calls).toEqual([{ name: 'forget_push_endpoint', args: { p_endpoint: PUSH_ENDPOINT } }]);
    expect(technicalOutput()).toBe('');
  });

  it('signale une panne sans l’adresse ni le message de la base, sans lever', async () => {
    // Arrange
    const { client } = fakeServiceClient({
      data: null,
      error: { code: 'XX000', message: `${LEAKY_MESSAGE} ${PUSH_ENDPOINT}` },
    });

    // Act
    await expect(
      createSupabasePushEndpointDirectory(client).forget(PUSH_ENDPOINT),
    ).resolves.toBeUndefined();

    // Assert
    expect(technicalOutput()).toContain('notification_store_unavailable');
    expect(technicalOutput()).not.toContain('appareil-secret');
    expect(technicalOutput()).not.toContain(LEAKY_MESSAGE);
  });
});
