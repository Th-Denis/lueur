/**
 * Tests end-to-end de la vue destinataire (étape 7a, ADR 0019), contre la
 * pile Supabase locale (Edge Function `reveal-item` servie par
 * `edge-runtime`) et le build de production.
 *
 * Couvre :
 * - « Calendriers reçus » sur « Mes calendriers » : titre déchiffré dans le
 *   navigateur et « de <pseudo> » ;
 * - page `/recus/{id}` :
 *   - case fermée : « S'ouvre le … », et AUCUNE requête `/api/item-reveal`
 *     à l'arrivée (aucun préchargement, ni pour une case fermée ni pour une
 *     case ouverte pas encore découverte) ;
 *   - « Ouvrir » au clavier sur une case ouverte : une seule requête (la
 *     photo de cette case), photo en Polaroid, image JPEG valide
 *     (`naturalWidth > 0`, URL `blob:`), gel posé en base pour cet item
 *     seulement ; traces locales `item-seen` et `item-revision` posées ;
 *   - après rechargement : miniature de la case découverte (une seule
 *     requête `thumbnail`) ;
 *   - la HTML (flux RSC compris) ne contient ni empreinte, ni clé enveloppée,
 *     ni signature d'une case fermée ; témoin : celles d'une case ouverte y
 *     sont ;
 *   - anti-rejeu : un plancher local `lueur:item-revision:v1` supérieur à la
 *     révision → « photo illisible » ;
 *   - accessibilité de base : chaque case a un nom accessible, le bouton
 *     « Ouvrir » est atteignable et actionnable au clavier ;
 * - IDOR : un autre compte, la propriétaire elle-même (pas destinataire), un
 *   identifiant inexistant ou mal formé → la MÊME page 404 ;
 * - aperçu de l'expéditrice (D5) : bouton « Aperçu de la photo du … » →
 *   image affichée, AUCUN gel posé ;
 * - clé changée : le serveur remplace en silence la clé de l'expéditrice →
 *   « La clé de … a changé », aucun bouton actif, aucune requête de photo
 *   (pas même la miniature d'une case découverte), titre non affiché.
 *
 * Dates : photos datées de 2020 (ouvertes pour tout fuseau) ou de 2099
 * (fermées pour tout fuseau), comme dans reveal.spec.ts ; l'horloge de
 * l'appareil n'est jamais modifiée. Les bornes exactes et les fuseaux sont
 * couverts en base (pgTAP).
 *
 * Captures d'écran pour relecture visuelle : désactivées par défaut ;
 * `LUEUR_E2E_SCREENSHOTS_DIR=<dossier>` les enregistre (bureau et 375 px),
 * jamais dans le dépôt.
 *
 * Non couvert ici : l'animation elle-même et `prefers-reduced-motion`
 * (purement CSS), l'épuisement du plafond de téléchargements (pgTAP 036 et
 * unitaire), le refus de chaque altération cryptographique (unitaire
 * `media-opening.test.ts`, vraie libsodium).
 */
import { join } from 'node:path';

import { expect, test, type Locator, type Page } from '@playwright/test';

import {
  assignUniqueIp,
  openOtherDevice,
  readAccessToken,
  sessionIdentity,
} from './support/auth-flows';
import {
  addRecipient,
  becomeContacts,
  createCalendar,
  createVerifiedAccount,
  makeJpegWithExif,
  runSql,
  sqlRows,
  sqlUuid,
} from './support/photo-flows';

/** Titre du calendrier (accents compris). */
const TITLE = 'Avent de Béa 2026';
/** Message affiché après l'envoi. */
const PHOTO_SENT = '(photo envoyée)';
/** Message d'une photo refusée par les vérifications. */
const UNREADABLE = 'Cette photo est illisible';
/** Calendrier jamais créé (UUID v7 bien formé). */
const UNKNOWN_CALENDAR_ID = '0190f0f0-0000-7000-8000-00000000dead';
/** Dossier des captures (option désactivée par défaut). */
const SCREENSHOT_DIR = process.env['LUEUR_E2E_SCREENSHOTS_DIR'] ?? '';

