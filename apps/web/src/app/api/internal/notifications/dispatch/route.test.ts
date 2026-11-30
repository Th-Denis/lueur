/**
 * Tests de la route interne du planificateur des notifications,
 * `POST /api/internal/notifications/dispatch` (étape 7b-1, ADR 0020, D1).
 *
 * La configuration et l'assemblage des dépendances sont remplacés (aucune
 * base, aucun SMTP) ; la comparaison du secret, elle, passe par la VRAIE
 * `@lueur/crypto/server` (libsodium), pour que le test échoue si la
 * protection est retirée ou affaiblie.
 *
 * Règles protégées :
 * - variable absente → 404 (route désactivée), sans réservation ;
 * - secret absent, mal formé, faux, préfixe ou suffixe du bon, autre schéma
 *   que `Bearer` → 404 VIDE, identique (statut, corps, en-têtes), sans
 *   réservation ni envoi ;
 * - bon secret → 200 `{ sent, failed }` et rien d'autre (aucune adresse) ;
 *   base en panne → 503 vide ;
 * - toute réponse : `Cache-Control: no-store`, `X-Content-Type-Options:
 *   nosniff` ;
 * - push (7b-2, ADR 0021) : non configuré → comportement de 7b-1, aucune
 *   réservation push ; configuré → email PUIS push, compteurs CUMULÉS, sans
 *   adresse ; panne de la base d'un côté ou de l'autre → 503 vide ; refus du
 *   secret → aucune réservation push non plus.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { PushDispatchDependencies } from '../../../../../features/notifications/application/dispatch';
import type { DispatchDoubles } from '../../../../../features/notifications/application/test-doubles';
import type { PushDelivery } from '../../../../../server/notifications/push-sender';
import { createDispatchDoubles } from '../../../../../features/notifications/application/test-doubles';

/** Configuration renvoyée par la fausse `getServerEnvironment`. */
const { environment, dependencies, pushDependencies } = vi.hoisted(() => {
  const values: Record<string, string | undefined> = {};
  const holder: { current: unknown } = { current: undefined };
  // `null` : push non configuré (aucune clé VAPID).
  const pushHolder: { current: unknown } = { current: null };
  return { environment: values, dependencies: holder, pushDependencies: pushHolder };
});

vi.mock('../../../../../server/config/environment', () => ({
  getServerEnvironment: () => environment,
}));

vi.mock('../../../../../features/notifications/interface/composition', () => ({
  createDispatchDependencies: () => Promise.resolve(dependencies.current),
  // Push non configuré par défaut : la route doit se comporter exactement
  // comme en 7b-1 ; configuré dans le dernier bloc de tests.
  createPushDispatchDependencies: () => pushDependencies.current,
}));

import type { NextRequest } from 'next/server';

import { POST } from './route';

/**
 * Secret factice de 40 caractères, assemblé à l'exécution (aucune valeur
 * ressemblant à un secret dans le dépôt, pour gitleaks).
 */
const SECRET = ['route', 'test', 'planificateur', 'factice'].join('-').padEnd(40, 'z');
/** Adresse d'une réservation : ne doit jamais sortir de la route. */
const BEA_EMAIL = 'bea@exemple.test';
const BEA_ID = '0190f0f0-0000-7000-8000-0000000000b2';

let doubles: DispatchDoubles;
let output: MockInstance<typeof console.warn>[];

beforeEach(() => {
  doubles = createDispatchDoubles();
  dependencies.current = doubles.dependencies;
  pushDependencies.current = null;
  // Secret du serveur (32 octets en base64) : factice, assemblé ici.
  environment['LUEUR_SERVER_SECRET'] = Buffer.alloc(32, 7).toString('base64');
  environment['LUEUR_NOTIFICATION_DISPATCH_SECRET'] = SECRET;
  output = [
    vi.spyOn(console, 'warn').mockImplementation(() => undefined),
    vi.spyOn(console, 'error').mockImplementation(() => undefined),
  ];
});

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * Requête POST vers la route.
 *
 * @param authorization - En-tête `Authorization`, ou `null` pour l'omettre.
 * @returns La requête.
 */
function request(authorization: string | null): NextRequest {
  const headers = new Headers();
  if (authorization !== null) {
    headers.set('authorization', authorization);
  }
  return new Request('http://127.0.0.1/api/internal/notifications/dispatch', {
    method: 'POST',
    headers,
  }) as unknown as NextRequest;
}

/**
 * Forme comparable d'une réponse : statut, corps et en-têtes.
 *
 * @param response - Réponse de la route.
 * @returns La forme.
 */
async function snapshot(response: Response) {
  return {
    status: response.status,
    body: await response.text(),
    headers: [...response.headers.entries()].sort(),
  };
}

