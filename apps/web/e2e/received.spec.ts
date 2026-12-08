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
 *     (« … : 1 photo à voir de <pseudo> » tant qu'elle n'a pas été affichée,
 *     ADR 0038) ;
 *   - AUCUNE requête `/api/item-reveal` à l'arrivée ni en parcourant la
 *     grille (aucun préchargement) ; photo fermée dans la visionneuse :
 *     « S'ouvre le … », toujours aucune requête ;
 *   - visionneuse au clavier : intercalaire « Ouvrir », puis « Ouvrir la case
 *     du … » ; une seule requête (la photo de cette case), photo en Polaroid,
 *     image JPEG valide (`naturalWidth > 0`, URL `blob:`), gel posé en base
 *     pour cet item seulement ; plancher local `item-revision` posé, mais
 *     aucune trace `item-seen` (état « vu » en base, ADR 0038, N5) ;
 *     Échap ferme et rend le focus à la case ;
 *   - plein écran de la photo : même URL `blob:`, double-clic → `scale(2.5)`
 *     et « Réduire » actif, molette, « Quitter le plein écran » puis Échap ne
 *     quittent que le plein écran (visionneuse ouverte, focus sur la photo),
 *     second Échap ferme ; aucune requête réseau ni violation de CSP ;
 *   - après rechargement : la case découverte s'ouvre seule dans la
 *     visionneuse (ADR 0042, option A ; une seule requête `photo`, pas de
 *     miniature) ;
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
 *   inactif, aucune requête de photo (une case découverte ne s'ouvre pas
 *   seule sans clé crue), titre non affiché ;
 * - deux calendriers le même jour : intercalaires dans l'ordre des puces,
 *   « Passer », « Précédent », filtre par puce porté par l'adresse ; case
 *   déjà découverte ouverte seule (ADR 0042, option A) ;
 * - cases vues (ADR 0038) : une photo ouverte jamais affichée porte la
 *   pastille « à voir » sur sa case, sur la puce de son calendrier et dans
 *   « Mes calendriers » (nom accessible « … (photos à voir) ») ; l'afficher
 *   éteint les pastilles aussitôt et l'enregistre en base ; sur un SECOND
 *   appareil du même compte (vérifié par la phrase), la case est déjà vue ;
 *   la page de l'expéditrice reste identique (aucun accusé de lecture).
 * - pastille de l’onglet « Reçus » (ADR 0038, D3) : nom accessible « Reçus
 *   (photos à voir) » quand une case est à voir ; éteinte peu après
 *   l’affichage de la photo (événement « case vue ») ; rallumée SANS
 *   rechargement par la vérification régulière (horloge simulée du
 *   navigateur, minute sautée ; heure du serveur intacte) avec la grille
 *   actualisée ; aucune vérification app cachée, une au retour ; aucune
 *   pastille chez l’expéditrice. La vérification juste après la prochaine
 *   ouverture connue n’est pas couverte ici (elle exigerait d’attendre
 *   l’heure réelle du serveur) : délais testés en unitaire.
 *
 * Dates : relatives au mois courant de la machine de test (celle du
 * navigateur) : photos du mois PRÉCÉDENT (au moins 26 jours passés : ouvertes
 * pour tout fuseau) et du 24 du mois SUIVANT (au moins 23 jours à venir :
 * fermée pour tout fuseau) ; l'horloge de l'appareil n'est jamais modifiée,
 * sauf dans le test de la pastille d'onglet, qui saute des minutes dans le
 * navigateur pour déclencher la vérification régulière (sans effet sur les
 * dates : l'ouverture reste décidée à l'heure du serveur).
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
  attemptSignIn,
  newTestPseudo,
  openOtherDevice,
  readAccessToken,
  RESTORE_PHRASE_LABEL,
  sessionIdentity,
  setUpKeys,
  signUpAndConfirm,
  submitPseudo,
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
import { newTestEmail, TEST_PASSWORD } from './support/local-stack';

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
        `${when.shown} : 1 photo à voir de ${alice}`,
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
    // Traces locales : plancher de révision seulement ; l'état « vu » n'est
    // plus écrit sur l'appareil (ADR 0038, N5 : il est en base).
    const traces = await beaPage.evaluate(
      ({ account, item }) => ({
        seen: window.localStorage.getItem(`lueur:item-seen:v1:${account}:${item}`),
        revision: window.localStorage.getItem(`lueur:item-revision:v1:${account}:${item}`),
      }),
      { account: beaId, item: openedId },
    );
    expect(traces).toEqual({ seen: null, revision: '1' });
    await capture(beaPage, 'recus-polaroid');

    // Arrange (c bis) : plein écran. Toute requête (quelle qu'elle soit) et
    // toute violation de CSP sont relevées à partir d'ici : le plein écran
    // réutilise l'URL blob: déjà déchiffrée, rien n'est retéléchargé, et la
    // transformation est posée en CSSOM (pas de style en ligne interdit).
    const polaroidSrc = await photo.getAttribute('src');
    const extraRequests: string[] = [];
    const onRequest = (request: {
      url: () => string;
      headers: () => Record<string, string>;
    }): void => {
      // Une URL blob: est locale (aucun octet ne sort) : seules les autres comptent.
      // Les actions serveur (`next-action`) et rechargements de données (`rsc`)
      // de l'arrière-plan (case vue enregistrée, état de l'onglet « Reçus »,
      // ADR 0038) ne transportent aucun média : ils ne comptent pas non plus.
      const headers = request.headers();
      if (
        !request.url().startsWith('blob:') &&
        headers['next-action'] === undefined &&
        headers['rsc'] === undefined
      ) {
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

    // Assert (d) : déjà vue, elle s'ouvre seule (ADR 0042, option A) : la
    // photo, et elle seule (une requête ; pas de miniature en plus).
    const reopened = await decodedImage(dayViewer.locator('figure.polaroid img'));
    expect(reopened.width).toBeGreaterThan(0);
    expect(reopened.scheme).toBe('blob:');
    await beaPage.waitForLoadState('networkidle');
    expect(requested).toEqual([`/api/item-reveal/${openedId}/photo`]);
    await capture(beaPage, 'recus-visionneuse-deja-vue');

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
    // l'avertissement et un bouton inactif ; aucune requête (la case déjà
    // découverte ne s'ouvre pas seule sans clé crue, ADR 0042, option A) ;
    // titre jamais affiché.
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
  test('intercalaires dans l’ordre des puces, « Passer », « Précédent », filtre dans l’adresse, case découverte ouverte seule', async ({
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
    // Puces : le plus récemment reçu d'abord ; titres isolés dans des <bdi> ;
    // chaque calendrier a une photo à voir (ADR 0038, D2).
    await expect(filters.getByRole('button')).toHaveText(
      ['Tous', `${SECOND_TITLE} · ${alice} (photos à voir)`, `${TITLE} · ${alice} (photos à voir)`],
      { timeout: 30_000 },
    );
    await expect(filters.locator('bdi.calendar-title')).toHaveText([SECOND_TITLE, TITLE]);
    const button = dayButton(beaPage, day);
    // Deux calendriers du même expéditeur : le titre départage (isolé).
    await expect(button).toHaveAccessibleName(
      `${day.shown} : 1 photo à voir de ${alice} (\u2068${SECOND_TITLE}\u2069), 1 photo à voir de ${alice} (\u2068${TITLE}\u2069)`,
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
    // L'intercalaire « Ouvrir » n'affiche pas la photo : toujours à voir.
    await expect(button).toHaveAccessibleName(
      `${day.shown} : 1 photo à voir de ${alice} (\u2068${TITLE}\u2069)`,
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
    // « découverte » est lu après l'hydratation ; depuis l'ADR 0042 (option
    // A), une case découverte s'ouvre seule : la photo s'affiche sans toucher.
    await openMonth(beaPage, -1, `/recus?calendrier=${firstId}`);
    await dayButton(beaPage, day).click();
    await expect(viewer.locator('figure.polaroid img')).toBeVisible({ timeout: 30_000 });
    await expect(viewer.locator('.advent-door')).toHaveCount(0);

    await second.context.close();
  });
});

/**
 * Inscrit un compte vérifié en gardant de quoi le connecter ailleurs.
 *
 * @param page - Page Playwright.
 * @param label - Préfixe lisible.
 * @returns Pseudo, email et phrase de récupération.
 */
async function createRestorableAccount(
  page: Page,
  label: string,
): Promise<{ pseudo: string; email: string; phrase: string[] }> {
  const pseudo = newTestPseudo(label);
  const email = newTestEmail(label);
  await signUpAndConfirm(page, email);
  await submitPseudo(page, pseudo);
  const phrase = await setUpKeys(page);
  return { pseudo, email, phrase };
}

/**
 * Connecte un second navigateur (coffre vide) et le vérifie par la phrase.
 *
 * @param page - Page du second navigateur.
 * @param email - Adresse du compte.
 * @param phrase - Phrase de récupération.
 */
async function signInAndRestore(
  page: Page,
  email: string,
  phrase: readonly string[],
): Promise<void> {
  expect(await attemptSignIn(page, email, TEST_PASSWORD)).toBeNull();
  await page.getByLabel(RESTORE_PHRASE_LABEL, { exact: true }).fill(phrase.join(' '));
  await page.getByRole('button', { name: 'Retrouver mes clés avec ma phrase' }).click();
  await expect(page).toHaveURL(/\/espace$/, { timeout: 30_000 });
}

/**
 * Arbre accessible de la page d'un calendrier de l'expéditrice, une fois
 * stable (titres et miniatures déchiffrés dans le navigateur).
 *
 * @param page - Page de l'expéditrice.
 * @param calendarId - Calendrier.
 * @returns L'arbre accessible de la zone principale.
 */
async function ownerSnapshot(page: Page, calendarId: string): Promise<string> {
  await page.goto(`/calendriers/${calendarId}`);
  await page.waitForLoadState('networkidle');
  let previous = '';
  await expect
    .poll(
      async () => {
        const current = await page.locator('main').ariaSnapshot();
        const stable = current === previous;
        previous = current;
        return stable;
      },
      { intervals: [500], timeout: 30_000 },
    )
    .toBe(true);
  return previous;
}

/**
 * Nombre de lignes `item_views` d'un compte pour un item.
 *
 * @param viewerId - Compte.
 * @param itemId - Item.
 * @returns Le nombre de lignes.
 */
function viewCount(viewerId: string, itemId: string): number {
  return Number(
    runSql(
      `select count(*) from public.item_views
         where viewer_id = '${sqlUuid(viewerId)}' and item_id = '${sqlUuid(itemId)}';`,
    ),
  );
}

test.describe('cases vues (ADR 0038)', () => {
  test('pastilles « à voir » sur la case, la puce et la liste ; éteintes à l’affichage ; déjà vue sur un second appareil ; rien chez l’expéditrice', async ({
    page,
    context,
    browser,
    baseURL,
  }) => {
    // Deux comptes, une connexion avec restauration : délai élargi.
    test.setTimeout(300_000);

    // Arrange : A (expéditrice) offre à B une photo ouverte (mois précédent).
    const alice = await createVerifiedAccount(page, 'rv-a');
    const second = await openOtherDevice(browser, baseURL);
    const bea = await createRestorableAccount(second.page, 'rv-b');
    const aliceId = sessionIdentity(await readAccessToken(context)).userId;
    const beaId = sessionIdentity(await readAccessToken(second.context)).userId;
    await becomeContacts(second.page, page, alice, bea.pseudo);
    const calendarId = await createCalendar(page, TITLE);
    await addRecipient(page, bea.pseudo);
    const day = relativeDate(-1, 5);
    await sendPhoto(page, 45, day);
    const [itemId = ''] = itemIds(calendarId);
    const beaPage = second.page;
    // Témoin : ce que voit l'expéditrice avant toute vue de B.
    const ownerBefore = await ownerSnapshot(page, calendarId);
    expect(await page.locator('main .new-badge').count()).toBe(0);

    // Act + Assert (a) : « Mes calendriers » de B, pastille et texte lu.
    await beaPage.goto('/calendriers');
    const receivedItem = beaPage.locator('.calendar-list__item').filter({ hasText: `de ${alice}` });
    await expect(receivedItem.getByRole('link', { name: `${TITLE} (photos à voir)` })).toBeVisible({
      timeout: 30_000,
    });
    await expect(receivedItem.locator('.new-badge')).toHaveCount(1);

    // Act + Assert (b) : « Reçus », pastille sur la case et sur la puce.
    await openMonth(beaPage, -1);
    const filters = beaPage.getByRole('group', { name: 'Filtrer par calendrier' });
    const chip = filters.getByRole('button', { name: `${TITLE} · ${alice} (photos à voir)` });
    await expect(chip).toBeVisible({ timeout: 30_000 });
    await expect(chip.locator('.new-badge')).toHaveCount(1);
    const button = dayButton(beaPage, day);
    await expect(button).toHaveAccessibleName(`${day.shown} : 1 photo à voir de ${alice}`);
    await expect(button.locator('.day-badge')).toHaveCount(1);
    await expect(button.locator('.day-dot--unseen')).toHaveCount(1);
    expect(viewCount(beaId, itemId)).toBe(0);

    // Act (c) : B affiche la photo.
    await button.click();
    const viewer = beaPage.getByRole('dialog', { name: day.shown });
    const openButton = viewer.getByRole('button', {
      name: new RegExp(`^Ouvrir la case du ${day.shown}`),
    });
    await expect(openButton).toBeEnabled({ timeout: 30_000 });
    await openButton.click();
    await expect(viewer.locator('figure.polaroid img')).toBeVisible({ timeout: 30_000 });
    await beaPage.keyboard.press('Escape');
    await expect(viewer).toHaveCount(0);

    // Assert (c) : pastilles éteintes aussitôt, sans rechargement.
    await expect(button).toHaveAccessibleName(`${day.shown} : 1 photo ouverte de ${alice}`);
    await expect(button.locator('.day-badge')).toHaveCount(0);
    await expect(button.locator('.day-dot--unseen')).toHaveCount(0);
    await expect(
      filters.getByRole('button', { name: `${TITLE} · ${alice}`, exact: true }),
    ).toBeVisible();
    await expect(filters.locator('.new-badge')).toHaveCount(0);
    // Et la vue est enregistrée en base, une seule fois, pour B seulement.
    await expect.poll(() => viewCount(beaId, itemId), { timeout: 15_000 }).toBe(1);
    expect(viewCount(aliceId, itemId)).toBe(0);

    // Assert (d) : après rechargement, l'état vient de la base.
    await openMonth(beaPage, -1);
    await expect(dayButton(beaPage, day)).toHaveAccessibleName(
      `${day.shown} : 1 photo ouverte de ${alice}`,
      { timeout: 30_000 },
    );
    await expect(beaPage.locator('.new-badge')).toHaveCount(0);
    await beaPage.goto('/calendriers');
    await expect(receivedItem.getByRole('link', { name: TITLE, exact: true })).toBeVisible({
      timeout: 30_000,
    });
    await expect(receivedItem.locator('.new-badge')).toHaveCount(0);

    // Act (e) : second appareil du même compte (coffre vide, phrase).
    const third = await openOtherDevice(browser, baseURL);
    await signInAndRestore(third.page, bea.email, bea.phrase);
    const otherPage = third.page;

    // Assert (e) : la case y est déjà vue ; aucune pastille nulle part.
    await openMonth(otherPage, -1);
    await expect(dayButton(otherPage, day)).toHaveAccessibleName(
      `${day.shown} : 1 photo ouverte de ${alice}`,
      { timeout: 30_000 },
    );
    await expect(
      otherPage
        .getByRole('group', { name: 'Filtrer par calendrier' })
        .getByRole('button', { name: `${TITLE} · ${alice}`, exact: true }),
    ).toBeVisible({ timeout: 30_000 });
    await expect(otherPage.locator('.new-badge')).toHaveCount(0);
    await otherPage.goto('/calendriers');
    await expect(
      otherPage
        .locator('.calendar-list__item')
        .filter({ hasText: `de ${alice}` })
        .getByRole('link', { name: TITLE, exact: true }),
    ).toBeVisible({ timeout: 30_000 });
    await expect(otherPage.locator('.new-badge')).toHaveCount(0);
    // Aucune trace « vu » sur l'appareil (ADR 0038, N5).
    expect(
      await otherPage.evaluate(() =>
        Object.keys(window.localStorage).filter((key) => key.startsWith('lueur:item-seen')),
      ),
    ).toEqual([]);

    // Assert (f) : l'expéditrice ne voit rien de différent (aucun accusé de
    // lecture).
    expect(await ownerSnapshot(page, calendarId)).toBe(ownerBefore);
    expect(await page.locator('main .new-badge').count()).toBe(0);

    await second.context.close();
    await third.context.close();
  });
});

/**
 * Onglet « Reçus » de la navigation principale.
 *
 * @param page - Page Playwright.
 * @returns Le localisateur du lien de l'onglet.
 */
function receivedTab(page: Page): Locator {
  return page
    .getByRole('navigation', { name: 'Navigation principale' })
    .locator('a.app-nav__tab[href="/recus"]');
}

/** Nom accessible de l'onglet quand une case est à voir. */
const TAB_UNSEEN = 'Reçus (photos à voir)';

/**
 * Relève les appels d'actions serveur (POST portant l'en-tête `next-action`)
 * de la page.
 *
 * @param page - Page Playwright.
 * @returns Le tableau des instants (compteur), rempli au fil des requêtes.
 */
function recordServerActions(page: Page): string[] {
  const calls: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.headers()['next-action'] !== undefined) {
      calls.push(request.url());
    }
  });
  return calls;
}