test.beforeEach(async ({ context }) => {
  await assignUniqueIp(context);
});

/**
 * Enregistre une capture en bureau puis en 375 px, si l'option est active.
 *
 * @param page - Page Playwright.
 * @param name - Nom du fichier, sans extension.
 */
async function capture(page: Page, name: string): Promise<void> {
  if (SCREENSHOT_DIR === '') {
    return;
  }
  const size = page.viewportSize();
  await page.screenshot({ path: join(SCREENSHOT_DIR, `${name}-desktop.png`), fullPage: true });
  await page.setViewportSize({ width: 375, height: 812 });
  await page.screenshot({ path: join(SCREENSHOT_DIR, `${name}-mobile.png`), fullPage: true });
  if (size !== null) {
    await page.setViewportSize(size);
  }
}

/**
 * Ligne d'une photo de la page de l'expéditrice, par sa date affichée.
 *
 * @param page - Page du calendrier.
 * @param when - Fragment de la date affichée.
 * @returns Le localisateur.
 */
function photoRow(page: Page, when: string): Locator {
  return page
    .getByRole('list', { name: 'Photos du calendrier' })
    .locator('.item-list__item')
    .filter({ hasText: when });
}

/**
 * Envoie une photo et attend « photo envoyée ».
 *
 * @param page - Page du calendrier.
 * @param hue - Teinte de l'image de test.
 * @param when - Valeur du champ (AAAA-MM-JJTHH:MM).
 * @param shown - Fragment de la date affichée.
 */
async function sendPhoto(page: Page, hue: number, when: string, shown: string): Promise<void> {
  const form = page.getByRole('form', { name: 'Ajouter une photo' });
  await form.getByLabel('Photo', { exact: true }).setInputFiles({
    name: `photo-${String(hue)}.jpg`,
    mimeType: 'image/jpeg',
    buffer: await makeJpegWithExif(page, hue),
  });
  await form.getByLabel('Date et heure d’ouverture').fill(when);
  await form.getByRole('button', { name: 'Ajouter la photo' }).click();
  await expect(photoRow(page, shown).locator('.contact-list__status')).toHaveText(PHOTO_SENT, {
    timeout: 30_000,
  });
}

/**
 * Items d'un calendrier par date d'ouverture.
 *
 * @param calendarId - Calendrier.
 * @returns Les identifiants.
 */
function itemIds(calendarId: string): string[] {
  return sqlRows(
    `select id from public.items where calendar_id = '${sqlUuid(calendarId)}'
       order by reveal_local, id;`,
  ).map(sqlUuid);
}

/**
 * Dit si le gel (première livraison à un destinataire) est posé.
 *
 * @param itemId - Item.
 * @returns `true` si posé.
 */
function isFrozen(itemId: string): boolean {
  return (
    runSql(
      `select (first_delivered_at is not null)::text from public.items where id = '${sqlUuid(itemId)}';`,
    ) === 'true'
  );
}

/**
 * Valeurs transmises au destinataire pour un item (empreintes, sa clé
 * enveloppée et sa signature), lues en superutilisateur, en hexadécimal.
 *
 * @param itemId - Item.
 * @param recipientId - Destinataire.
 * @returns Les quatre valeurs.
 */
function recipientSecrets(itemId: string, recipientId: string): Buffer[] {
  const [row = ''] = sqlRows(
    `select encode(i.photo_hash, 'hex') || '|' || encode(i.thumbnail_hash, 'hex') || '|' ||
            encode(k.wrapped_key, 'hex') || '|' || encode(k.signature, 'hex')
       from public.items as i
       join public.item_keys as k on k.item_id = i.id
      where i.id = '${sqlUuid(itemId)}' and k.recipient_id = '${sqlUuid(recipientId)}';`,
  );
  const values = row.split('|').map((hex) => Buffer.from(hex, 'hex'));
  expect(values).toHaveLength(4);
  for (const value of values) {
    expect(value.length).toBeGreaterThanOrEqual(32);
  }
  return values;
}

