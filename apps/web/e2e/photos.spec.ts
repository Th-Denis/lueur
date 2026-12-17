/**
 * Tests end-to-end des photos d'un calendrier (étape 5c-2, ADR 0017), contre
 * la pile Supabase locale et le build de production.
 *
 * Couvre :
 * Depuis l'ADR 0026, les photos se gèrent dans la grille du mois : chaque
 * geste passe par l'édition du jour (`support/day-editor.ts`).
 *
 * - envoi d'une photo (propriétaire et un destinataire) : « prête »,
 *   item `ready` en base avec deux accès (propriétaire et destinataire), deux
 *   fichiers dans le bucket `{cal}/{item}/1/photo` et `/thumbnail`, identiques
 *   aux corps envoyés ;
 * - règle 1 : aucune requête ne contient la photo source (segment EXIF
 *   distinctif, fragment des données d'image) ; les fichiers déposés ne sont
 *   pas des JPEG ;
 * - N6 et route d'envoi : un PUT rejoué (même URL, même corps ou corps forgé
 *   de même taille, mêmes cookies) → 400 sur un item prêt, 409 sur un item en
 *   attente dont le fichier existe, jamais 204, fichier inchangé ; PUT d'un
 *   AUTRE compte → 400 ; Origin étranger → 403 ; sans session → 401 ;
 *   Content-Type différent → 400 ; corps de taille différente → 400 ;
 * - remplacement : révision 2, « prête », fichiers de la révision 1
 *   purgés du bucket après la réponse ;
 * - retrait après confirmation : plus de ligne, fichiers purgés (aussi pour
 *   un envoi inachevé) ;
 * - destinataire ajouté après l'envoi : il reçoit un accès à la révision
 *   courante ;
 * - clé d'un destinataire changée en silence : envoi bloqué dans le
 *   navigateur, aucune action serveur, aucun dépôt ;
 * - gel : une photo dont la date est passée pour un destinataire actuel ne
 *   peut plus être remplacée ni retirée (« déjà ouverte ») : la base refuse
 *   même depuis une vue périmée qui propose encore ces gestes, et la vue à
 *   jour la montre « figée », sans « Remplacer » ni « Retirer » ;
 * - 5 photos par jour (ADR 0026, D4) : 5 photos sélectionnées d'un coup sont
 *   envoyées l'une après l'autre, la case montre une pile « ×5 », l'ajout
 *   est désactivé ; une 6e est refusée par la base même si le navigateur
 *   la laissait passer ; après un retrait, l'ajout redevient possible ;
 * - fichier non image et date invalide refusés dans le navigateur, sans
 *   aucune requête.
 *
 * Non couvert ici : les places d'envoi simultanées (unitaire,
 * `upload-slots.test.ts`), le compteur `calendar_change` (unitaire et pgTAP),
 * l'ouverture par le destinataire (étape 7), le HEIC (décodé par Safari
 * seulement ; reconnaissance binaire couverte en unitaire).
 */
import {
  expect,
  request as playwrightRequest,
  test,
  type APIRequestContext,
  type Page,
} from '@playwright/test';

import {
  assignUniqueIp,
  nextTestIp,
  openOtherDevice,
  readAccessToken,
  sessionIdentity,
} from './support/auth-flows';
import {
  addRecipient,
  becomeContacts,
  bucketNames,
  contactIn,
  createCalendar,
  createVerifiedAccount,
  downloadObject,
  EXIF_MARKER,
  installUploadRecorder,
  makeJpegWithExif,
  recordedUploads,
  type RecordedUpload,
  runSql,
  sqlRows,
  sqlUuid,
} from './support/photo-flows';
import {
  addPhotosToDay,
  closeDay,
  confirmPendingPhotos,
  dayCell,
  dayEditor,
  dayPhotoRow,
  FROZEN,
  goToMonth,
  openDay,
  READY,
  UNFINISHED,
} from './support/day-editor';

/** Messages affichés. */
const INCOMPLETE_MESSAGE = 'L’envoi de la photo n’est pas allé jusqu’au bout. Réessayez.';
const FROZEN_MESSAGE = 'Cette case est déjà ouverte pour au moins un destinataire';
const SEAL_BLOCKED = 'La clé d’un destinataire a changé ou est illisible';
const UNSUPPORTED_MESSAGE = 'Choisissez une photo JPEG, PNG ou HEIC.';
const INVALID_DATE_MESSAGE = 'Choisissez une date et une heure d’ouverture valides.';
const CHANGED_NOTE = '(clé changée : à vérifier de nouveau avant tout partage)';
/** Chemin de la route d'envoi. */
const UPLOAD_PATH = /\/api\/item-media\/([0-9a-f-]{36})\/(\d+)\/(photo|thumbnail)$/;

