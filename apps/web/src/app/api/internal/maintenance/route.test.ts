/**
 * Tests de la route interne de maintenance, `POST /api/internal/maintenance`
 * (étape 8a, ADR 0022, D1).
 *
 * La configuration et l'assemblage des dépendances sont remplacés (aucune
 * base, aucun stockage) ; la comparaison du secret, elle, passe par la VRAIE
 * `@lueur/crypto/server` (libsodium), via le contrôle partagé
 * `server/http/internal-route.ts`, pour que le test échoue si la protection
 * est retirée ou affaiblie.
 *
 * Règles protégées :
 * - variable absente → 404 vide (route désactivée), sans aucun passage ;
 * - secret absent, faux, préfixe ou suffixe du bon, autre schéma que
 *   `Bearer` → le MÊME 404 vide (statut, corps, en-têtes), sans purge ni
 *   suppression ;
 * - GET, HEAD (découle de GET), PUT, PATCH, DELETE, OPTIONS → le même 404
 *   vide, même avec le bon secret, sans passage ;
 * - bon secret → 200 `{ rows, files, failed }`, exactement ces clés, aucun
 *   nom de fichier ; base en panne → 503 vide ;
 * - toute réponse : `Cache-Control: no-store`, `X-Content-Type-Options:
 *   nosniff` ;
 * - ni le secret ni un nom de fichier dans le journal technique.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import {
  createMaintenanceDoubles,
  orphanBatch,
  type MaintenanceDoubles,
} from '../../../../features/maintenance/application/test-doubles';

/** Configuration renvoyée par la fausse `getServerEnvironment`. */
const { environment, dependencies } = vi.hoisted(() => {
  const values: Record<string, string | undefined> = {};
  const holder: { current: unknown } = { current: undefined };
  return { environment: values, dependencies: holder };
});

vi.mock('../../../../server/config/environment', () => ({
  getServerEnvironment: () => environment,
}));

vi.mock('../../../../features/maintenance/interface/composition', () => ({
  createMaintenanceDependencies: () => dependencies.current,
}));

import type { NextRequest } from 'next/server';

import { DELETE, GET, OPTIONS, PATCH, POST, PUT } from './route';

/**
 * Secret factice de 40 caractères, assemblé à l'exécution (aucune valeur
 * ressemblant à un secret dans le dépôt, pour gitleaks).
 */
const SECRET = ['route', 'maintenance', 'planificateur', 'factice'].join('-').padEnd(40, 'z');
/** En-têtes de toute réponse de la route. */
const ROUTE_HEADERS = [
  ['cache-control', 'no-store'],
  ['x-content-type-options', 'nosniff'],
];

let doubles: MaintenanceDoubles;
let output: MockInstance<typeof console.warn>[];