/**
 * Encodages sous lesquels une valeur binaire pourrait apparaître dans la page.
 *
 * @param value - Octets.
 * @returns base64url, base64 et hexadécimal.
 */
function encodings(value: Buffer): string[] {
  return [value.toString('base64url'), value.toString('base64'), value.toString('hex')];
}

/**
 * Relève les requêtes `/api/item-reveal` de la page (chemin seulement).
 *
 * @param page - Page Playwright.
 * @returns Le tableau des chemins, rempli au fil des requêtes.
 */
function recordRevealRequests(page: Page): string[] {
  const requested: string[] = [];
  page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith('/api/item-reveal/')) {
      requested.push(pathname);
    }
  });
  return requested;
}

/**
 * Largeur intrinsèque d'une image (0 si elle n'a pas pu être décodée).
 *
 * @param image - Localisateur de l'image.
 * @returns La largeur, et le schéma de son URL.
 */
async function decodedImage(image: Locator): Promise<{ width: number; scheme: string }> {
  await expect(image).toBeVisible({ timeout: 30_000 });
  return image.evaluate(async (element: HTMLImageElement) => {
    await element.decode().catch(() => undefined);
    return { width: element.naturalWidth, scheme: new URL(element.src).protocol };
  });
}

test.describe('vue destinataire', () => {
  test('liste reçue, cases fermée et ouverte sans préchargement, ouverture au clavier, miniature, HTML sans secret, anti-rejeu, 404, aperçu sans gel, clé changée', async ({
    page,
    context,
    browser,
    baseURL,
  }) => {
    // Trois comptes (Argon2id) et quatre envois : délai élargi.
    test.setTimeout(420_000);

    // Arrange : A (expéditrice), B (destinataire) en contact ; E sans lien.
    const alice = await createVerifiedAccount(page, 'rc-a');
    const second = await openOtherDevice(browser, baseURL);
    const bea = await createVerifiedAccount(second.page, 'rc-b');
    const third = await openOtherDevice(browser, baseURL);
    const eve = await createVerifiedAccount(third.page, 'rc-e');
    const aliceId = sessionIdentity(await readAccessToken(context)).userId;
    const beaId = sessionIdentity(await readAccessToken(second.context)).userId;
    await becomeContacts(second.page, page, alice, bea);
    const calendarId = await createCalendar(page, TITLE);
    await addRecipient(page, bea);

    // Arrange : 2020 → ouvertes pour tout fuseau ; 2099 → fermée.
    await sendPhoto(page, 30, '2020-01-01T00:00', '1 janvier 2020');
    await sendPhoto(page, 90, '2020-01-02T00:00', '2 janvier 2020');
    await sendPhoto(page, 150, '2020-01-03T00:00', '3 janvier 2020');
    await sendPhoto(page, 210, '2099-12-24T08:00', '24 décembre 2099');
    const [openedId = '', replayId = '', previewId = '', closedId = ''] = itemIds(calendarId);
    const beaPage = second.page;
    const requested = recordRevealRequests(beaPage);

    // Act + Assert (a) : « Calendriers reçus », titre déchiffré, « de <pseudo> ».
    await beaPage.goto('/calendriers');
    await expect(beaPage.getByRole('heading', { name: 'Calendriers reçus' })).toBeVisible();
    const receivedItem = beaPage.locator('.calendar-list__item').filter({ hasText: `de ${alice}` });
    await expect(receivedItem.getByRole('link', { name: TITLE })).toBeVisible({
      timeout: 30_000,
    });
    await expect(receivedItem.getByRole('link', { name: TITLE })).toHaveAttribute(
      'href',
      `/recus/${calendarId}`,
    );
    await capture(beaPage, 'recus-liste');

    // Act (b) : la destinataire ouvre la page du calendrier reçu.
    await receivedItem.getByRole('link', { name: TITLE }).click();
    await expect(beaPage).toHaveURL(new RegExp(`/recus/${calendarId}$`));
    await expect(beaPage.getByRole('heading', { level: 1, name: TITLE })).toBeVisible({
      timeout: 30_000,
    });
    await expect(beaPage.getByText(`Offert par ${alice}.`)).toBeVisible();
    const grid = beaPage.getByRole('list', { name: 'Cases du calendrier' });
    await expect(grid.getByRole('listitem')).toHaveCount(4);
    const openButton = grid.getByRole('button', { name: /^Ouvrir la case du 1 janvier 2020/ });
    await expect(openButton).toBeEnabled({ timeout: 30_000 });
    await beaPage.waitForLoadState('networkidle');

    // Assert (b) : case fermée avec sa date ; rien n'est demandé au serveur,
    // ni pour elle, ni pour les cases ouvertes pas encore découvertes.
    const closedCell = grid.getByLabel(/^Case du 24 décembre 2099 à 08:00, fermée$/);
    // Date complète dans le nom accessible, forme courte visible (case étroite).
    await expect(closedCell).toContainText('dès le 24 déc. 2099');
    await expect(closedCell.getByRole('button')).toHaveCount(0);
    expect(requested).toEqual([]);

    // Assert (b, accessibilité) : chaque case a un nom accessible.
    for (const day of ['1 janvier 2020', '2 janvier 2020', '3 janvier 2020']) {
      await expect(
        grid.getByRole('button', { name: new RegExp(`^Ouvrir la case du ${day} à 00:00$`) }),
      ).toBeVisible();
    }
    await expect(closedCell).toHaveAccessibleName('Case du 24 décembre 2099 à 08:00, fermée');
    await capture(beaPage, 'recus-grille-fermee-et-ouverte');

    // Act (c) : « Ouvrir » atteint et actionné au clavier seulement.
    let focused = '';
    for (let step = 0; step < 40 && !focused.startsWith('Ouvrir la case du 1 janvier'); step += 1) {
      await beaPage.keyboard.press('Tab');
      focused = await beaPage.evaluate(
        () => document.activeElement?.getAttribute('aria-label') ?? '',
      );
    }
    expect(focused).toMatch(/^Ouvrir la case du 1 janvier 2020/);
    await beaPage.keyboard.press('Enter');

    // Assert (c) : photo en Polaroid, JPEG déchiffré valide en URL blob:.
    const polaroid = beaPage.locator('figure.polaroid');
    const photo = polaroid.getByRole('img', { name: /^Photo du 1 janvier 2020/ });
    const opened = await decodedImage(photo);
    expect(opened.width).toBeGreaterThan(0);
    expect(opened.scheme).toBe('blob:');
    await expect(polaroid).toContainText('1 janvier 2020');
    // Requêtes : la photo de CETTE case seulement ; la miniature n'est pas
    // redemandée juste après l'ouverture (un seul téléchargement). Aucune
    // requête pour une autre case.
    await beaPage.waitForLoadState('networkidle');
    expect(requested).toEqual([`/api/item-reveal/${openedId}/photo`]);
    // Gel posé pour cet item seulement.
    expect(isFrozen(openedId)).toBe(true);
    expect([replayId, previewId, closedId].map(isFrozen)).toEqual([false, false, false]);
    // Traces locales : case découverte et plancher de révision.
    const traces = await beaPage.evaluate(
      ({ account, item }) => ({
        seen: window.localStorage.getItem(`lueur:item-seen:v1:${account}:${item}`),
        revision: window.localStorage.getItem(`lueur:item-revision:v1:${account}:${item}`),
      }),
      { account: beaId, item: openedId },
    );
    expect(traces).toEqual({ seen: '1', revision: '1' });
    await capture(beaPage, 'recus-polaroid');

    // Act (d) : rechargement.
    requested.length = 0;
    await beaPage.reload();

    // Assert (d) : la case découverte (la première, cases triées par date)
    // montre sa miniature, et elle seule (une requête). Le nom accessible de
    // son bouton est vérifié à part (test « nom accessible d'une case déjà
    // découverte »).
    const seenCell = grid.getByRole('listitem').first();
    const thumbnail = await decodedImage(seenCell.locator('img.advent-door__thumbnail'));
    expect(thumbnail.width).toBeGreaterThan(0);
    expect(thumbnail.scheme).toBe('blob:');
    await expect(grid.locator('img.advent-door__thumbnail')).toHaveCount(1);
    await beaPage.waitForLoadState('networkidle');
    expect(requested).toEqual([`/api/item-reveal/${openedId}/thumbnail`]);
    await capture(beaPage, 'recus-grille-miniature');

    // Assert (e) : la HTML de la page (flux RSC compris) ne transmet rien de
    // la case fermée ; témoin : les valeurs de la case ouverte y sont.
    const html = await (await second.context.request.get(`/recus/${calendarId}`)).text();
    for (const value of recipientSecrets(closedId, beaId)) {
      for (const encoded of encodings(value)) {
        expect(html).not.toContain(encoded);
      }
    }
    for (const value of recipientSecrets(openedId, beaId)) {
      expect(html).toContain(value.toString('base64url'));
    }

    // Act (f) : anti-rejeu, plancher local supérieur à la révision signée.
    await beaPage.evaluate(
      ({ account, item }) => {
        window.localStorage.setItem(`lueur:item-revision:v1:${account}:${item}`, '5');
      },
      { account: beaId, item: replayId },
    );
    await beaPage.reload();
    await grid.getByRole('button', { name: /^Ouvrir la case du 2 janvier 2020/ }).click();

    // Assert (f) : « photo illisible », aucune image.
    await expect(grid.getByRole('alert')).toContainText(UNREADABLE, { timeout: 30_000 });
    await expect(beaPage.locator('figure.polaroid')).toHaveCount(0);

    // Act + Assert (g) : la MÊME 404 pour un autre compte, la propriétaire
    // (pas destinataire), un identifiant inexistant ou mal formé.
    const notFound: { status: number | undefined; text: string }[] = [];
    for (const [visitor, pseudo, path] of [
      [third.page, eve, `/recus/${calendarId}`],
      [third.page, eve, `/recus/${UNKNOWN_CALENDAR_ID}`],
      [third.page, eve, '/recus/pas-un-identifiant'],
      [third.page, eve, `/recus/${calendarId.toUpperCase()}`],
      [page, alice, `/recus/${calendarId}`],
    ] as const) {
      const response = await visitor.goto(path);
      notFound.push({
        status: response?.status(),
        // Seul le pseudo du visiteur, s'il est affiché, peut différer.
        text: (await visitor.locator('body').innerText()).replaceAll(pseudo, '<pseudo>'),
      });
    }
    expect(notFound[0]?.status).toBe(404);
    for (const seen of notFound) {
      expect(seen).toEqual(notFound[0]);
    }
    expect(notFound[0]?.text).not.toContain(TITLE);

    // Act (h) : aperçu de l'expéditrice, sur une photo ouverte jamais livrée.
    await page.goto(`/calendriers/${calendarId}`);
    await photoRow(page, '3 janvier 2020')
      .getByRole('button', { name: /^Aperçu de la photo du 3 janvier 2020/ })
      .click();

    // Assert (h) : image affichée, AUCUN gel posé.
    const preview = await decodedImage(
      photoRow(page, '3 janvier 2020').getByRole('img', {
        name: /^Aperçu de la photo du 3 janvier/,
      }),
    );
    expect(preview.width).toBeGreaterThan(0);
    expect(preview.scheme).toBe('blob:');
    expect(isFrozen(previewId)).toBe(false);
    await capture(page, 'apercu-expeditrice');

    // Act (i) : le serveur remplace en silence le jeu de clés actif de A.
    runSql(
      `begin;
       update public.user_keys set superseded_at = now()
         where user_id = '${sqlUuid(aliceId)}' and superseded_at is null;
       insert into public.user_keys (user_id, enc_public_key, sign_public_key) values (
         '${sqlUuid(aliceId)}',
         decode(md5(random()::text) || md5(random()::text), 'hex'),
         decode(md5(random()::text) || md5(random()::text), 'hex'));
       commit;`,
    );
    requested.length = 0;
    await beaPage.goto(`/recus/${calendarId}`);

    // Assert (i) : « clé changée », rien d'actif, aucune requête (pas même la
    // miniature de la case déjà découverte), titre non affiché.
    await expect(
      beaPage.getByRole('alert').filter({ hasText: `La clé de ${alice} a changé` }),
    ).toBeVisible({
      timeout: 30_000,
    });
    await beaPage.waitForLoadState('networkidle');
    const buttons = grid.getByRole('button');
    await expect(buttons).toHaveCount(3);
    for (const button of await buttons.all()) {
      await expect(button).toBeDisabled();
    }
    expect(requested).toEqual([]);
    await expect(beaPage.getByRole('heading', { level: 1 })).toHaveText('Calendrier reçu');
    await capture(beaPage, 'recus-cle-changee');

    // Assert (i) : la liste n'affiche plus le titre non plus.
    await beaPage.goto('/calendriers');
    await expect(
      beaPage
        .locator('.calendar-list__item')
        .filter({ hasText: `de ${alice}` })
        .getByRole('link', { name: 'Calendrier reçu (clé à revérifier)' }),
    ).toBeVisible({ timeout: 30_000 });
    await expect(beaPage.getByText(TITLE)).toHaveCount(0);

    await second.context.close();
    await third.context.close();
  });
});

