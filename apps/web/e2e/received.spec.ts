/**
 * Tests end-to-end de la vue destinataire (étape 7a, ADR 0019), devenue la
 * vue unifiée « Reçus » (ADR 0026), contre la pile Supabase locale (Edge
 * Function `reveal-item` servie par `edge-runtime`) et le build de
 * production.
 *
 * Couvre :
 * - « Calendriers reçus » sur « Mes calendriers » : titre déchiffré dans le
 *   navigateur, « de <pseudo> », lien vers `/recus?calendrier={id}` ;
 * - page `/recus` (grille du mois, filtre, visionneuse) :
 *   - puce du calendrier filtré, titre déchiffré ;
 *   - navigation de mois en mois ; nom accessible de chaque jour
 *     (« … : 1 photo ouverte de <pseudo> ») ;
 *   - AUCUNE requête `/api/item-reveal` à l'arrivée ni en parcourant la
 *     grille (aucun préchargement) ; photo fermée dans la visionneuse :
 *     « S'ouvre le … », toujours aucune requête ;
 *   - visionneuse au clavier : intercalaire « Ouvrir », puis « Ouvrir la case
 *     du … » ; une seule requête (la photo de cette case), photo en Polaroid,
 *     image JPEG valide (`naturalWidth > 0`, URL `blob:`), gel posé en base
 *     pour cet item seulement ; traces locales `item-seen` et
 *     `item-revision` posées ; Échap ferme et rend le focus à la case ;
 *   - plein écran de la photo : même URL `blob:`, double-clic → `scale(2.5)`
 *     et « Réduire » actif, molette, « Quitter le plein écran » puis Échap ne
 *     quittent que le plein écran (visionneuse ouverte, focus sur la photo),
 *     second Échap ferme ; aucune requête réseau ni violation de CSP ;
 *   - après rechargement : miniature de la case découverte dans la
 *     visionneuse (une seule requête `thumbnail`) ;
 *   - la HTML (flux RSC compris) ne contient ni empreinte, ni clé enveloppée,
 *     ni signature d'une case fermée ; témoin : celles d'une case ouverte y
 *     sont ;
 *   - anti-rejeu : un plancher local `lueur:item-revision:v1` supérieur à la
 *     révision → « photo illisible » ;
 * - `/recus/{id}` : redirige le destinataire vers `/recus?calendrier={id}` ;
 * - IDOR : un autre compte, la propriétaire elle-même (pas destinataire), un
 *   identifiant inexistant ou mal formé → la MÊME page 404 sur `/recus/{id}` ;
 *   sur `/recus?calendrier={id}`, l'autre compte ne voit rien, exactement
 *   comme pour un identifiant inconnu ;
 * - aperçu de l'expéditrice (D5 de 0019) : image affichée, AUCUN gel posé ;
 * - clé changée : le serveur remplace en silence la clé de l'expéditrice →
 *   « La clé de … a changé », puce « clé à revérifier », bouton de la case
 *   inactif, aucune requête de photo (pas même la miniature d'une case
 *   découverte), titre non affiché ;
 * - deux calendriers le même jour : intercalaires dans l'ordre des puces,
 *   « Passer », « Précédent », filtre par puce porté par l'adresse ; nom
 *   accessible d'une case déjà découverte (« Voir la photo du … »).
 *
 * Dates : relatives au mois courant de la machine de test (celle du
 * navigateur) : photos du mois PRÉCÉDENT (au moins 26 jours passés : ouvertes
 * pour tout fuseau) et du 24 du mois SUIVANT (au moins 23 jours à venir :
 * fermée pour tout fuseau) ; l'horloge de l'appareil n'est jamais modifiée.
 * Les bornes exactes et les fuseaux sont couverts en base (pgTAP).
 *
 * Captures d'écran pour relecture visuelle : désactivées par défaut ;
 * `LUEUR_E2E_SCREENSHOTS_DIR=<dossier>` les enregistre (bureau et 375 px),
 * jamais dans le dépôt.
 *
 * Non couvert ici : l'animation elle-même, `prefers-reduced-motion` (CSS) et
 * le balayage au doigt (logique pure testée en unitaire), l'épuisement du
 * plafond de téléchargements (pgTAP 036 et unitaire), le refus de chaque
 * altération cryptographique (unitaire `media-opening.test.ts`).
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
  runSql,
  sqlRows,
  sqlUuid,
} from './support/photo-flows';
import { dayPhotoRow, openDay, sendPhotoForDay } from './support/day-editor';

/** Titre du calendrier (accents compris). */
const TITLE = 'Avent de Béa 2026';
/** Titre du second calendrier. */
const SECOND_TITLE = 'Vacances à Sète';
/** Message d'une photo refusée par les vérifications. */
const UNREADABLE = 'Cette photo est illisible';
/** Calendrier jamais créé (UUID v7 bien formé). */
const UNKNOWN_CALENDAR_ID = '0190f0f0-0000-7000-8000-00000000dead';
/** Dossier des captures (option désactivée par défaut). */
const SCREENSHOT_DIR = process.env['LUEUR_E2E_SCREENSHOTS_DIR'] ?? '';
/** Nom accessible de la grille du mois. */
const GRID = 'Calendrier des photos reçues';