test.beforeEach(async ({ context }) => {
  await assignUniqueIp(context);
});

/** Requête observée par la page. */
interface Observed {
  readonly method: string;
  readonly url: string;
  readonly actionId: string | undefined;
  readonly body: Buffer;
}

/**
 * Journal de toutes les requêtes de la page qui portent un corps.
 *
 * @param page - Page Playwright.
 * @returns Le journal, rempli au fil de l'eau.
 */
function recordRequests(page: Page): Observed[] {
  const observed: Observed[] = [];
  page.on('request', (request) => {
    if (request.method() !== 'GET') {
      observed.push({
        method: request.method(),
        url: request.url(),
        actionId: request.headers()['next-action'],
        body: request.postDataBuffer() ?? Buffer.alloc(0),
      });
    }
  });
  return observed;
}

/**
 * Ouvre le jour de la photo, choisit l'heure et la photo, puis valide la
 * liste « Avant l'envoi » sans retouche (édition du jour, ADR 0026 et 0033).
 *
 * @param page - Page du calendrier.
 * @param file - Fichier choisi.
 * @param when - Date et heure (AAAA-MM-JJTHH:MM).
 */
async function submitPhoto(
  page: Page,
  file: { name: string; mimeType: string; buffer: Buffer },
  when: string,
): Promise<void> {
  await addPhotosToDay(page, when, [file]);
}

/**
 * Ligne d'une photo de l'édition du jour ouverte, par sa date affichée.
 *
 * @param page - Page du calendrier.
 * @param when - Fragment de la date affichée (« 24 décembre 2099 »).
 * @returns Le localisateur.
 */
function photoRow(page: Page, when: string) {
  return dayPhotoRow(page, when);
}

/**
 * Alerte de l'édition du jour ouverte.
 *
 * @param page - Page du calendrier.
 * @returns Le localisateur.
 */
function editorAlert(page: Page) {
  return dayEditor(page).getByRole('alert');
}

/**
 * Items d'un calendrier en base : identifiant, révision, état.
 *
 * @param calendarId - Calendrier.
 * @returns Les lignes `id|revision|status`, par date d'ouverture.
 */
function itemRows(calendarId: string): string[] {
  return sqlRows(
    `select id || '|' || revision || '|' || status from public.items
       where calendar_id = '${sqlUuid(calendarId)}' order by reveal_local, id;`,
  );
}

/**
 * Accès déposés pour un item : destinataire et révision.
 *
 * @param itemId - Item.
 * @returns Les lignes `recipient_id|item_revision`, triées.
 */
function itemKeyRows(itemId: string): string[] {
  return sqlRows(
    `select recipient_id || '|' || item_revision from public.item_keys
       where item_id = '${sqlUuid(itemId)}' order by recipient_id;`,
  );
}

/**
 * Envoie un PUT à la route d'envoi depuis un contexte donné (cookies compris).
 *
 * @param api - Contexte de requêtes.
 * @param url - Adresse complète de la route.
 * @param body - Corps.
 * @param headers - En-têtes (Origin et Content-Type par défaut ceux d'une page).
 * @returns Le statut HTTP.
 */
async function putMedia(
  api: APIRequestContext,
  url: string,
  body: Buffer,
  headers: Record<string, string> = {},
): Promise<number> {
  const response = await api.put(url, {
    headers: {
      origin: new URL(url).origin,
      'content-type': 'application/octet-stream',
      ...headers,
    },
    data: body,
    failOnStatusCode: false,
  });
  // Réponse vide, sans détail (règle 5).
  expect(await response.body()).toHaveLength(0);
  return response.status();
}

/**
 * Corps forgé de même taille qu'un corps capturé (octets différents).
 *
 * @param body - Corps capturé.
 * @returns Le corps forgé.
 */
function forgedLike(body: Buffer): Buffer {
  return Buffer.from(body.map((byte) => byte ^ 0xa5));
}