beforeEach(() => {
  doubles = createMaintenanceDoubles();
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
  return new Request('http://127.0.0.1/api/internal/maintenance', {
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

describe('POST /api/internal/maintenance : refus', () => {
  it('répond 404 vide sans aucun passage quand la variable est absente (route désactivée)', async () => {
    // Arrange
    environment['LUEUR_NOTIFICATION_DISPATCH_SECRET'] = undefined;

    // Act
    const response = await POST(request(`Bearer ${SECRET}`));

    // Assert
    expect(await snapshot(response)).toEqual({ status: 404, body: '', headers: ROUTE_HEADERS });
    expect(doubles.calls).toEqual([]);
  });

  it.each([
    ['sans en-tête', null],
    ['en-tête vide', ''],
    ['schéma seul', 'Bearer '],
    ['mauvais secret', `Bearer ${'y'.repeat(40)}`],
    ['préfixe du bon secret', `Bearer ${SECRET.slice(0, -1)}`],
    ['bon secret suivi d’un caractère', `Bearer ${SECRET}z`],
    ['schéma en minuscules', `bearer ${SECRET}`],
    ['schéma Basic', `Basic ${SECRET}`],
    ['bon secret sans schéma', SECRET],
    ['deux espaces', `Bearer  ${SECRET}`],
    // Pas d'« espace finale » : `Headers` (standard Fetch) retire les blancs
    // de début et de fin d'une valeur, comme un vrai serveur HTTP ; la route
    // reçoit alors exactement le bon secret.
  ])('répond le même 404 vide (%s), sans purge ni suppression', async (_label, authorization) => {
    // Arrange : réponse de référence (variable absente), et des orphelins
    // qui ne doivent jamais être touchés.
    environment['LUEUR_NOTIFICATION_DISPATCH_SECRET'] = undefined;
    const reference = await snapshot(await POST(request(null)));
    environment['LUEUR_NOTIFICATION_DISPATCH_SECRET'] = SECRET;
    doubles.settings.batches = [orphanBatch(3, 1)];

    // Act
    const refused = await snapshot(await POST(request(authorization)));

    // Assert : indistinguable de la route désactivée.
    expect(refused).toEqual(reference);
    expect(refused.status).toBe(404);
    expect(doubles.calls).toEqual([]);
  });

  it.each([
    ['GET', GET],
    ['PUT', PUT],
    ['PATCH', PATCH],
    ['DELETE', DELETE],
    ['OPTIONS', OPTIONS],
  ])('répond le même 404 vide à %s, sans aucun passage', async (_method, handler) => {
    // Arrange
    const reference = await snapshot(await POST(request(null)));

    // Act
    const response = await snapshot(handler());

    // Assert
    expect(response).toEqual(reference);
    expect(response).toEqual({ status: 404, body: '', headers: ROUTE_HEADERS });
    expect(doubles.calls).toEqual([]);
  });
});

describe('POST /api/internal/maintenance : autorisée', () => {
  it('répond 200 avec exactement { rows, files, failed }, en no-store et nosniff', async () => {
    // Arrange : 9 lignes purgées, un lot supprimé, un lot en échec.
    const names = [...orphanBatch(500, 1), ...orphanBatch(2, 2)];
    doubles.settings.purges = 9;
    doubles.settings.batches = [names.slice(0, 500), names.slice(500)];
    doubles.settings.failingRemovals.add(2);

    // Act
    const response = await POST(request(`Bearer ${SECRET}`));

    // Assert
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('content-type')).toMatch(/^application\/json/);
    const body = await response.text();
    const parsed = JSON.parse(body) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(['failed', 'files', 'rows']);
    expect(parsed).toEqual({ rows: 9, files: 500, failed: 2 });
    expect(body).not.toContain('/photo');
    expect(body).not.toContain('0190f0f0');
    expect(doubles.calls[0]).toBe('store.runPurges');
  });

  it('répond 200 avec des zéros quand il n’y a rien à faire', async () => {
    // Act
    const response = await POST(request(`Bearer ${SECRET}`));

    // Assert
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ rows: 0, files: 0, failed: 0 });
  });

  it.each([
    ['les purges', () => (doubles.settings.purges = null)],
    ['le premier lot d’orphelins', () => (doubles.settings.batches = [null])],
  ])('répond 503 vide si la base ne répond pas pour %s', async (_label, breakStore) => {
    // Arrange
    breakStore();

    // Act
    const response = await POST(request(`Bearer ${SECRET}`));

    // Assert
    expect(await snapshot(response)).toEqual({ status: 503, body: '', headers: ROUTE_HEADERS });
  });

  it('n’écrit ni le secret ni un nom de fichier dans le journal technique', async () => {
    // Arrange : un échec de suppression, puis un refus de secret.
    doubles.settings.batches = [orphanBatch(3, 1)];
    doubles.settings.failingRemovals.add(1);

    // Act
    await POST(request(`Bearer ${SECRET}`));
    await POST(request(`Bearer ${SECRET.slice(0, -1)}`));

    // Assert
    const logged = output.flatMap((spy) => spy.mock.calls.map((call) => String(call[0]))).join();
    expect(logged).toContain('media_cleanup_failed');
    expect(logged).toContain('internal_route_refused');
    expect(logged).not.toContain(SECRET.slice(0, 20));
    expect(logged).not.toContain('0190f0f0');
  });
});
