/**
 * Tests end-to-end de la maintenance planifiée (étape 8a, ADR 0022), contre
 * la pile Supabase locale (base, API de stockage) et le build de production.
 *
 * Couvre :
 * - route interne `POST /api/internal/maintenance` (D1) : sans en-tête,
 *   mauvais secret, préfixe du bon secret, autre schéma → le MÊME 404 vide
 *   (statut, corps, en-têtes) ; autre méthode, même avec le bon secret → le
 *   même 404 ; bon secret → 200 `{ rows, files, failed, alerts }`, exactement
 *   ces clés, des entiers positifs ou nuls (`alerts` : 0 ou 1),
 *   `no-store`, `nosniff`, aucun identifiant ni chemin ;
 * - parcours complet (D2, D3) : une expéditrice crée un calendrier, y envoie
 *   une photo (photo et miniature chiffrées dans le bucket), puis le
 *   supprime ; la suppression est ANTIDATÉE de 25 h et les fichiers de 2 h
 *   en base ; après un passage de la route, la ligne du calendrier, son item
 *   et ses deux fichiers ont disparu (base ET API de stockage) ;
 * - alertes sur comportements anormaux (8c, ADR 0040) : un compte connecté
 *   demande 20 fois le fichier d'un item inexistant par la route de
 *   révélation (20 vrais refus de livraison, comptés par la base) ; le
 *   passage suivant répond `alerts: 1` et un email sans contenu arrive dans
 *   Mailpit à l'adresse d'exploitation (catégories et nombres seulement, ni
 *   lien, ni adresse, ni identifiant) ; un second passage ne renvoie pas
 *   d'email pour la même catégorie (plafond de 6 h) ;
 * - alerte de sortie de données (lot C, ADR 0051, D2) : un compte dont le
 *   volume livré sur 24 h est placé à 600 Mio en base (au-delà des 512 Mio
 *   par compte) ; le passage suivant répond `alerts: 1` et un email
 *   « sortie de données » arrive, avec les volumes en Mio seulement (ni
 *   nombre d'octets brut, ni lien, ni adresse, ni identifiant).
 *
 * Exécution séquentielle de ce fichier (`mode: 'default'`) : seul ce
 * fichier appelle la route ; sans parallélisme interne, aucun autre passage
 * ne peut réserver l'alerte entre la remise à zéro de son état et l'appel du
 * test, ce qui rend `alerts: 1` déterministe. L'état des alertes
 * (`private.security_alert_state`, quatre lignes au plus) est remis à zéro
 * pour la seule catégorie testée (`access_refused` ou `egress`), par `psql`
 * sur la pile LOCALE : sans cela, une alerte envoyée par un lancement
 * précédent de moins de 6 h bloquerait le test.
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
 * variable, 503 base en panne, lots, budget de durée, échecs de suppression,
 * seuils exacts des alertes et dépassement fort (security-alerts.test.ts),
 * réservation concurrente (pgTAP 052). Signaux de volume sur la fenêtre de
 * 24 h et purge des tranches de volume : pgTAP 057.
 */
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test';

import { assignUniqueIp, readAccessToken, sessionIdentity } from './support/auth-flows';
import {
  countEmailsWithSubject,
  NOTIFICATION_DISPATCH_SECRET,
  OPS_ALERT_EMAIL,
  waitForEmailWithSubject,
} from './support/local-stack';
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

// Voir l'en-tête : aucun passage concurrent de la route depuis ce fichier.
test.describe.configure({ mode: 'default' });

/** Item jamais créé (UUID v7 bien formé). */
const UNKNOWN_ITEM_ID = '0190f0f0-0000-7000-8000-00000000a1e7';
/** Fragment du sujet de l'email d'alerte des refus de livraison. */
const ACCESS_REFUSED_SUBJECT = 'refus d’accès';
/** Fragment du sujet de l'email d'alerte de sortie de données (ADR 0051). */
const EGRESS_SUBJECT = 'sortie de données';
/** Volume placé pour le compte de l'alerte egress : 600 Mio, en octets. */
const EGRESS_ACCOUNT_BYTES = 600 * 1_048_576;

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
): Promise<{ rows: number; files: number; failed: number; alerts: number }> {
  expect(response.status()).toBe(200);
  expect(response.headers()['cache-control']).toBe('no-store');
  expect(response.headers()['x-content-type-options']).toBe('nosniff');
  expect(response.headers()['content-type']).toMatch(/^application\/json/);
  const text = await response.text();
  const body = JSON.parse(text) as Record<string, unknown>;
  expect(Object.keys(body).sort()).toEqual(['alerts', 'failed', 'files', 'rows']);
  for (const key of ['rows', 'files', 'failed', 'alerts']) {
    expect(Number.isInteger(body[key]), key).toBe(true);
    expect(body[key] as number, key).toBeGreaterThanOrEqual(0);
  }
  // Un seul email groupé au plus par passage (ADR 0040, D4).
  expect(body['alerts'] as number).toBeLessThanOrEqual(1);
  // Ni identifiant, ni chemin de fichier.
  expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}|\/|photo|thumbnail/);
  return body as { rows: number; files: number; failed: number; alerts: number };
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

/**
 * Refus de livraison comptés par la base sur la dernière heure (même
 * fenêtre que `public.read_security_signals`).
 *
 * @returns Le nombre de refus.
 */
function accessRefusedLastHour(): number {
  return Number(
    runSql(
      `select coalesce(sum(signal_count), 0) from private.security_signal_counts
         where signal = 'item_access_refused' and bucket_start > now() - interval '1 hour';`,
    ),
  );
}

