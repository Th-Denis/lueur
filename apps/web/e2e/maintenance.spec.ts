/**
 * Tests end-to-end de la maintenance planifiée (étape 8a, ADR 0022), contre
 * la pile Supabase locale (base, API de stockage) et le build de production.
 *
 * Couvre :
 * - route interne `POST /api/internal/maintenance` (D1) : sans en-tête,
 *   mauvais secret, préfixe du bon secret, autre schéma → le MÊME 404 vide
 *   (statut, corps, en-têtes) ; autre méthode, même avec le bon secret → le
 *   même 404 ; bon secret → 200 `{ rows, files, failed }`, exactement ces
 *   clés, des entiers positifs ou nuls, `no-store`, `nosniff`, aucun
 *   identifiant ni chemin ;
 * - parcours complet (D2, D3) : une expéditrice crée un calendrier, y envoie
 *   une photo (photo et miniature chiffrées dans le bucket), puis le
 *   supprime ; la suppression est ANTIDATÉE de 25 h et les fichiers de 2 h
 *   en base ; après un passage de la route, la ligne du calendrier, son item
 *   et ses deux fichiers ont disparu (base ET API de stockage).
 *
 * Antidatage : par `psql` en superutilisateur de la pile LOCALE, dans une
 * transaction qui pose `set local session_replication_role = replica`. Cela
 * suspend les triggers (règles des calendriers, date de mise à jour du
 * stockage) pour CETTE transaction seulement : aucun trigger n'est désactivé
 * pour les autres sessions ni pour le site testé, et rien n'est modifié dans
 * le code ou la configuration. Seules des dates sont réécrites
 * (`calendars.created_at`, `updated_at` et `deleted_at`, que la contrainte
 * `calendars_deleted_at_check` veut ordonnées ; `storage.objects.created_at`),
 * aucune clé étrangère n'est touchée.
 *
 * Isolation : la route sert TOUTE la base locale. Elle ne purge que des
 * calendriers supprimés depuis plus de 24 h, des envois abandonnés depuis
 * plus de 24 h et des fichiers orphelins de plus d'1 h : jamais les données
 * d'un test en cours. Un passage simultané venu d'un autre test peut tenir
 * le verrou consultatif (rien purgé par ce passage-ci) ou avoir déjà fait le
 * travail : l'attente relance donc la route jusqu'à la disparition attendue.
 *
 * Non couvert ici (pgTAP 039) : items en attente depuis 24 h, révisions
 * remplacées, seuils exacts (23 h / 25 h, 30 min / 2 h), purges existantes,
 * verrou consultatif. Non couvert (unitaire) : route désactivée sans
 * variable, 503 base en panne, lots, budget de durée, échecs de suppression.
 */
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test';

import { assignUniqueIp } from './support/auth-flows';
import { NOTIFICATION_DISPATCH_SECRET } from './support/local-stack';
import {
  bucketNames,
  createCalendar,
  createVerifiedAccount,
  makeJpegWithExif,
  runSql,
  sqlUuid,
} from './support/photo-flows';
import { addPhotosToDay, closeDay } from './support/day-editor';

/** Route interne de maintenance. */
const MAINTENANCE_PATH = '/api/internal/maintenance';
/** En-tête du bon secret (le même que celui des notifications, ADR 0022, D1). */
const AUTHORIZED = `Bearer ${NOTIFICATION_DISPATCH_SECRET}`;

test.beforeEach(async ({ context }) => {
  await assignUniqueIp(context);
});

/**
 * Appelle la route de maintenance.
 *
 * @param request - Client HTTP de Playwright.
 * @param options.authorization - En-tête `Authorization` (omis si absent).
 * @param options.method - Méthode HTTP (POST par défaut).
 * @returns La réponse.
 */
function callMaintenance(
  request: APIRequestContext,
  options: { authorization?: string; method?: string } = {},
): Promise<APIResponse> {
  return request.fetch(MAINTENANCE_PATH, {
    method: options.method ?? 'POST',
    headers: options.authorization === undefined ? {} : { authorization: options.authorization },
    maxRedirects: 0,
    // Un passage peut supprimer jusqu'à 5 000 fichiers.
    timeout: 60_000,
  });
}

/**
 * Forme comparable d'une réponse : statut, corps et en-têtes (sauf la date,
 * et le nonce de la CSP, tiré à chaque réponse).
 *
 * @param response - Réponse.
 * @returns La forme.
 */
async function snapshot(response: APIResponse) {
  const headers = Object.entries(response.headers())
    .filter(([name]) => name !== 'date')
    .map(([name, value]) => [name, value.replace(/'nonce-[^']+'/g, "'nonce-…'")] as const)
    .sort(([left], [right]) => left.localeCompare(right));
  return { status: response.status(), body: await response.text(), headers };
}

/**
 * Vérifie le contrat d'une réponse autorisée et renvoie ses compteurs.
 *
 * @param response - Réponse du bon secret.
 * @returns Les compteurs.
 */
async function expectCounters(
  response: APIResponse,
): Promise<{ rows: number; files: number; failed: number }> {
  expect(response.status()).toBe(200);
  expect(response.headers()['cache-control']).toBe('no-store');
  expect(response.headers()['x-content-type-options']).toBe('nosniff');
  expect(response.headers()['content-type']).toMatch(/^application\/json/);
  const text = await response.text();
  const body = JSON.parse(text) as Record<string, unknown>;
  expect(Object.keys(body).sort()).toEqual(['failed', 'files', 'rows']);
  for (const key of ['rows', 'files', 'failed']) {
    expect(Number.isInteger(body[key]), key).toBe(true);
    expect(body[key] as number, key).toBeGreaterThanOrEqual(0);
  }
  // Ni identifiant, ni chemin de fichier.
  expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}|\/|photo|thumbnail/);
  return body as { rows: number; files: number; failed: number };
}