test.describe('nom accessible d’une case déjà découverte', () => {
  test('après rechargement, le bouton d’une case découverte s’appelle « Voir la photo du … »', async ({
    page,
    browser,
    baseURL,
  }) => {
    // Régression (relecture test-writer 7a, bug 1) : l'état « découverte »
    // est lu après l'hydratation ; le nom accessible doit suivre la miniature.
    test.slow();

    // Arrange : A envoie une photo ouverte à B ; B l'ouvre une première fois.
    const alice = await createVerifiedAccount(page, 'rn-a');
    const second = await openOtherDevice(browser, baseURL);
    const bea = await createVerifiedAccount(second.page, 'rn-b');
    await becomeContacts(second.page, page, alice, bea);
    const calendarId = await createCalendar(page, TITLE);
    await addRecipient(page, bea);
    await sendPhoto(page, 60, '2020-01-01T00:00', '1 janvier 2020');
    const beaPage = second.page;
    await beaPage.goto(`/recus/${calendarId}`);
    const grid = beaPage.getByRole('list', { name: 'Cases du calendrier' });
    const openButton = grid.getByRole('button', { name: /^Ouvrir la case du 1 janvier 2020/ });
    await expect(openButton).toBeEnabled({ timeout: 30_000 });
    await openButton.click();
    await expect(beaPage.locator('figure.polaroid img')).toBeVisible({ timeout: 30_000 });

    // Act
    await beaPage.reload();
    await expect(grid.locator('img.advent-door__thumbnail')).toBeVisible({ timeout: 30_000 });

    // Assert : le nom accessible suit l'état réel de la case.
    await expect(grid.getByRole('button')).toHaveAccessibleName(
      /^Voir la photo du 1 janvier 2020/,
      { timeout: 5_000 },
    );

    await second.context.close();
  });
});