test.describe('alerte sur des refus de livraison (ADR 0040)', () => {
  test('20 refus de livraison : alerts 1 et un email sans contenu à l’adresse d’exploitation, une seule fois', async ({
    page,
    request,
  }) => {
    test.setTimeout(120_000);

    // Arrange : un compte connecté, et l'état de la catégorie remis à zéro
    // (voir l'en-tête).
    await createVerifiedAccount(page, 'alerte');
    runSql(`delete from private.security_alert_state where category = 'access_refused';`);

    // Arrange : 20 vrais refus (seuil exact), par la route de révélation.
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const refused = await page.request.get(`/api/item-reveal/${UNKNOWN_ITEM_ID}/photo`, {
        headers: { 'sec-fetch-site': 'same-origin' },
        failOnStatusCode: false,
        maxRedirects: 0,
      });
      expect(refused.status()).toBe(404);
    }
    expect(accessRefusedLastHour()).toBeGreaterThanOrEqual(20);
    const before = new Date(Date.now() - 1_000);

    // Act : un passage de la maintenance.
    const counters = await expectCounters(
      await callMaintenance(request, { authorization: AUTHORIZED }),
    );

    // Assert : un email est parti, à l'adresse d'exploitation seulement.
    expect(counters.alerts).toBe(1);
    const email = await waitForEmailWithSubject(OPS_ALERT_EMAIL, ACCESS_REFUSED_SUBJECT, {
      after: before,
    });
    expect(email.subject).toContain('Lueur : alerte d’exploitation');
    expect(email.text).toMatch(/Refus de livraison[^\n]*: (\d+)/);
    const refusals = Number(/Refus de livraison[^\n]*: (\d+)/.exec(email.text)?.[1]);
    expect(refusals).toBeGreaterThanOrEqual(20);
    // Règles 5 et 10 : ni lien, ni adresse, ni identifiant, ni HTML.
    expect(email.html).toBe('');
    expect(email.text).not.toMatch(/https?:|@|[0-9a-f]{8}-[0-9a-f]{4}/i);

    // Act + Assert : un second passage ne renvoie pas la même catégorie
    // (plafond de 6 h), même si les refus sont toujours au-dessus du seuil.
    // Exception (dépassement fort, 5 × 20 = 100 refus dans l'heure) : des
    // lancements répétés en moins d'une heure peuvent l'atteindre ; l'email
    // repart alors, comme prévu par la relecture 8c-1 (N3).
    const strong = accessRefusedLastHour() >= 100;
    const sentBefore = await countEmailsWithSubject(OPS_ALERT_EMAIL, ACCESS_REFUSED_SUBJECT);
    await expectCounters(await callMaintenance(request, { authorization: AUTHORIZED }));
    await expect
      .poll(() => countEmailsWithSubject(OPS_ALERT_EMAIL, ACCESS_REFUSED_SUBJECT), {
        timeout: 5_000,
      })
      .toBe(strong ? sentBefore + 1 : sentBefore);
  });
});

test.describe('alerte de sortie de données (ADR 0051)', () => {
  test('un compte à 600 Mio livrés sur 24 h : alerts 1 et un email en Mio, sans donnée de compte', async ({
    page,
    context,
    request,
  }) => {
    test.setTimeout(120_000);

    // Arrange : un compte, et l'état de la catégorie remis à zéro (voir
    // l'en-tête).
    await createVerifiedAccount(page, 'sortie');
    const userId = sqlUuid(sessionIdentity(await readAccessToken(context)).userId);
    runSql(`delete from private.security_alert_state where category = 'egress';`);

    try {
      // Arrange : 600 Mio livrés à ce compte dans l'heure en cours (au-delà
      // du seuil de 512 Mio par compte, sous le seuil fort de 1 Gio).
      runSql(
        `insert into private.download_volume_buckets (user_id, bucket_start, byte_count)
           values ('${userId}', private.download_volume_bucket_start(now()),
                   ${String(EGRESS_ACCOUNT_BYTES)});`,
      );
      const before = new Date(Date.now() - 1_000);

      // Act : un passage de la maintenance.
      const counters = await expectCounters(
        await callMaintenance(request, { authorization: AUTHORIZED }),
      );

      // Assert : un email « sortie de données » à l'adresse d'exploitation.
      expect(counters.alerts).toBe(1);
      const email = await waitForEmailWithSubject(OPS_ALERT_EMAIL, EGRESS_SUBJECT, {
        after: before,
      });
      expect(email.subject).toContain('Lueur : alerte d’exploitation');
      const largest =
        /Plus gros volume livré à un seul compte sur 24 h : ([\d\s\u202f]+) Mio/u.exec(email.text);
      expect(largest).not.toBeNull();
      expect(Number((largest?.[1] ?? '').replace(/\D/g, ''))).toBeGreaterThanOrEqual(600);
      expect(email.text).toMatch(/Volume livré à tous les comptes sur 24 h : [\d\s\u202f]+ Mio/u);
      // Règles 5 et 10 : ni octets bruts, ni lien, ni adresse, ni identifiant,
      // ni HTML.
      expect(email.text).not.toContain(String(EGRESS_ACCOUNT_BYTES));
      expect(email.html).toBe('');
      expect(email.text).not.toMatch(/https?:|@|[0-9a-f]{8}-[0-9a-f]{4}/i);
      expect(email.text).not.toContain(userId);
    } finally {
      // Aucun volume laissé dans les signaux des passages suivants.
      runSql(`delete from private.download_volume_buckets where user_id = '${userId}';`);
    }
  });
});