test.describe('route interne de maintenance', () => {
  test('sans en-tête ou mauvais secret : le même 404 vide ; bon secret : 200 avec les seuls compteurs', async ({
    request,
  }) => {
    // Arrange + Act : refus.
    const missing = await snapshot(await callMaintenance(request));
    const wrong = await snapshot(
      await callMaintenance(request, { authorization: `Bearer ${'x'.repeat(40)}` }),
    );
    const prefix = await snapshot(
      await callMaintenance(request, { authorization: AUTHORIZED.slice(0, -1) }),
    );
    const otherScheme = await snapshot(
      await callMaintenance(request, { authorization: `Basic ${NOTIFICATION_DISPATCH_SECRET}` }),
    );

    // Assert : refus vides et identiques, jamais mis en cache.
    expect(missing.status).toBe(404);
    expect(missing.body).toBe('');
    expect(Object.fromEntries(missing.headers)).toMatchObject({
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    expect(wrong).toEqual(missing);
    expect(prefix).toEqual(missing);
    expect(otherScheme).toEqual(missing);

    // Act + Assert : bon secret.
    await expectCounters(await callMaintenance(request, { authorization: AUTHORIZED }));
  });

  test('autre méthode que POST, même avec le bon secret : le même 404 vide', async ({
    request,
  }) => {
    // Arrange : réponse de référence (POST sans en-tête).
    const reference = await snapshot(await callMaintenance(request));

    // Act + Assert : jamais le 405 de Next.js, qui trahirait la route.
    for (const method of ['GET', 'PUT', 'PATCH', 'DELETE']) {
      const refused = await snapshot(
        await callMaintenance(request, { authorization: AUTHORIZED, method }),
      );
      expect(refused, method).toEqual(reference);
    }
  });
});

test.describe('purge d’un calendrier supprimé depuis plus de 24 h', () => {
  test('le calendrier, son item et ses fichiers disparaissent après un passage', async ({
    page,
    request,
  }) => {
    test.setTimeout(120_000);

    // Arrange : une expéditrice, un calendrier, une photo envoyée (prête).
    await createVerifiedAccount(page, 'menage');
    const calendarId = await createCalendar(page, 'Calendrier à purger');
    await addPhotosToDay(page, '2099-12-24T08:00', [
      { name: 'a-purger.jpg', mimeType: 'image/jpeg', buffer: await makeJpegWithExif(page, 200) },
    ]);
    await expect
      .poll(
        () =>
          runSql(
            `select string_agg(status::text, ',') from public.items
               where calendar_id = '${sqlUuid(calendarId)}';`,
          ),
        { timeout: 30_000 },
      )
      .toBe('ready');
    const itemId = sqlUuid(
      runSql(`select id from public.items where calendar_id = '${sqlUuid(calendarId)}';`),
    );
    const folder = `${calendarId}/${itemId}/1`;
    expect(await bucketNames(folder)).toEqual(['photo', 'thumbnail']);

    // Arrange : suppression par l'interface (suppression logique), édition
    // du jour fermée.
    await closeDay(page);
    // Suppression derrière le menu « ⋮ » (ADR 0028, D4).
    await page.getByRole('button', { name: 'Plus d’actions' }).click();
    await page.getByRole('button', { name: 'Supprimer ce calendrier' }).click();
    await page.getByRole('button', { name: 'Supprimer définitivement' }).click();
    await expect(page).toHaveURL(/\/calendriers$/);
    expect(
      runSql(`select deleted_at is not null from public.calendars where id = '${calendarId}';`),
    ).toBe('t');

    // Garde-fou : avant l'antidatage, un passage ne touche à rien (suppression
    // de moins de 24 h, fichiers de moins d'1 h).
    await expectCounters(await callMaintenance(request, { authorization: AUTHORIZED }));
    expect(runSql(`select count(*) from public.calendars where id = '${calendarId}';`)).toBe('1');
    expect(await bucketNames(folder)).toEqual(['photo', 'thumbnail']);

    // Arrange : antidatage (voir l'en-tête), dans une seule transaction.
    runSql(
      `begin;
       set local session_replication_role = replica;
       update public.calendars
         set created_at = now() - interval '30 days', updated_at = now() - interval '30 days',
             deleted_at = now() - interval '25 hours'
         where id = '${calendarId}';
       update storage.objects set created_at = now() - interval '2 hours'
         where bucket_id = 'item-media' and name like '${calendarId}/%';
       commit;`,
    );

    // Act : passages de la route, relancés tant que la purge n'est pas
    // visible (un passage simultané peut tenir le verrou).
    await expect
      .poll(
        async () => {
          await expectCounters(await callMaintenance(request, { authorization: AUTHORIZED }));
          return [
            runSql(`select count(*) from public.calendars where id = '${calendarId}';`),
            runSql(`select count(*) from public.items where id = '${itemId}';`),
            runSql(
              `select count(*) from storage.objects
                 where bucket_id = 'item-media' and name like '${calendarId}/%';`,
            ),
          ].join(',');
        },
        { timeout: 60_000, intervals: [1_000, 2_000, 5_000] },
      )
      .toBe('0,0,0');

    // Assert : l'API de stockage ne liste plus aucun fichier du calendrier.
    expect(await bucketNames(folder)).toEqual([]);
    expect(await bucketNames(calendarId)).toEqual([]);
  });
});
