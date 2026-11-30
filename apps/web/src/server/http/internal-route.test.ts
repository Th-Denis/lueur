/**
 * Tests du contrôle d'accès partagé des routes internes du planificateur
 * (étapes 7b-1 et 8a, ADR 0020, D1 ; ADR 0022, D1).
 *
 * La configuration est remplacée ; la comparaison du secret passe par la
 * VRAIE `@lueur/crypto/server` (libsodium), pour que le test échoue si la
 * protection est retirée ou affaiblie.
 *
 * Règles protégées :
 * - variable absente → refus, sans comparaison ni signalement (route
 *   désactivée, rien à surveiller) ;
 * - seule la forme exacte `Bearer <secret>` est acceptée ; toute autre forme
 *   (schéma, espaces, longueur > 512) et tout secret faux sont refusés ;
 * - chaque refus de secret est signalé par `internal_route_refused`, sans
 *   l'en-tête ni la valeur présentée (règle 5) ;
 * - `internalNotFound` : 404 sans corps, `no-store`, `nosniff`.
 *
 * Non testé : une espace en fin d'en-tête. `Headers` (standard Fetch) retire
 * les blancs de début et de fin de toute valeur avant que la route ne la
 * lise ; « Bearer <secret> » suivi d'une espace est donc, à juste titre, le
 * bon secret.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

const { environment } = vi.hoisted(() => {
  const values: Record<string, string | undefined> = {};
  return { environment: values };
});

vi.mock('../config/environment', () => ({
  getServerEnvironment: () => environment,
}));

import {
  INTERNAL_ROUTE_HEADERS,
  internalNotFound,
  isAuthorizedInternalRequest,
} from './internal-route';

/** Secret factice, assemblé à l'exécution (gitleaks). */
const SECRET = ['controle', 'interne', 'factice'].join('-').padEnd(48, 'q');

let output: MockInstance<typeof console.warn>[];

beforeEach(() => {
  environment['LUEUR_SERVER_SECRET'] = Buffer.alloc(32, 9).toString('base64');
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
 * Requête portant un en-tête `Authorization` donné.
 *
 * @param authorization - Valeur, ou `null` pour l'omettre.
 * @returns La requête.
 */
function request(authorization: string | null): Request {
  const headers = new Headers();
  if (authorization !== null) {
    headers.set('authorization', authorization);
  }
  return new Request('http://127.0.0.1/api/internal/x', { method: 'POST', headers });
}

/**
 * Lignes écrites dans le journal technique.
 *
 * @returns Les lignes brutes.
 */
function loggedLines(): string[] {
  return output.flatMap((spy) => spy.mock.calls.map((call) => String(call[0])));
}

describe('isAuthorizedInternalRequest', () => {
  it('accepte exactement « Bearer <secret> »', async () => {
    // Act + Assert
    await expect(isAuthorizedInternalRequest(request(`Bearer ${SECRET}`))).resolves.toBe(true);
    expect(loggedLines()).toEqual([]);
  });

  it('refuse sans signalement quand la variable est absente, même avec un jeton', async () => {
    // Arrange
    environment['LUEUR_NOTIFICATION_DISPATCH_SECRET'] = undefined;

    // Act
    const authorized = await isAuthorizedInternalRequest(request(`Bearer ${SECRET}`));

    // Assert
    expect(authorized).toBe(false);
    expect(loggedLines()).toEqual([]);
  });

  it.each([
    ['sans en-tête', null],
    ['en-tête vide', ''],
    ['schéma seul', 'Bearer '],
    ['mauvais secret de même longueur', `Bearer ${'x'.repeat(SECRET.length)}`],
    ['préfixe du bon secret', `Bearer ${SECRET.slice(0, -1)}`],
    ['bon secret suivi d’un caractère', `Bearer ${SECRET}q`],
    ['schéma en minuscules', `bearer ${SECRET}`],
    ['schéma Basic', `Basic ${SECRET}`],
    ['sans schéma', SECRET],
    ['deux espaces', `Bearer  ${SECRET}`],
    ['tabulation', `Bearer\t${SECRET}`],
    ['jeton de 513 caractères', `Bearer ${'a'.repeat(513)}`],
  ])('refuse et signale sans détail (%s)', async (_label, authorization) => {
    // Act
    const authorized = await isAuthorizedInternalRequest(request(authorization));

    // Assert
    expect(authorized).toBe(false);
    const lines = loggedLines();
    expect(lines.map((line) => (JSON.parse(line) as { event: string }).event)).toEqual([
      'internal_route_refused',
    ]);
    expect(lines.join()).not.toContain(SECRET.slice(0, 16));
    expect(lines.join()).not.toContain('Bearer');
  });
});

describe('internalNotFound', () => {
  it('répond 404 sans corps, jamais mis en cache ni interprété', async () => {
    // Act
    const response = internalNotFound();

    // Assert
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('');
    expect([...response.headers.entries()].sort()).toEqual([
      ['cache-control', 'no-store'],
      ['x-content-type-options', 'nosniff'],
    ]);
    expect(INTERNAL_ROUTE_HEADERS).toEqual({
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
  });
});