describe('POST /api/internal/notifications/dispatch : refus', () => {
  it('répond 404 vide sans réserver quand la variable est absente (route désactivée)', async () => {
    // Arrange
    environment['LUEUR_NOTIFICATION_DISPATCH_SECRET'] = undefined;

    // Act
    const response = await POST(request(`Bearer ${SECRET}`));

    // Assert
    expect(await snapshot(response)).toEqual({
      status: 404,
      body: '',
      headers: [
        ['cache-control', 'no-store'],
        ['x-content-type-options', 'nosniff'],
      ],
    });
    expect(doubles.claims).toEqual([]);
  });

  it.each([
    ['sans en-tête', null],
    ['en-tête vide', ''],
    ['schéma seul', 'Bearer '],
    ['mauvais secret', `Bearer ${'y'.repeat(40)}`],
    ['préfixe du bon secret', `Bearer ${SECRET.slice(0, -1)}`],
    ['bon secret suivi d’un caractère', `Bearer ${SECRET}z`],
    ['bon secret en minuscules du schéma', `bearer ${SECRET}`],
    ['bon secret en Basic', `Basic ${SECRET}`],
    ['bon secret sans schéma', SECRET],
    ['deux espaces', `Bearer  ${SECRET}`],
    ['secret de plus de 512 caractères', `Bearer ${SECRET.repeat(14)}`],
  ])('répond le même 404 vide (%s), sans réserver ni envoyer', async (_label, authorization) => {
    // Arrange : réponse de référence (variable absente).
    environment['LUEUR_NOTIFICATION_DISPATCH_SECRET'] = undefined;
    const reference = await snapshot(await POST(request(null)));
    environment['LUEUR_NOTIFICATION_DISPATCH_SECRET'] = SECRET;
    doubles.claimed = [{ recipientId: BEA_ID, email: BEA_EMAIL }];

    // Act
    const refused = await snapshot(await POST(request(authorization)));

    // Assert : indistinguable de la route désactivée.
    expect(refused).toEqual(reference);
    expect(refused.status).toBe(404);
    expect(doubles.claims).toEqual([]);
    expect(doubles.sendAttempts).toEqual([]);
  });
});

describe('POST /api/internal/notifications/dispatch : autorisée', () => {
  it('répond 200 avec les seuls compteurs, en no-store et nosniff', async () => {
    // Arrange : un envoi réussi, un échoué.
    doubles.claimed = [
      { recipientId: BEA_ID, email: BEA_EMAIL },
      { recipientId: '0190f0f0-0000-7000-8000-0000000000c3', email: 'marc@exemple.test' },
    ];
    doubles.failingAddresses.add('marc@exemple.test');

    // Act
    const response = await POST(request(`Bearer ${SECRET}`));

    // Assert
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('content-type')).toMatch(/^application\/json/);
    const body = await response.text();
    expect(JSON.parse(body)).toEqual({ sent: 1, failed: 1 });
    expect(body).not.toContain(BEA_EMAIL);
    expect(body).not.toContain(BEA_ID);
    expect(doubles.claims).toEqual([
      { channel: 'email', limit: 25 },
      { channel: 'invitation', limit: 25 },
    ]);
  });

  it('répond 503 vide si la base ne répond pas', async () => {
    // Arrange
    doubles.claimed = null;

    // Act
    const response = await POST(request(`Bearer ${SECRET}`));

    // Assert
    expect(await snapshot(response)).toEqual({
      status: 503,
      body: '',
      headers: [
        ['cache-control', 'no-store'],
        ['x-content-type-options', 'nosniff'],
      ],
    });
  });

  it('n’écrit ni le secret ni une adresse dans le journal technique', async () => {
    // Arrange
    doubles.claimed = [{ recipientId: BEA_ID, email: BEA_EMAIL }];
    doubles.failingAddresses.add(BEA_EMAIL);

    // Act
    await POST(request(`Bearer ${SECRET}`));
    await POST(request(`Bearer ${SECRET.slice(0, -1)}`));

    // Assert
    const logged = output.flatMap((spy) => spy.mock.calls.map((call) => String(call[0]))).join();
    expect(logged).not.toContain(SECRET.slice(0, 20));
    expect(logged).not.toContain(BEA_EMAIL);
  });
});

/** Doublures du push : réservation, adresses et envoi. */
interface PushRouteDoubles {
  readonly dependencies: PushDispatchDependencies;
  readonly claim: DispatchDoubles;
  readonly sent: string[];
  readonly deliveries: Map<string, PushDelivery>;
}

/**
 * Crée les doublures du push (réservation distincte de celle de l'email).
 *
 * @param subscriptions - Abonnements par compte.
 * @returns Les doublures.
 */
