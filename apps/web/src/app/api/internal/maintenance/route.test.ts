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
 * - bon secret → 200 `{ rows, files, failed, alerts }`, exactement ces clés, aucun
 *   nom de fichier ; base en panne → 503 vide ;
 * - toute réponse : `Cache-Control: no-store`, `X-Content-Type-Options:
 *   nosniff` ;
 * - ni le secret ni un nom de fichier dans le journal technique ;
 * - alertes (8c, ADR 0040) : contrôlées après la maintenance, même quand
 *   elle répond 503 (la réponse reste 503 vide) ; `alerts` vaut 1 quand un
 *   email est parti (dont `egress`, ADR 0051, sans aucun volume dans la
 *   réponse) ; une panne des signaux, ou un assemblage des
 *   dépendances qui lève, ne change pas la réponse et écrit
 *   `security_signals_unavailable` ; aucune alerte contrôlée pour une
 *   requête refusée.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import {
  createMaintenanceDoubles,
  createSecurityAlertDoubles,
  orphanBatch,
  QUIET_SIGNALS,
  type MaintenanceDoubles,
  type SecurityAlertDoubles,
} from '../../../../features/maintenance/application/test-doubles';

/** Configuration renvoyée par la fausse `getServerEnvironment`. */
const { environment, dependencies, alertDependencies } = vi.hoisted(() => {
  const values: Record<string, string | undefined> = {};
  const holder: { current: unknown } = { current: undefined };
  // Dépendances des alertes ; `throws` : l'assemblage lève (configuration
  // invalide, par exemple).
  const alertHolder: { current: unknown; throws: boolean } = { current: undefined, throws: false };
  return { environment: values, dependencies: holder, alertDependencies: alertHolder };
});

vi.mock('../../../../server/config/environment', () => ({
  getServerEnvironment: () => environment,
}));