/**
 * Simule l'app cachée ou visible (`document.visibilityState`) et émet
 * `visibilitychange`, comme un passage en arrière-plan puis un retour.
 *
 * @param page - Page Playwright.
 * @param state - État voulu.
 */
async function setVisibility(page: Page, state: 'hidden' | 'visible'): Promise<void> {
  await page.evaluate((value) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value });
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => value === 'hidden',
    });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
}

test.describe('pastille de l’onglet « Reçus » (ADR 0038, D3)', () => {
  test('pastille quand une case est à voir ; éteinte peu après l’affichage ; rallumée sans rechargement par la vérification régulière ; rien app cachée ; rien chez l’expéditrice', async ({
    page,
    browser,
    baseURL,
  }) => {
    // Deux comptes et plusieurs envois : délai élargi.
    test.setTimeout(300_000);

    // Arrange : A (expéditrice) offre à B une photo ouverte (mois précédent).
    const alice = await createVerifiedAccount(page, 'tb-a');
    const second = await openOtherDevice(browser, baseURL);
    const beaPage = second.page;
    const bea = await createVerifiedAccount(beaPage, 'tb-b');
    await becomeContacts(beaPage, page, alice, bea);
    const calendarId = await createCalendar(page, TITLE);
    await addRecipient(page, bea);
    const day = relativeDate(-1, 5);
    await sendPhoto(page, 45, day);
    // Horloge simulée sur la page de B (avant son chargement) : elle avance
    // normalement, mais permet de sauter la minute de la vérification
    // régulière sans l'attendre. L'heure du serveur, seule juge de
    // l'ouverture (règle 3), n'est pas touchée.
    await beaPage.clock.install();

    // Act + Assert (a) : B arrive sur « Reçus » : l'onglet porte la pastille.
    await openMonth(beaPage, -1);
    const tab = receivedTab(beaPage);
    await expect(tab).toHaveAccessibleName(TAB_UNSEEN, { timeout: 30_000 });
    await expect(tab.locator('.tab-badge')).toHaveCount(1);
    await expect(tab.locator('.tab-badge')).toHaveAttribute('aria-hidden', 'true');
    await expect(tab.locator('.tab-badge')).toHaveText('');
    // Témoin d'absence de rechargement : disparaît si la page est rechargée.
    await beaPage.evaluate(() => {
      (window as unknown as Record<string, unknown>)['__lueurNoReload'] = true;
    });
    const noReload = () =>
      beaPage.evaluate(
        () => (window as unknown as Record<string, unknown>)['__lueurNoReload'] === true,
      );

    // Act (b) : B affiche la photo puis ferme la visionneuse.
    const button = dayButton(beaPage, day);
    await button.click();
    const viewer = beaPage.getByRole('dialog', { name: day.shown });
    const openButton = viewer.getByRole('button', {
      name: new RegExp(`^Ouvrir la case du ${day.shown}`),
    });
    await expect(openButton).toBeEnabled({ timeout: 30_000 });
    await openButton.click();
    await expect(viewer.locator('figure.polaroid img')).toBeVisible({ timeout: 30_000 });
    await beaPage.keyboard.press('Escape');
    await expect(viewer).toHaveCount(0);

    // Assert (b) : pastille de l'onglet éteinte en quelques secondes (événement
    // « case vue », bien avant la vérification régulière), sans rechargement.
    await expect(tab).toHaveAccessibleName('Reçus', { timeout: 10_000 });
    await expect(tab.locator('.tab-badge')).toHaveCount(0);
    expect(await noReload()).toBe(true);

    // Arrange (c) : pendant que la page de B reste ouverte, A ajoute une photo
    // déjà ouverte (6 du mois précédent).
    const newDay = relativeDate(-1, 6);
    await sendPhoto(page, 200, newDay);
    // Rien n'a encore redemandé l'état : pas de pastille (aucune lecture
    // continue, aucune connexion permanente).
    await expect(tab.locator('.tab-badge')).toHaveCount(0);

    // Act (c) : la minute de la vérification régulière s'écoule.
    await beaPage.clock.fastForward(61_000);

    // Assert (c) : pastille rallumée et grille actualisée (router.refresh),
    // SANS rechargement de la page.
    await expect(tab).toHaveAccessibleName(TAB_UNSEEN, { timeout: 15_000 });
    await expect(dayButton(beaPage, newDay)).toHaveAccessibleName(
      `${newDay.shown} : 1 photo à voir de ${alice}`,
      { timeout: 15_000 },
    );
    expect(await noReload()).toBe(true);

    // Act (d) : app cachée ; plusieurs minutes passent.
    const actions = recordServerActions(beaPage);
    await setVisibility(beaPage, 'hidden');
    await beaPage.clock.fastForward(180_000);
    const whileHidden = actions.length;

    // Act (e) : retour dans l'app.
    const statusRequest = beaPage.waitForRequest(
      (request) => request.method() === 'POST' && request.headers()['next-action'] !== undefined,
      { timeout: 15_000 },
    );
    await setVisibility(beaPage, 'visible');

    // Assert (d, e) : aucune vérification app cachée ; une au retour.
    await statusRequest;
    expect(whileHidden).toBe(0);
    expect(await noReload()).toBe(true);

    // Assert (f) : l'expéditrice n'a rien reçu : aucune pastille d'onglet.
    await page.goto(`/calendriers/${calendarId}`);
    await page.waitForLoadState('networkidle');
    await expect(receivedTab(page)).toHaveAccessibleName('Reçus');
    await expect(receivedTab(page).locator('.tab-badge')).toHaveCount(0);

    await second.context.close();
  });
});