test.describe('envoi, remplacement et retrait d’une photo', () => {
  test('photo chiffrée de bout en bout ; dépôt jamais rejouable ni réécrit (N6) ; remplacement et retrait purgent le stockage', async ({
    page,
    context,
    browser,
    baseURL,
  }) => {
    // Trois comptes (Argon2id), deux envois, deux purges : délai élargi.
    test.setTimeout(300_000);

    // Arrange : A (propriétaire) et B en contact ; C sans lien (attaquant).
    const alice = await createVerifiedAccount(page, 'ph-a');
    const second = await openOtherDevice(browser, baseURL);
    const bea = await createVerifiedAccount(second.page, 'ph-b');
    const attacker = await openOtherDevice(browser, baseURL);
    await createVerifiedAccount(attacker.page, 'ph-c');
    const aliceId = sessionIdentity(await readAccessToken(context)).userId;
    const beaId = sessionIdentity(await readAccessToken(second.context)).userId;
    await becomeContacts(second.page, page, alice, bea);
    const calendarId = await createCalendar(page, 'Calendrier des photos');
    await addRecipient(page, bea);

    // Arrange : relevé des corps déposés (voir `installUploadRecorder`).
    await installUploadRecorder(page);
    await page.reload();

    // Arrange : JPEG source avec un segment EXIF distinctif ; journal des requêtes.
    const source = await makeJpegWithExif(page, 20);
    const sourceFragment = source.subarray(
      Math.floor(source.length / 2),
      Math.floor(source.length / 2) + 24,
    );
    const observed = recordRequests(page);
    const putStatuses: number[] = [];
    page.on('response', (response) => {
      if (response.request().method() === 'PUT') {
        putStatuses.push(response.status());
      }
    });

    // Act (a) : ajout d'une photo.
    await submitPhoto(
      page,
      { name: 'vacances.jpg', mimeType: 'image/jpeg', buffer: source },
      '2099-12-24T08:00',
    );

    // Assert (a) : « photo envoyée » ; item prêt, accès du propriétaire et du destinataire.
    await expect(photoRow(page, '24 décembre 2099').locator('.contact-list__status')).toHaveText(
      READY,
      { timeout: 30_000 },
    );
    const [firstRow] = itemRows(calendarId);
    const itemId = sqlUuid(firstRow?.split('|')[0] ?? '');
    expect(itemRows(calendarId)).toEqual([`${itemId}|1|ready`]);
    expect(itemKeyRows(itemId)).toEqual([`${aliceId}|1`, `${beaId}|1`].sort());
    const prefix = `${calendarId}/${itemId}`;
    expect(await bucketNames(`${prefix}/1`)).toEqual(['photo', 'thumbnail']);

    // Assert (b) : exactement deux dépôts (photo puis miniature), réussis.
    expect(
      observed
        .filter((request) => request.method === 'PUT')
        .map((request) => new URL(request.url).pathname),
    ).toEqual([`/api/item-media/${itemId}/1/photo`, `/api/item-media/${itemId}/1/thumbnail`]);
    const puts = await recordedUploads(page);
    expect(puts.map((request) => new URL(request.url).pathname)).toEqual([
      `/api/item-media/${itemId}/1/photo`,
      `/api/item-media/${itemId}/1/thumbnail`,
    ]);
    expect(putStatuses).toEqual([204, 204]);
    const [photoPut, thumbnailPut] = puts;
    if (photoPut === undefined || thumbnailPut === undefined) {
      throw new Error('dépôts absents');
    }

    // Assert (b, règle 1) : aucun corps ne contient la photo source ; les
    // fichiers déposés ne sont pas des JPEG et sont stockés tels quels.
    expect(photoPut.body.length).toBeGreaterThan(41);
    for (const request of [...observed, ...puts]) {
      for (const body of [request.body.toString('latin1'), request.body.toString('utf8')]) {
        expect(body, `fuite vers ${request.url}`).not.toContain(EXIF_MARKER);
        expect(body).not.toContain(source.toString('base64').slice(0, 64));
      }
      expect(request.body.includes(sourceFragment), `fragment de l’image vers ${request.url}`).toBe(
        false,
      );
    }
    for (const put of puts) {
      expect([...put.body.subarray(0, 3)]).not.toEqual([0xff, 0xd8, 0xff]);
      expect(put.body.includes(Buffer.from('JFIF', 'latin1'))).toBe(false);
      expect(put.body.includes(Buffer.from('Exif', 'latin1'))).toBe(false);
    }
    expect(await downloadObject(`${prefix}/1/photo`)).toEqual(photoPut.body);
    expect(await downloadObject(`${prefix}/1/thumbnail`)).toEqual(thumbnailPut.body);

    // Act + Assert (c, N6) : le PUT rejoué par A (même URL, mêmes cookies),
    // avec le même corps ou un corps forgé de même taille → 400 (item prêt).
    expect(await putMedia(context.request, photoPut.url, photoPut.body)).toBe(400);
    expect(await putMedia(context.request, photoPut.url, forgedLike(photoPut.body))).toBe(400);
    // Un autre compte, même adresse → 400 (aucune distinction).
    expect(await putMedia(attacker.context.request, photoPut.url, forgedLike(photoPut.body))).toBe(
      400,
    );
    // Origin étranger → 403, avant toute autre vérification.
    expect(
      await putMedia(context.request, photoPut.url, photoPut.body, {
        origin: 'https://attaquant.example',
      }),
    ).toBe(403);
    // Sec-Fetch-Site cross-site → 403 même avec la bonne origine.
    expect(
      await putMedia(context.request, photoPut.url, photoPut.body, {
        'sec-fetch-site': 'cross-site',
      }),
    ).toBe(403);
    // Sans session → 401.
    const anonymous = await playwrightRequest.newContext({
      extraHTTPHeaders: { 'x-forwarded-for': nextTestIp() },
    });
    expect(await putMedia(anonymous, photoPut.url, photoPut.body)).toBe(401);
    await anonymous.dispose();
    // Content-Type différent → 400.
    expect(
      await putMedia(context.request, photoPut.url, photoPut.body, {
        'content-type': 'image/jpeg',
      }),
    ).toBe(400);
    // Le fichier n'a pas changé.
    expect(await downloadObject(`${prefix}/1/photo`)).toEqual(photoPut.body);

    // Arrange (c) : un deuxième item resté en attente — son dépôt est
    // intercepté et n'atteint jamais le serveur.
    const blocked: string[] = [];
    await page.route(UPLOAD_PATH, async (route) => {
      blocked.push(route.request().url());
      // Réponse d'échec, jamais transmise au serveur : l'item reste en attente.
      await route.fulfill({ status: 503, body: '' });
    });
    const pendingSource = await makeJpegWithExif(page, 200);
    await submitPhoto(
      page,
      { name: 'noel.jpg', mimeType: 'image/jpeg', buffer: pendingSource },
      '2099-12-25T09:30',
    );
    await expect(editorAlert(page)).toContainText(INCOMPLETE_MESSAGE, {
      timeout: 30_000,
    });
    // Bilan : rien n'est passé, la photo en échec est nommée.
    await expect(editorAlert(page)).toContainText('Aucune photo n’a été envoyée.');
    await expect(editorAlert(page)).toContainText('« noel.jpg »');
    await page.unrouteAll({ behavior: 'wait' });
    // Un seul dépôt tenté (la photo) : la miniature n'est jamais envoyée après l'échec.
    expect(blocked).toHaveLength(1);
    const pendingPut: RecordedUpload | undefined = (await recordedUploads(page)).at(-1);
    if (pendingPut === undefined) {
      throw new Error('dépôt intercepté absent');
    }
    expect(pendingPut.url).toBe(blocked[0]);
    for (const body of [pendingPut.body.toString('latin1')]) {
      expect(body).not.toContain(EXIF_MARKER);
    }
    const pendingMatch = UPLOAD_PATH.exec(new URL(pendingPut.url).pathname);
    const pendingId = sqlUuid(pendingMatch?.[1] ?? '');
    expect(pendingMatch?.[3]).toBe('photo');
    expect(itemRows(calendarId)).toContain(`${pendingId}|1|pending`);
    expect(pendingPut.body.length).toBeGreaterThan(41);

    // Act + Assert (c) : taille différente de celle annoncée → 400, rien déposé.
    expect(await putMedia(context.request, pendingPut.url, pendingPut.body.subarray(1))).toBe(400);
    expect(
      await putMedia(
        context.request,
        pendingPut.url,
        Buffer.concat([pendingPut.body, Buffer.from([0])]),
      ),
    ).toBe(400);
    expect(await putMedia(context.request, pendingPut.url, Buffer.alloc(0))).toBe(400);
    expect(await bucketNames(`${calendarId}/${pendingId}/1`)).toEqual([]);
    // Un autre compte, sur un item EN ATTENTE, avec la bonne taille → 400.
    expect(
      await putMedia(attacker.context.request, pendingPut.url, forgedLike(pendingPut.body)),
    ).toBe(400);
    expect(await bucketNames(`${calendarId}/${pendingId}/1`)).toEqual([]);

    // Témoin : le bon corps, par le propriétaire → 204.
    expect(await putMedia(context.request, pendingPut.url, pendingPut.body)).toBe(204);
    // N6 : le même PUT rejoué, puis un corps forgé de même taille → 409, jamais 204.
    expect(await putMedia(context.request, pendingPut.url, pendingPut.body)).toBe(409);
    expect(await putMedia(context.request, pendingPut.url, forgedLike(pendingPut.body))).toBe(409);
    expect(await downloadObject(`${calendarId}/${pendingId}/1/photo`)).toEqual(pendingPut.body);

    // Act (d) : remplacement de la photo prête.
    await page.reload();
    await openDay(page, '2099-12-25');
    await expect(photoRow(page, '25 décembre 2099').locator('.contact-list__status')).toHaveText(
      UNFINISHED,
    );
    // Un envoi inachevé ne se remplace pas : seul « Retirer » est proposé.
    await expect(photoRow(page, '25 décembre 2099').getByLabel(/^Remplacer la photo/)).toHaveCount(
      0,
    );
    const replacement = await makeJpegWithExif(page, 300);
    await openDay(page, '2099-12-24');
    await photoRow(page, '24 décembre 2099')
      .getByLabel(/^Remplacer la photo du/)
      .setInputFiles({ name: 'autre.jpg', mimeType: 'image/jpeg', buffer: replacement });
    await confirmPendingPhotos(page.getByRole('dialog'));

    // Assert (d) : révision 2 prête, accès renouvelés, révision 1 purgée.
    await expect
      .poll(() => itemRows(calendarId).find((row) => row.startsWith(itemId)), { timeout: 30_000 })
      .toBe(`${itemId}|2|ready`);
    await expect(photoRow(page, '24 décembre 2099').locator('.contact-list__status')).toHaveText(
      READY,
    );
    expect(itemKeyRows(itemId)).toEqual([`${aliceId}|2`, `${beaId}|2`].sort());
    await expect.poll(() => bucketNames(prefix), { timeout: 20_000 }).toEqual(['2']);
    expect(await bucketNames(`${prefix}/2`)).toEqual(['photo', 'thumbnail']);
    const replacementPuts = await recordedUploads(page);
    expect(replacementPuts.map((request) => new URL(request.url).pathname)).toEqual([
      `/api/item-media/${itemId}/2/photo`,
      `/api/item-media/${itemId}/2/thumbnail`,
    ]);
    for (const request of [...observed, ...replacementPuts]) {
      expect(request.body.toString('latin1')).not.toContain(EXIF_MARKER);
      expect(request.body.includes(replacement.subarray(-40, -10))).toBe(false);
    }
    expect(await downloadObject(`${prefix}/2/photo`)).toEqual(replacementPuts[0]?.body);

    // Act (e) : retrait de la photo prête, après confirmation.
    await photoRow(page, '24 décembre 2099')
      .getByRole('button', { name: /^Retirer la photo du/ })
      .click();
    await photoRow(page, '24 décembre 2099')
      .getByRole('button', { name: 'Retirer définitivement' })
      .click();

    // Assert (e) : plus de ligne, fichiers purgés.
    await expect(photoRow(page, '24 décembre 2099')).toHaveCount(0, { timeout: 20_000 });
    expect(itemRows(calendarId).some((row) => row.startsWith(itemId))).toBe(false);
    expect(itemKeyRows(itemId)).toEqual([]);
    await expect.poll(() => bucketNames(prefix), { timeout: 20_000 }).toEqual([]);

    // Act + Assert (e) : retrait de l'envoi inachevé, son fichier déposé purgé.
    await expect(dayEditor(page).getByText('Aucune photo ce jour-là.')).toBeVisible();
    await openDay(page, '2099-12-25');
    await photoRow(page, '25 décembre 2099')
      .getByRole('button', { name: /^Retirer la photo du/ })
      .click();
    await photoRow(page, '25 décembre 2099')
      .getByRole('button', { name: 'Retirer définitivement' })
      .click();
    await expect(dayEditor(page).getByText('Aucune photo ce jour-là.')).toBeVisible({
      timeout: 20_000,
    });
    expect(itemRows(calendarId)).toEqual([]);
    await expect
      .poll(() => bucketNames(`${calendarId}/${pendingId}`), { timeout: 20_000 })
      .toEqual([]);

    await second.context.close();
    await attacker.context.close();
  });
});