vi.mock('../../../../features/maintenance/interface/composition', () => ({
  createMaintenanceDependencies: () => dependencies.current,
  // Contrôle des alertes (8c, ADR 0040) : doublures réglables, calmes par
  // défaut ; la décision elle-même est couverte par security-alerts.test.ts.
  createSecurityAlertDependencies: () => {
    if (alertDependencies.throws) {
      throw new Error('configuration invalide');
    }
    return alertDependencies.current;
  },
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
let alerts: SecurityAlertDoubles;
let output: MockInstance<typeof console.warn>[];

beforeEach(() => {
  doubles = createMaintenanceDoubles();
  dependencies.current = doubles.dependencies;
  alerts = createSecurityAlertDoubles();
  alertDependencies.current = alerts.dependencies;
  alertDependencies.throws = false;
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
  it('répond 200 avec exactement { rows, files, failed, alerts }, en no-store et nosniff', async () => {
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
    expect(Object.keys(parsed).sort()).toEqual(['alerts', 'failed', 'files', 'rows']);
    expect(parsed).toEqual({ rows: 9, files: 500, failed: 2, alerts: 0 });
    expect(body).not.toContain('/photo');
    expect(body).not.toContain('0190f0f0');
    expect(doubles.calls[0]).toBe('store.runPurges');
  });

  it('répond 200 avec des zéros quand il n’y a rien à faire', async () => {
    // Act
    const response = await POST(request(`Bearer ${SECRET}`));

    // Assert
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ rows: 0, files: 0, failed: 0, alerts: 0 });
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

describe('POST /api/internal/maintenance : alertes sur comportements anormaux (ADR 0040)', () => {
  /**
   * Codes techniques écrits pendant le test.
   *
   * @returns Les événements, dans l'ordre.
   */
  function technicalEvents(): string[] {
    return output.flatMap((spy) =>
      spy.mock.calls.map((call) => (JSON.parse(String(call[0])) as { event: string }).event),
    );
  }

  it('répond alerts: 1 quand une alerte est déclenchée et envoyée, après la maintenance', async () => {
    // Arrange : 20 refus de livraison (seuil exact de access_refused).
    alerts.settings.signals = { ...QUIET_SIGNALS, accessRefused: 20 };

    // Act
    const response = await POST(request(`Bearer ${SECRET}`));

    // Assert
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ rows: 0, files: 0, failed: 0, alerts: 1 });
    expect(alerts.sent.map((mail) => mail.categories)).toEqual([['access_refused']]);
    // La maintenance est passée avant le contrôle (purges en premier).
    expect(doubles.calls[0]).toBe('store.runPurges');
  });

  it('envoie une alerte egress à 1 Gio livré sur 24 h, sans aucun volume dans la réponse', async () => {
    // Arrange : seuil exact du volume total (ADR 0051, D2), en octets.
    alerts.settings.signals = { ...QUIET_SIGNALS, deliveredBytes24h: 1_073_741_824 };

    // Act
    const response = await POST(request(`Bearer ${SECRET}`));

    // Assert : mêmes quatre clés qu'avant, l'alerte est partie.
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(JSON.parse(body)).toEqual({ rows: 0, files: 0, failed: 0, alerts: 1 });
    expect(body).not.toContain('1073741824');
    expect(alerts.sent.map((mail) => mail.categories)).toEqual([['egress']]);
    expect(technicalEvents()).toContain('security_alert_egress');
  });

  it('répond alerts: 0 quand l’email d’alerte échoue, sans changer le statut', async () => {
    // Arrange
    alerts.settings.signals = { ...QUIET_SIGNALS, signInLocked: 5 };
    alerts.settings.delivered = false;

    // Act
    const response = await POST(request(`Bearer ${SECRET}`));

    // Assert
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ rows: 0, files: 0, failed: 0, alerts: 0 });
    expect(technicalEvents()).toContain('security_alert_mail_failed');
  });

  it('contrôle les alertes même quand la maintenance répond 503, et garde le 503 vide', async () => {
    // Arrange : purges en panne, refus de livraison au-dessus du seuil.
    doubles.settings.purges = null;
    doubles.settings.batches = [null];
    alerts.settings.signals = { ...QUIET_SIGNALS, accessRefused: 25 };

    // Act
    const response = await POST(request(`Bearer ${SECRET}`));

    // Assert : l'alerte est partie, la réponse ne la trahit pas.
    expect(await snapshot(response)).toEqual({ status: 503, body: '', headers: ROUTE_HEADERS });
    expect(alerts.sent).toHaveLength(1);
  });

  it('garde sa réponse 200 si les signaux sont illisibles', async () => {
    // Arrange
    alerts.settings.signals = null;

    // Act
    const response = await POST(request(`Bearer ${SECRET}`));

    // Assert
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ rows: 0, files: 0, failed: 0, alerts: 0 });
    expect(technicalEvents()).toContain('security_signals_unavailable');
  });

  it.each([
    ['la maintenance réussit', () => undefined, 200],
    ['la maintenance répond 503', () => (doubles.settings.purges = null), 503],
  ])(
    'garde sa réponse si l’assemblage des alertes lève (%s), et signale security_signals_unavailable',
    async (_label, arrangeMaintenance, status) => {
      // Arrange
      arrangeMaintenance();
      doubles.settings.batches = status === 503 ? [null] : [];
      alertDependencies.throws = true;

      // Act
      const response = await POST(request(`Bearer ${SECRET}`));

      // Assert : aucune exception ne remonte, aucune trace de l'erreur.
      expect(response.status).toBe(status);
      if (status === 200) {
        expect(await response.json()).toEqual({ rows: 0, files: 0, failed: 0, alerts: 0 });
      } else {
        expect(await response.text()).toBe('');
      }
      expect(technicalEvents()).toContain('security_signals_unavailable');
      const logged = output.flatMap((spy) => spy.mock.calls.map((call) => String(call[0]))).join();
      expect(logged).not.toContain('configuration invalide');
    },
  );

  it('ne contrôle aucune alerte pour une requête refusée', async () => {
    // Arrange
    alerts.settings.signals = { ...QUIET_SIGNALS, accessRefused: 25 };

    // Act
    const response = await POST(request(`Bearer ${SECRET.slice(0, -1)}`));

    // Assert
    expect(response.status).toBe(404);
    expect(alerts.calls).toEqual([]);
  });
});
