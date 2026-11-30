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
 *   nosniff`.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { DispatchDoubles } from '../../../../../features/notifications/application/test-doubles';
import { createDispatchDoubles } from '../../../../../features/notifications/application/test-doubles';

/** Configuration renvoyée par la fausse `getServerEnvironment`. */
const { environment, dependencies } = vi.hoisted(() => {
  const values: Record<string, string | undefined> = {};
  const holder: { current: unknown } = { current: undefined };
  return { environment: values, dependencies: holder };
});

vi.mock('../../../../../server/config/environment', () => ({
  getServerEnvironment: () => environment,
}));

vi.mock('../../../../../features/notifications/interface/composition', () => ({
  createDispatchDependencies: () => Promise.resolve(dependencies.current),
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
    expect(doubles.claims).toEqual([{ channel: 'email', limit: 25 }]);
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