test.describe('gel, destinataire ajouté et clé changée', () => {
  test('case ouverte figée ; destinataire ajouté après l’envoi reçoit un accès ; clé substituée → envoi bloqué', async ({
    page,
    context,
    browser,
    baseURL,
  }) => {
    // Trois comptes (Argon2id) : délai élargi.
    test.setTimeout(300_000);

    // Arrange : A en contact avec B et D ; B destinataire.
    const alice = await createVerifiedAccount(page, 'pg-a');
    const second = await openOtherDevice(browser, baseURL);
    const bea = await createVerifiedAccount(second.page, 'pg-b');
    const third = await openOtherDevice(browser, baseURL);
    const dan = await createVerifiedAccount(third.page, 'pg-d');
    const aliceId = sessionIdentity(await readAccessToken(context)).userId;
    const beaId = sessionIdentity(await readAccessToken(second.context)).userId;
    const danId = sessionIdentity(await readAccessToken(third.context)).userId;
    await becomeContacts(second.page, page, alice, bea);
    await becomeContacts(third.page, page, alice, dan);
    const calendarId = await createCalendar(page, 'Calendrier figé');

    // Act (h) : photo dont la date est passée pour tout fuseau, envoyée
    // AVANT tout destinataire : la vue la montre « prête », non figée.
    const source = await makeJpegWithExif(page, 90);
    await submitPhoto(
      page,
      { name: 'passee.jpg', mimeType: 'image/jpeg', buffer: source },
      '2020-01-01T00:00',
    );
    await expect(photoRow(page, '1 janvier 2020').locator('.contact-list__status')).toHaveText(
      READY,
      {
        timeout: 30_000,
      },
    );
    const itemId = sqlUuid(itemRows(calendarId)[0]?.split('|')[0] ?? '');

    // Act (h) : B devient destinataire depuis un AUTRE onglet (accès aux
    // photos prêtes compris) : la case est désormais ouverte pour B, donc
    // figée en base ; ce premier onglet garde une vue périmée qui propose
    // encore « Remplacer » et « Retirer ».
    const otherTab = await context.newPage();
    await otherTab.goto(`/calendriers/${calendarId}`);
    await addRecipient(otherTab, bea);
    await expect
      .poll(() => itemKeyRows(itemId), { timeout: 20_000 })
      .toEqual([`${aliceId}|1`, `${beaId}|1`].sort());
    await otherTab.close();

    // Assert (h) : remplacement refusé par la base, « déjà ouverte », rien n'a changé.
    const replacement = await makeJpegWithExif(page, 180);
    await photoRow(page, '1 janvier 2020')
      .getByLabel(/^Remplacer la photo du/)
      .setInputFiles({ name: 'autre.jpg', mimeType: 'image/jpeg', buffer: replacement });
    await confirmPendingPhotos(page.getByRole('dialog'));
    await expect(editorAlert(page)).toContainText(FROZEN_MESSAGE, {
      timeout: 30_000,
    });
    expect(itemRows(calendarId)).toEqual([`${itemId}|1|ready`]);

    // Assert (h) : retrait refusé par la base, « déjà ouverte », fichiers en place.
    await photoRow(page, '1 janvier 2020')
      .getByRole('button', { name: /^Retirer la photo du/ })
      .click();
    await photoRow(page, '1 janvier 2020')
      .getByRole('button', { name: 'Retirer définitivement' })
      .click();
    await expect(editorAlert(page)).toContainText(FROZEN_MESSAGE);
    expect(itemRows(calendarId)).toEqual([`${itemId}|1|ready`]);
    expect(await bucketNames(`${calendarId}/${itemId}/1`)).toEqual(['photo', 'thumbnail']);

    // Assert (h) : la vue à jour montre la photo figée (œil dans la case,
    // ADR 0048), sans « Remplacer » ni « Retirer ».
    await page.reload();
    await goToMonth(page, '2020-01-01');
    await expect(dayCell(page, '2020-01-01')).toHaveAccessibleName(
      '1 janvier 2020 : 1 photo, dont 1 figée',
    );
    await expect(dayCell(page, '2020-01-01').locator('.owner-cell__seen')).toHaveCount(1);
    await openDay(page, '2020-01-01');
    await expect(photoRow(page, '1 janvier 2020').locator('.contact-list__status')).toHaveText(
      FROZEN,
    );
    await expect(photoRow(page, '1 janvier 2020').getByLabel(/^Remplacer la photo/)).toHaveCount(0);
    await expect(
      photoRow(page, '1 janvier 2020').getByRole('button', { name: /^Retirer la photo/ }),
    ).toHaveCount(0);
    await closeDay(page);

    // Act (f) : D ajouté APRÈS l'envoi.
    await addRecipient(page, dan);

    // Assert (f) : D a un accès à la révision courante, à côté de A et B.
    await expect
      .poll(() => itemKeyRows(itemId), { timeout: 20_000 })
      .toEqual([`${aliceId}|1`, `${beaId}|1`, `${danId}|1`].sort());

    // Act (g) : le serveur remplace en silence le jeu de clés actif de D.
    runSql(
      `begin;
       update public.user_keys set superseded_at = now()
         where user_id = '${sqlUuid(danId)}' and superseded_at is null;
       insert into public.user_keys (user_id, enc_public_key, sign_public_key) values (
         '${sqlUuid(danId)}',
         decode(md5(random()::text) || md5(random()::text), 'hex'),
         decode(md5(random()::text) || md5(random()::text), 'hex'));
       commit;`,
    );
    await page.reload();
    await expect(contactIn(page, 'Destinataires', dan).locator('.contact-list__status')).toHaveText(
      CHANGED_NOTE,
    );
    const observed = recordRequests(page);

    // Assert (g) : l'envoi d'une nouvelle photo est bloqué dans le navigateur.
    await submitPhoto(
      page,
      { name: 'bloquee.jpg', mimeType: 'image/jpeg', buffer: await makeJpegWithExif(page, 45) },
      '2099-06-01T10:00',
    );
    await expect(editorAlert(page)).toContainText(SEAL_BLOCKED);
    expect(
      observed.filter((request) => request.actionId !== undefined || request.method === 'PUT'),
    ).toEqual([]);
    expect(itemRows(calendarId)).toEqual([`${itemId}|1|ready`]);

    await second.context.close();
    await third.context.close();
  });
});