function createPushRouteDoubles(subscriptions: Record<string, string[]>): PushRouteDoubles {
  const claim = createDispatchDoubles();
  const sent: string[] = [];
  const deliveries = new Map<string, PushDelivery>();
  return {
    claim,
    sent,
    deliveries,
    dependencies: {
      claimer: claim.dependencies.claimer,
      directory: {
        endpointsFor: (userIds) =>
          Promise.resolve(
            userIds.flatMap((userId) =>
              (subscriptions[userId] ?? []).map((endpoint) => ({ userId, endpoint })),
            ),
          ),
        forget: () => Promise.resolve(),
      },
      sender: {
        send: (endpoint) => {
          sent.push(endpoint);
          return Promise.resolve(deliveries.get(endpoint) ?? 'delivered');
        },
      },
      now: () => 0,
    },
  };
}

/** Abonnements de Béa (deux appareils). */
const BEA_ENDPOINTS = [
  'https://fcm.googleapis.com/fcm/send/bea-telephone',
  'https://fcm.googleapis.com/fcm/send/bea-ordinateur',
];

describe('POST /api/internal/notifications/dispatch : push configuré (7b-2)', () => {
  let push: PushRouteDoubles;

  beforeEach(() => {
    push = createPushRouteDoubles({ [BEA_ID]: BEA_ENDPOINTS });
    pushDependencies.current = push.dependencies;
  });

  it('envoie l’email puis le push et renvoie les compteurs cumulés, sans adresse', async () => {
    // Arrange : un email réussi ; deux appareils dont un échoue.
    doubles.claimed = [{ recipientId: BEA_ID, email: BEA_EMAIL }];
    push.claim.claimed = [{ recipientId: BEA_ID, email: null }];
    push.deliveries.set(BEA_ENDPOINTS[1] ?? '', 'failed');

    // Act
    const response = await POST(request(`Bearer ${SECRET}`));

    // Assert
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(JSON.parse(body)).toEqual({ sent: 2, failed: 1 });
    expect(doubles.claims).toEqual([
      { channel: 'email', limit: 25 },
      { channel: 'invitation', limit: 25 },
    ]);
    expect(push.claim.claims).toEqual([{ channel: 'push', limit: 25 }]);
    expect([...push.sent].sort()).toEqual([...BEA_ENDPOINTS].sort());
    expect(body).not.toContain('fcm.googleapis.com');
    expect(body).not.toContain(BEA_ID);
  });

  it('répond 503 vide si la base tombe côté push, même après l’envoi des emails', async () => {
    // Arrange
    doubles.claimed = [{ recipientId: BEA_ID, email: BEA_EMAIL }];
    push.claim.claimed = null;

    // Act
    const response = await POST(request(`Bearer ${SECRET}`));

    // Assert : l'email est parti (au plus une fois), la panne est signalée.
    expect(await snapshot(response)).toEqual({
      status: 503,
      body: '',
      headers: [
        ['cache-control', 'no-store'],
        ['x-content-type-options', 'nosniff'],
      ],
    });
    expect(doubles.sendAttempts).toHaveLength(1);
  });

  it('répond 503 vide si la base tombe côté email, le push étant tout de même tenté', async () => {
    // Arrange
    doubles.claimed = null;
    push.claim.claimed = [{ recipientId: BEA_ID, email: null }];

    // Act
    const response = await POST(request(`Bearer ${SECRET}`));

    // Assert : un canal en panne n'empêche pas l'autre ; la réponse le dit.
    expect(response.status).toBe(503);
    expect(await response.text()).toBe('');
    expect(push.sent).toHaveLength(2);
  });

  it('ne réserve ni n’envoie aucun push quand le secret est refusé', async () => {
    // Arrange
    push.claim.claimed = [{ recipientId: BEA_ID, email: null }];

    // Act
    const response = await POST(request(`Bearer ${SECRET.slice(0, -1)}`));

    // Assert
    expect(response.status).toBe(404);
    expect(push.claim.claims).toEqual([]);
    expect(push.sent).toEqual([]);
  });

  it('n’écrit aucune adresse d’abonnement dans le journal technique', async () => {
    // Arrange : tous les envois échouent.
    push.claim.claimed = [{ recipientId: BEA_ID, email: null }];
    for (const endpoint of BEA_ENDPOINTS) {
      push.deliveries.set(endpoint, 'expired');
    }

    // Act
    await POST(request(`Bearer ${SECRET}`));

    // Assert
    const logged = output.flatMap((spy) => spy.mock.calls.map((call) => String(call[0]))).join();
    expect(logged).toContain('notification_push_failed');
    expect(logged).not.toContain('fcm.googleapis.com');
    expect(logged).not.toContain(BEA_ID);
  });
});

/** Invité prévenu par l'email d'invitation différé (8b-1). */
const ZOE_EMAIL = 'zoe@exemple.test';
const ZOE_ID = '0190f0f0-0000-7000-8000-0000000000d4';