test.beforeEach(async ({ context }) => {
  await assignUniqueIp(context);
});

/** Date d'une photo : valeur du champ, et date affichée. */
interface PhotoDate {
  /** Valeur du champ (AAAA-MM-JJTHH:MM). */
  readonly input: string;
  /** Date affichée (« 3 décembre 2026 »). */
  readonly shown: string;
}

/** Format des dates affichées par l'application (date flottante lue en UTC). */
const SHOWN_FORMAT = new Intl.DateTimeFormat('fr-FR', {
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  timeZone: 'UTC',
});

/**
 * Date relative au mois courant de la machine de test.
 *
 * @param monthOffset - Décalage en mois (-1 : mois précédent).
 * @param day - Jour du mois.
 * @param time - Heure (HH:MM).
 * @returns La date.
 */
function relativeDate(monthOffset: number, day: number, time = '00:00'): PhotoDate {
  const now = new Date();
  const date = new Date(Date.UTC(now.getFullYear(), now.getMonth() + monthOffset, day));
  const input = `${date.toISOString().slice(0, 10)}T${time}`;
  return { input, shown: SHOWN_FORMAT.format(date) };
}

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
 * Ligne d'une photo de l'édition du jour ouverte (page de l'expéditrice),
 * par sa date affichée.
 *
 * @param page - Page du calendrier.
 * @param when - Fragment de la date affichée.
 * @returns Le localisateur.
 */
function photoRow(page: Page, when: string): Locator {
  return dayPhotoRow(page, when);
}

/**
 * Envoie une photo par l'édition de son jour (grille de l'expéditrice,
 * ADR 0026) et attend « prête ».
 *
 * @param page - Page du calendrier.
 * @param hue - Teinte de l'image de test.
 * @param when - Date de la photo.
 */
async function sendPhoto(page: Page, hue: number, when: PhotoDate): Promise<void> {
  await sendPhotoForDay(page, hue, when.input);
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

/**
 * Grille du mois de la page `/recus`.
 *
 * @param page - Page Playwright.
 * @returns Le localisateur.
 */
function monthGrid(page: Page): Locator {
  return page.getByRole('region', { name: GRID });
}

/**
 * Bouton d'un jour de la grille, par sa date affichée.
 *
 * @param page - Page `/recus`.
 * @param when - Date de la photo.
 * @returns Le localisateur.
 */
function dayButton(page: Page, when: PhotoDate): Locator {
  return monthGrid(page).getByRole('button', { name: new RegExp(`^${when.shown} : `) });
}

/**
 * Charge `/recus` (avec un filtre éventuel) et affiche le mois voulu.
 *
 * @param page - Page Playwright.
 * @param monthOffset - Décalage par rapport au mois courant.
 * @param path - Adresse à charger.
 */
async function openMonth(page: Page, monthOffset: number, path = '/recus'): Promise<void> {
  await page.goto(path);
  const name = monthOffset < 0 ? 'Mois précédent' : 'Mois suivant';
  for (let step = 0; step < Math.abs(monthOffset); step += 1) {
    await monthGrid(page).getByRole('button', { name }).click();
  }
}

test.describe('vue destinataire', () => {
  test('liste reçue, grille sans préchargement, photo fermée, ouverture au clavier, miniature, HTML sans secret, anti-rejeu, redirection et 404, aperçu sans gel, clé changée', async ({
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

    // Arrange : mois précédent → ouvertes pour tout fuseau ; 24 du mois
    // suivant → fermée.
    const day1 = relativeDate(-1, 1);
    const day2 = relativeDate(-1, 2);
    const day3 = relativeDate(-1, 3);
    const closedDay = relativeDate(1, 24, '08:00');
    await sendPhoto(page, 30, day1);
    await sendPhoto(page, 90, day2);
    await sendPhoto(page, 150, day3);
    await sendPhoto(page, 210, closedDay);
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
      `/recus?calendrier=${calendarId}`,
    );
    await capture(beaPage, 'recus-liste');

    // Act (b) : la destinataire ouvre la vue unifiée filtrée sur ce calendrier.
    await receivedItem.getByRole('link', { name: TITLE }).click();
    await expect(beaPage).toHaveURL(new RegExp(`/recus\\?calendrier=${calendarId}$`));
    await expect(
      beaPage.getByRole('heading', { level: 1, name: 'Calendriers reçus' }),
    ).toBeVisible();
    const filters = beaPage.getByRole('group', { name: 'Filtrer par calendrier' });
    const chip = filters.getByRole('button', { name: `${TITLE} · ${alice}` });
    await expect(chip).toBeVisible({ timeout: 30_000 });
    await expect(chip).toHaveAttribute('aria-pressed', 'true');
    await expect(filters.getByRole('button', { name: 'Tous' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );

    // Assert (b) : la grille du mois passé nomme chaque jour et son contenu.
    await monthGrid(beaPage).getByRole('button', { name: 'Mois précédent' }).click();
    for (const when of [day1, day2, day3]) {
      await expect(dayButton(beaPage, when)).toHaveAccessibleName(
        `${when.shown} : 1 photo ouverte de ${alice}`,
      );
    }
    await capture(beaPage, 'recus-grille-mois-passe');

    // Act + Assert (b) : la photo fermée, dans la visionneuse : sa date, et
    // rien n'est demandé au serveur, ni pour elle ni pour les autres.
    await monthGrid(beaPage).getByRole('button', { name: 'Mois suivant' }).click();
    await monthGrid(beaPage).getByRole('button', { name: 'Mois suivant' }).click();
    const closedButton = dayButton(beaPage, closedDay);
    await expect(closedButton).toHaveAccessibleName(
      `${closedDay.shown} : 1 photo à venir de ${alice}`,
    );
    await closedButton.click();
    const viewer = beaPage.getByRole('dialog', { name: closedDay.shown });
    await expect(viewer).toBeVisible();
    // Un seul calendrier ce jour-là : pas d'intercalaire, la case directement
    // (ADR 0028, D5), avec le titre et le pseudo rappelés.
    await expect(viewer).toContainText(`${TITLE} · ${alice} — photo 1 sur 1`);
    await expect(viewer.getByRole('button', { name: 'Ouvrir', exact: true })).toHaveCount(0);
    const closedCell = viewer.getByLabel(
      new RegExp(`^Case du ${closedDay.shown} à 08:00, fermée$`),
    );
    await expect(closedCell).toBeVisible();
    await expect(viewer).toContainText(`S’ouvre le ${closedDay.shown} à 08:00`);
    await expect(closedCell.getByRole('button')).toHaveCount(0);
    await capture(beaPage, 'recus-visionneuse-fermee');
    // Échap ferme la visionneuse et rend le focus à la case.
    await beaPage.keyboard.press('Escape');
    await expect(viewer).toHaveCount(0);
    await expect(closedButton).toBeFocused();
    await beaPage.waitForLoadState('networkidle');
    expect(requested).toEqual([]);

    // Act (c) : « Aujourd'hui », mois précédent, puis tout au clavier.
    await monthGrid(beaPage).getByRole('button', { name: 'Aujourd’hui' }).click();
    await monthGrid(beaPage).getByRole('button', { name: 'Mois précédent' }).click();
    await dayButton(beaPage, day1).focus();
    await beaPage.keyboard.press('Enter');
    const dayViewer = beaPage.getByRole('dialog', { name: day1.shown });
    const openButton = dayViewer.getByRole('button', {
      name: new RegExp(`^Ouvrir la case du ${day1.shown} à 00:00$`),
    });
    await expect(openButton).toBeEnabled({ timeout: 30_000 });
    // Toujours rien de demandé avant l'action.
    expect(requested).toEqual([]);
    await openButton.focus();
    await beaPage.keyboard.press('Enter');

    // Assert (c) : photo en Polaroid, JPEG déchiffré valide en URL blob:.
    const polaroid = dayViewer.locator('figure.polaroid');
    const photo = polaroid.getByRole('img', { name: new RegExp(`^Photo du ${day1.shown}`) });
    const opened = await decodedImage(photo);
    expect(opened.width).toBeGreaterThan(0);
    expect(opened.scheme).toBe('blob:');
    await expect(polaroid).toContainText(day1.shown);
    // Requêtes : la photo de CETTE case seulement (un seul téléchargement).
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

    // Arrange (c bis) : plein écran. Toute requête (quelle qu'elle soit) et
    // toute violation de CSP sont relevées à partir d'ici : le plein écran
    // réutilise l'URL blob: déjà déchiffrée, rien n'est retéléchargé, et la
    // transformation est posée en CSSOM (pas de style en ligne interdit).
    const polaroidSrc = await photo.getAttribute('src');
    const extraRequests: string[] = [];
    const onRequest = (request: { url: () => string }): void => {
      // Une URL blob: est locale (aucun octet ne sort) : seules les autres comptent.
      if (!request.url().startsWith('blob:')) {
        extraRequests.push(new URL(request.url()).pathname);
      }
    };
    beaPage.on('request', onRequest);
    const cspErrors: string[] = [];
    beaPage.on('console', (message) => {
      if (message.type() === 'error' && /Content Security Policy/i.test(message.text())) {
        cspErrors.push(message.text());
      }
    });
    await beaPage.evaluate(() => {
      document.addEventListener('securitypolicyviolation', (event) => {
        (window as unknown as { cspViolations?: string[] }).cspViolations ??= [];
        (window as unknown as { cspViolations: string[] }).cspViolations.push(
          `${event.violatedDirective} ${event.blockedURI}`,
        );
      });
    });

    // Act (c bis) : la photo du Polaroid passe en plein écran.
    const expandButton = dayViewer.getByRole('button', { name: 'Voir la photo en plein écran' });
    await expandButton.click();

    // Assert (c bis) : couche plein écran, même URL blob:, focus sur « Quitter ».
    const fullscreen = dayViewer.getByRole('group', {
      name: new RegExp(`^Photo du ${day1.shown}`),
    });
    await expect(fullscreen).toBeVisible();
    const zoomImage = fullscreen.getByRole('img');
    expect(await zoomImage.getAttribute('src')).toBe(polaroidSrc);
    const zoomed = await decodedImage(zoomImage);
    expect(zoomed.width).toBeGreaterThan(0);
    expect(zoomed.scheme).toBe('blob:');
    const leaveButton = fullscreen.getByRole('button', { name: 'Quitter le plein écran' });
    // Inactif, « Réduire » est masqué (`visibility: hidden`, règle des boutons
    // de la visionneuse) : on le cherche aussi hors de l'arbre d'accessibilité.
    const zoomOut = fullscreen.getByRole('button', { name: 'Réduire' });
    await expect(leaveButton).toBeFocused();
    await expect(zoomOut).toBeDisabled();

    // Act + Assert (c bis) : double-clic au centre → échelle du double-toucher.
    const stage = fullscreen.locator('.photo-zoom__stage');
    await stage.dblclick();
    await expect(zoomOut).toBeEnabled();
    const transformOf = (): Promise<string> =>
      zoomImage.evaluate((element: HTMLImageElement) => element.style.transform);
    expect(await transformOf()).toContain('scale(2.5)');
    await capture(beaPage, 'recus-plein-ecran-zoom');

    // Act + Assert (c bis) : molette vers le bas → échelle réduite (< 2,5),
    // puis jusqu'à la photo entière (« Réduire » de nouveau inactif).
    const box = await stage.boundingBox();
    expect(box).not.toBeNull();
    await beaPage.mouse.move(
      (box?.x ?? 0) + (box?.width ?? 0) / 2,
      (box?.y ?? 0) + (box?.height ?? 0) / 2,
    );
    await beaPage.mouse.wheel(0, 200);
    await expect
      .poll(async () => Number(/scale\(([^)]+)\)/.exec(await transformOf())?.[1]))
      .toBeLessThan(2.5);
    await beaPage.mouse.wheel(0, 2000);
    await expect(zoomOut).toBeDisabled();
    await expect.poll(transformOf).toContain('scale(1)');
    // Molette vers le haut : agrandie de nouveau.
    await beaPage.mouse.wheel(0, -300);
    await expect(zoomOut).toBeEnabled();

    // Act + Assert (c bis) : « Quitter le plein écran » ne ferme que le plein
    // écran ; la visionneuse reste ouverte, le focus revient sur la photo.
    await leaveButton.click();
    await expect(fullscreen).toHaveCount(0);
    await expect(dayViewer).toBeVisible();
    await expect(expandButton).toBeFocused();

    // Act + Assert (c bis) : au clavier, retour en plein écran ; Échap ne quitte
    // que le plein écran, un second Échap ferme la visionneuse.
    await beaPage.keyboard.press('Enter');
    await expect(fullscreen).toBeVisible();
    await beaPage.keyboard.press('Escape');
    await expect(fullscreen).toHaveCount(0);
    await expect(dayViewer).toBeVisible();
    await expect(expandButton).toBeFocused();
    await beaPage.keyboard.press('Escape');
    await expect(dayViewer).toHaveCount(0);

    // Assert (c bis) : aucune requête, aucune violation de CSP.
    await beaPage.waitForLoadState('networkidle');
    beaPage.off('request', onRequest);
    expect(extraRequests).toEqual([]);
    expect(requested).toEqual([`/api/item-reveal/${openedId}/photo`]);
    cspErrors.push(
      ...(await beaPage.evaluate(
        () => (window as unknown as { cspViolations?: string[] }).cspViolations ?? [],
      )),
    );
    expect(cspErrors).toEqual([]);

    // Act (d) : rechargement, retour sur la photo découverte.
    requested.length = 0;
    await openMonth(beaPage, -1);
    await beaPage.waitForLoadState('networkidle');
    expect(requested).toEqual([]);
    await dayButton(beaPage, day1).click();

    // Assert (d) : sa miniature, et elle seule (une requête).
    const thumbnail = await decodedImage(dayViewer.locator('img.advent-door__thumbnail'));
    expect(thumbnail.width).toBeGreaterThan(0);
    expect(thumbnail.scheme).toBe('blob:');
    await beaPage.waitForLoadState('networkidle');
    expect(requested).toEqual([`/api/item-reveal/${openedId}/thumbnail`]);
    await capture(beaPage, 'recus-visionneuse-miniature');

    // Assert (e) : la HTML de la page (flux RSC compris) ne transmet rien de
    // la case fermée ; témoin : les valeurs de la case ouverte y sont.
    const html = await (await second.context.request.get('/recus')).text();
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
    await openMonth(beaPage, -1);
    await dayButton(beaPage, day2).click();
    const replayViewer = beaPage.getByRole('dialog', { name: day2.shown });
    await replayViewer
      .getByRole('button', { name: new RegExp(`^Ouvrir la case du ${day2.shown}`) })
      .click();

    // Assert (f) : « photo illisible », aucune image.
    await expect(replayViewer.getByRole('alert')).toContainText(UNREADABLE, { timeout: 30_000 });
    await expect(replayViewer.locator('figure.polaroid')).toHaveCount(0);

    // Act + Assert (g) : l'ancienne adresse redirige la destinataire.
    await beaPage.goto(`/recus/${calendarId}`);
    await expect(beaPage).toHaveURL(new RegExp(`/recus\\?calendrier=${calendarId}$`));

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

    // Act + Assert (g) : sur la vue unifiée, le filtre d'un calendrier d'un
    // autre ne révèle rien : même page que pour un identifiant inconnu.
    const filtered: { status: number | undefined; text: string }[] = [];
    for (const path of [
      `/recus?calendrier=${calendarId}`,
      `/recus?calendrier=${UNKNOWN_CALENDAR_ID}`,
      '/recus',
    ]) {
      const response = await third.page.goto(path);
      // Squelette de chargement (ADR 0034) : la page est lue une fois rendue,
      // jamais pendant que le squelette et la page coexistent.
      await expect(third.page.locator('main.page-skeleton')).toHaveCount(0);
      filtered.push({
        status: response?.status(),
        text: await third.page.locator('main').innerText(),
      });
    }
    expect(filtered[0]?.status).toBe(200);
    for (const seen of filtered) {
      expect(seen).toEqual(filtered[0]);
    }
    expect(filtered[0]?.text).toContain('Aucun calendrier ne vous a encore été offert.');
    expect(filtered[0]?.text).not.toContain(alice);

    // Act (h) : aperçu de l'expéditrice, sur une photo ouverte jamais livrée.
    await page.goto(`/calendriers/${calendarId}`);
    await openDay(page, day3.input.slice(0, 10));
    await photoRow(page, day3.shown)
      .getByRole('button', { name: new RegExp(`^Aperçu de la photo du ${day3.shown}`) })
      .click();

    // Assert (h) : image affichée, AUCUN gel posé.
    const preview = await decodedImage(
      photoRow(page, day3.shown).getByRole('img', {
        name: new RegExp(`^Aperçu de la photo du ${day3.shown}`),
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
    await openMonth(beaPage, -1);

    // Assert (i) : « clé changée », puce sans titre ; dans la visionneuse,
    // l'avertissement et un bouton inactif ; aucune requête (pas même la
    // miniature de la case déjà découverte) ; titre jamais affiché.
    await expect(
      beaPage.getByRole('alert').filter({ hasText: `La clé de ${alice} a changé` }),
    ).toBeVisible({
      timeout: 30_000,
    });
    await expect(
      filters.getByRole('button', { name: `Calendrier reçu (clé à revérifier) · ${alice}` }),
    ).toBeVisible();
    await dayButton(beaPage, day1).click();
    // Alerte portée par la photo elle-même (pas d'intercalaire ce jour-là).
    await expect(dayViewer).toContainText('La clé de l’expéditeur a changé');
    await expect(
      dayViewer.getByRole('button', {
        name: new RegExp(`^(Voir la photo|Ouvrir la case) du ${day1.shown}`),
      }),
    ).toBeDisabled();
    await beaPage.waitForLoadState('networkidle');
    expect(requested).toEqual([]);
    await expect(beaPage.getByText(TITLE)).toHaveCount(0);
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

test.describe('deux calendriers le même jour', () => {
  test('intercalaires dans l’ordre des puces, « Passer », « Précédent », filtre dans l’adresse, case découverte nommée « Voir la photo du … »', async ({
    page,
    browser,
    baseURL,
  }) => {
    test.slow();

    // Arrange : A offre deux calendriers à B, chacun avec une photo ouverte
    // le 1er du mois précédent.
    const alice = await createVerifiedAccount(page, 'rn-a');
    const second = await openOtherDevice(browser, baseURL);
    const bea = await createVerifiedAccount(second.page, 'rn-b');
    await becomeContacts(second.page, page, alice, bea);
    const day = relativeDate(-1, 1);
    const firstId = await createCalendar(page, TITLE);
    await addRecipient(page, bea);
    await sendPhoto(page, 60, day);
    const secondId = await createCalendar(page, SECOND_TITLE);
    await addRecipient(page, bea);
    await sendPhoto(page, 120, day);
    const beaPage = second.page;

    // Act : vue « Tous ».
    await openMonth(beaPage, -1);
    const filters = beaPage.getByRole('group', { name: 'Filtrer par calendrier' });
    // Puces : le plus récemment reçu d'abord ; titres isolés dans des <bdi>.
    await expect(filters.getByRole('button')).toHaveText(
      ['Tous', `${SECOND_TITLE} · ${alice}`, `${TITLE} · ${alice}`],
      { timeout: 30_000 },
    );
    await expect(filters.locator('bdi.calendar-title')).toHaveText([SECOND_TITLE, TITLE]);
    const button = dayButton(beaPage, day);
    // Deux calendriers du même expéditeur : le titre départage (isolé).
    await expect(button).toHaveAccessibleName(
      `${day.shown} : 1 photo ouverte de ${alice} (\u2068${SECOND_TITLE}\u2069), 1 photo ouverte de ${alice} (\u2068${TITLE}\u2069)`,
    );
    await expect(button.locator('.day-dot')).toHaveCount(2);
    await button.click();

    // Assert : intercalaire du premier calendrier (ordre des puces), « Passer »
    // mène au second, « Précédent » revient à la photo du premier.
    const viewer = beaPage.getByRole('dialog', { name: day.shown });
    const dividerTitle = viewer.locator('.viewer-divider__title');
    await expect(dividerTitle).toHaveText(`${SECOND_TITLE} · ${alice}`);
    await expect(viewer.getByText('Étape 1 sur 4')).toBeAttached();
    await viewer.getByRole('button', { name: 'Passer' }).click();
    await expect(dividerTitle).toHaveText(`${TITLE} · ${alice}`);
    await expect(viewer.getByText('Étape 3 sur 4')).toBeAttached();
    await viewer.getByRole('button', { name: 'Précédent' }).click();
    await expect(viewer.getByText(`${SECOND_TITLE} · ${alice} — photo 1 sur 1`)).toBeVisible();
    await viewer.getByRole('button', { name: 'Suivant' }).click();
    await viewer.getByRole('button', { name: 'Ouvrir', exact: true }).click();
    // « Passer » sur le dernier calendrier ferme la visionneuse.
    await viewer.getByRole('button', { name: 'Précédent' }).click();
    await viewer.getByRole('button', { name: 'Passer' }).click();
    await expect(viewer).toHaveCount(0);
    await capture(beaPage, 'recus-deux-calendriers');

    // Act : filtre sur le premier calendrier reçu ; l'adresse le porte.
    await filters.getByRole('button', { name: `${TITLE} · ${alice}` }).click();
    await expect(beaPage).toHaveURL(new RegExp(`/recus\\?calendrier=${firstId}$`));
    await expect(button).toHaveAccessibleName(
      `${day.shown} : 1 photo ouverte de ${alice} (\u2068${TITLE}\u2069)`,
    );
    await button.click();
    // Filtre sur un seul calendrier : pas d'intercalaire (ADR 0028, D5).
    await expect(viewer).toContainText(`${TITLE} · ${alice} — photo 1 sur 1`);
    await expect(dividerTitle).toHaveCount(0);
    const openButton = viewer.getByRole('button', {
      name: new RegExp(`^Ouvrir la case du ${day.shown}`),
    });
    await expect(openButton).toBeEnabled({ timeout: 30_000 });
    await openButton.click();
    await expect(viewer.locator('figure.polaroid img')).toBeVisible({ timeout: 30_000 });

    // Act : fermeture par le bouton, « Tous », puis rechargement de l'adresse
    // filtrée du second.
    await viewer.getByRole('button', { name: 'Fermer' }).click();
    await expect(viewer).toHaveCount(0);
    await filters.getByRole('button', { name: 'Tous' }).click();
    await expect(beaPage).toHaveURL(/\/recus$/);
    await openMonth(beaPage, -1, `/recus?calendrier=${secondId}`);
    await expect(
      filters.getByRole('button', { name: `${SECOND_TITLE} · ${alice}` }),
    ).toHaveAttribute('aria-pressed', 'true', { timeout: 30_000 });

    // Assert : régression (relecture test-writer 7a, bug 1) : l'état
    // « découverte » est lu après l'hydratation ; le nom accessible de la
    // porte suit la miniature.
    await openMonth(beaPage, -1, `/recus?calendrier=${firstId}`);
    await dayButton(beaPage, day).click();
    await expect(viewer.locator('img.advent-door__thumbnail')).toBeVisible({ timeout: 30_000 });
    await expect(viewer.locator('.advent-door').getByRole('button')).toHaveAccessibleName(
      new RegExp(`^Voir la photo du ${day.shown}`),
      { timeout: 5_000 },
    );

    await second.context.close();
  });
});