test.describe('saisies refusées dans le navigateur', () => {
  test('fichier non image renommé en .jpg et date invalide : message, aucune requête', async ({
    page,
  }) => {
    // Un compte (Argon2id) : délai triplé.
    test.slow();

    // Arrange
    await createVerifiedAccount(page, 'pi-a');
    const calendarId = await createCalendar(page, 'Calendrier des refus');
    const observed = recordRequests(page);

    // Act + Assert : texte renommé en .jpg, type annoncé image/jpeg.
    await submitPhoto(
      page,
      {
        name: 'photo.jpg',
        mimeType: 'image/jpeg',
        buffer: Buffer.from('Ceci n’est pas une image.', 'utf8'),
      },
      '2099-12-24T08:00',
    );
    await expect(editorAlert(page)).toContainText(UNSUPPORTED_MESSAGE);

    // Act + Assert : vraie image, date hors de la plage (2019).
    await submitPhoto(
      page,
      { name: 'vraie.jpg', mimeType: 'image/jpeg', buffer: await makeJpegWithExif(page, 10) },
      '2019-12-24T08:00',
    );
    await expect(editorAlert(page)).toHaveText(INVALID_DATE_MESSAGE);

    // Assert : aucune action serveur d'envoi, aucun dépôt, aucun item. La
    // lecture des réactions du calendrier (ADR 0036, `[calendarId]` pour seul
    // argument) part d'elle-même au chargement, une fois les clés des
    // destinataires vérifiées, parfois après le début du relevé : elle ne
    // touche aucune photo et n'est pas comptée.
    const reactionsRead = JSON.stringify([calendarId]);
    expect(
      observed.filter(
        (request) =>
          (request.actionId !== undefined || request.method === 'PUT') &&
          request.body.toString('utf8') !== reactionsRead,
      ),
    ).toEqual([]);
    expect(itemRows(calendarId)).toEqual([]);
  });
});