describe('POST /api/internal/notifications/dispatch : emails d’invitation différés (8b-1, ADR 0023, D2)', () => {
  let push: PushRouteDoubles;

  beforeEach(() => {
    push = createPushRouteDoubles({ [BEA_ID]: BEA_ENDPOINTS });
    pushDependencies.current = push.dependencies;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('envoie le jour, les invitations puis le push, avec des compteurs cumulés sans adresse', async () => {
    // Arrange : un email du jour, deux invités (un échoue), deux appareils.
    doubles.claimed = [{ recipientId: BEA_ID, email: BEA_EMAIL }];
    doubles.invitationClaimed = [
      { recipientId: ZOE_ID, email: ZOE_EMAIL },
      { recipientId: '0190f0f0-0000-7000-8000-0000000000d5', email: 'yann@exemple.test' },
    ];
    doubles.failingAddresses.add('yann@exemple.test');
    push.claim.claimed = [{ recipientId: BEA_ID, email: null }];

    // Act
    const response = await POST(request(`Bearer ${SECRET}`));

    // Assert : 1 + 1 + 2 envoyés, 1 échec ; textes fixes inchangés.
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(JSON.parse(body)).toEqual({ sent: 4, failed: 1 });
    expect(doubles.sendAttempts).toEqual([
      { to: BEA_EMAIL, notice: 'item_opened_today' },
      { to: ZOE_EMAIL, notice: 'contact_invitation_received' },
      { to: 'yann@exemple.test', notice: 'contact_invitation_received' },
    ]);
    expect(push.sent).toHaveLength(2);
    for (const value of [BEA_EMAIL, BEA_ID, ZOE_EMAIL, ZOE_ID, 'yann@exemple.test']) {
      expect(body).not.toContain(value);
    }
    const logged = output.flatMap((spy) => spy.mock.calls.map((call) => String(call[0]))).join();
    expect(logged).not.toContain(ZOE_EMAIL);
    expect(logged).not.toContain(ZOE_ID);
    expect(logged).not.toMatch(/@/);
  });

  it('répond 503 vide si la réservation des invitations tombe, les deux autres envois étant tentés', async () => {
    // Arrange
    doubles.claimed = [{ recipientId: BEA_ID, email: BEA_EMAIL }];
    doubles.invitationClaimed = null;
    push.claim.claimed = [{ recipientId: BEA_ID, email: null }];

    // Act
    const response = await POST(request(`Bearer ${SECRET}`));

    // Assert
    expect(await snapshot(response)).toEqual({
      status: 503,
      body: '',
      headers: [
        ['cache-control', 'no-store'],
        ['x-content-type-options', 'nosniff'],
      ],
    });
    expect(doubles.sendAttempts).toEqual([{ to: BEA_EMAIL, notice: 'item_opened_today' }]);
    expect(push.sent).toHaveLength(2);
  });

  it('tente les invitations même si la base tombe pour les emails du jour', async () => {
    // Arrange
    doubles.claimed = null;
    doubles.invitationClaimed = [{ recipientId: ZOE_ID, email: ZOE_EMAIL }];

    // Act
    const response = await POST(request(`Bearer ${SECRET}`));

    // Assert
    expect(response.status).toBe(503);
    expect(doubles.sendAttempts).toEqual([
      { to: ZOE_EMAIL, notice: 'contact_invitation_received' },
    ]);
  });

  it('ne réserve aucune invitation quand le secret est refusé', async () => {
    // Arrange
    doubles.invitationClaimed = [{ recipientId: ZOE_ID, email: ZOE_EMAIL }];

    // Act
    const response = await POST(request(`Bearer ${SECRET.slice(0, -1)}`));

    // Assert
    expect(response.status).toBe(404);
    expect(doubles.claims).toEqual([]);
    expect(doubles.sendAttempts).toEqual([]);
  });

  it('donne aux trois envois le même début de passage : budget déjà consommé → aucune réservation', async () => {
    // Arrange : heure du serveur figée ; l'horloge des envois est déjà au-delà
    // du budget compté depuis le début du passage.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-24T07:00:00Z'));
    const start = Date.now();
    doubles.clock = start + 4 * 60 * 1000 + 1;
    doubles.claimed = [{ recipientId: BEA_ID, email: BEA_EMAIL }];
    doubles.invitationClaimed = [{ recipientId: ZOE_ID, email: ZOE_EMAIL }];
    push.claim.claimed = [{ recipientId: BEA_ID, email: null }];
    pushDependencies.current = { ...push.dependencies, now: () => doubles.clock };

    // Act
    const response = await POST(request(`Bearer ${SECRET}`));

    // Assert : rien de réservé (tout reste dû pour le passage suivant).
    expect(response.status).toBe(200);
    expect(JSON.parse(await response.text())).toEqual({ sent: 0, failed: 0 });
    expect(doubles.claims).toEqual([]);
    expect(push.claim.claims).toEqual([]);
  });
});
