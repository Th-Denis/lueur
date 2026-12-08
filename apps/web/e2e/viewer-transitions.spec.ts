/**
 * Tests end-to-end des transitions douces de la visionneuse d'un jour
 * (ADR 0042), en 375 × 812 (téléphone), contre la pile Supabase locale (Edge
 * Function `reveal-item` servie par `edge-runtime`) et le build de
 * production.
 *
 * Pourquoi ce fichier : les transitions s'accompagnent de deux changements de
 * comportement qui touchent la règle 3 (rien n'est livré avant la date, et
 * seulement par la route de révélation) :
 * - option A : une case DÉJÀ VUE s'ouvre seule à l'arrivée sur son étape ;
 * - option B : les photos déchiffrées pendant une ouverture restent en
 *   mémoire, et revenir sur l'une d'elles ne la retélécharge pas.
 * On vérifie que ni l'un ni l'autre n'élargit ce qui est téléchargé.
 *
 * Couvre :
 * - aucune requête `/api/item-reveal` à l'arrivée sur la grille ni à
 *   l'ouverture de la visionneuse ; une case jamais vue montre la porte
 *   « Ouvrir la case du … » et n'est téléchargée qu'au toucher ;
 * - la photo est décodée avant affichage : l'`<img>` du Polaroid porte
 *   `width` et `height` non nuls, égaux à ses dimensions naturelles ;
 * - option B : 1re photo ouverte, « Suivant » (porte de la 2e, jamais vue :
 *   aucune requête), « Précédent » : la 1re revient avec la MÊME URL `blob:`
 *   et sans nouvelle requête ;
 * - fermeture par la croix : fondu, dialog fermé, focus rendu à la case ;
 * - option A : à la réouverture du même jour, la photo déjà vue s'ouvre
 *   seule (Polaroid sans clic, une seule requête `photo`, pas de miniature) ;
 *   la suivante, jamais vue, attend toujours le toucher ;
 * - `prefers-reduced-motion: reduce` : ouverture, mémoire, navigation au
 *   bouton et au clavier, fermeture immédiate par la croix et focus rendu ;
 * - une case NON révélée (24 du mois suivant), même marquée « vue » en base
 *   (état incohérent forcé par le test, pire cas pour l'ouverture
 *   automatique), reste verrouillée et n'est jamais demandée.
 *
 * Dates : relatives au mois courant de la machine de test, comme dans
 * received.spec.ts : trois photos le 2 du mois PRÉCÉDENT (ouvertes pour tout
 * fuseau), à 09:00, 10:00 et 11:00 pour distinguer les étapes, et une le 24
 * du mois SUIVANT (fermée pour tout fuseau). L'horloge n'est jamais modifiée.
 *
 * Non couvert ici : l'aspect des animations elles-mêmes (View Transitions,
 * `@starting-style` : non observables de façon fiable sans capture), le
 * suivi du doigt pendant un balayage (logique pure : unitaire
 * `viewer-motion.test.ts`), le plafond et les révocations de la mémoire
 * (unitaire `media-cache.test.ts`), l'échec de décodage (unitaire
 * `media-decode.test.ts`).
 */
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
import { sendPhotoForDay } from './support/day-editor';

/** Titre du calendrier offert. */
const TITLE = 'Transitions de Béa';
/** Nom accessible de la grille du mois de la destinataire. */
const GRID = 'Calendrier des photos reçues';
/** Format d'un téléphone : celui des transitions à vérifier. */
const PHONE = { width: 375, height: 812 } as const;

test.use({ viewport: PHONE });

test.beforeEach(async ({ context }) => {
  await assignUniqueIp(context);
});

/** Date d'une photo : valeur du champ, et date affichée. */
interface PhotoDate {
  /** Valeur du champ (AAAA-MM-JJTHH:MM). */
  readonly input: string;
  /** Date affichée (« 2 novembre 2026 »). */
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
function relativeDate(monthOffset: number, day: number, time: string): PhotoDate {
  const now = new Date();
  const date = new Date(Date.UTC(now.getFullYear(), now.getMonth() + monthOffset, day));
  return { input: `${date.toISOString().slice(0, 10)}T${time}`, shown: SHOWN_FORMAT.format(date) };
}

/**
 * Items d'un calendrier, dans l'ordre de la visionneuse (date d'ouverture,
 * puis identifiant).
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
 * Relève les requêtes `/api/item-reveal` de la page (chemin seulement) : la
 * seule route par laquelle un fichier chiffré est livré (règle 3).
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
 * Bouton d'un jour de la grille de la destinataire, par sa date affichée.
 *
 * @param page - Page `/recus`.
 * @param when - Date de la photo.
 * @returns Le localisateur.
 */
function dayButton(page: Page, when: PhotoDate): Locator {
  return page
    .getByRole('region', { name: GRID })
    .getByRole('button', { name: new RegExp(`^${when.shown} : `) });
}

/**
 * Charge `/recus` et affiche le mois voulu.
 *
 * @param page - Page Playwright.
 * @param monthOffset - Décalage par rapport au mois courant.
 */
async function openMonth(page: Page, monthOffset: number): Promise<void> {
  await page.goto('/recus');
  const name = monthOffset < 0 ? 'Mois précédent' : 'Mois suivant';
  for (let step = 0; step < Math.abs(monthOffset); step += 1) {
    await page.getByRole('region', { name: GRID }).getByRole('button', { name }).click();
  }
}

/**
 * Image du Polaroid d'une photo de la visionneuse, par son heure.
 *
 * @param viewer - Visionneuse.
 * @param when - Date de la photo.
 * @returns Le localisateur.
 */
function polaroidPhoto(viewer: Locator, when: PhotoDate): Locator {
  return viewer
    .locator('figure.polaroid')
    .getByRole('img', { name: `Photo du ${when.shown} à ${when.input.slice(11, 16)}` });
}

/**
 * Porte d'une case jamais vue, par son heure.
 *
 * @param viewer - Visionneuse.
 * @param when - Date de la photo.
 * @returns Le localisateur du bouton « Ouvrir la case du … ».
 */
function doorToOpen(viewer: Locator, when: PhotoDate): Locator {
  return viewer.getByRole('button', {
    name: `Ouvrir la case du ${when.shown} à ${when.input.slice(11, 16)}`,
    exact: true,
  });
}

/**
 * Vérifie qu'une photo affichée a été décodée AVANT son affichage : ses
 * attributs `width` et `height` (posés d'après le décodage) sont non nuls et
 * égaux à ses dimensions naturelles, et son URL est locale (`blob:`).
 *
 * @param image - Image du Polaroid.
 * @returns L'URL `blob:` affichée.
 */
async function expectDecodedBeforeShown(image: Locator): Promise<string> {
  await expect(image).toBeVisible({ timeout: 30_000 });
  await expect(image).toHaveAttribute('width', /^[1-9]\d*$/);
  await expect(image).toHaveAttribute('height', /^[1-9]\d*$/);
  const observed = await image.evaluate((element: HTMLImageElement) => ({
    width: element.getAttribute('width'),
    height: element.getAttribute('height'),
    naturalWidth: element.naturalWidth,
    naturalHeight: element.naturalHeight,
    src: element.src,
  }));
  expect(Number(observed.width)).toBe(observed.naturalWidth);
  expect(Number(observed.height)).toBe(observed.naturalHeight);
  expect(observed.src.startsWith('blob:')).toBe(true);
  return observed.src;
}

test.describe('transitions de la visionneuse (ADR 0042)', () => {
  test('rien avant le toucher, photo décodée, mémoire au retour (B), ouverture seule d’une case vue (A), mouvement réduit, fermeture et focus, case future jamais demandée', async ({
    page,
    browser,
    baseURL,
  }) => {
    // Deux comptes (Argon2id) et quatre envois : délai élargi.
    test.setTimeout(300_000);

    // Arrange : A (expéditrice) offre un calendrier à B (destinataire).
    const alice = await createVerifiedAccount(page, 'vt-a');
    const second = await openOtherDevice(browser, baseURL);
    const beaPage = second.page;
    await beaPage.setViewportSize(PHONE);
    const bea = await createVerifiedAccount(beaPage, 'vt-b');
    const beaId = sessionIdentity(await readAccessToken(second.context)).userId;
    await becomeContacts(beaPage, page, alice, bea);
    const calendarId = await createCalendar(page, TITLE);
    await addRecipient(page, bea);

    // Arrange : trois photos un même jour déjà révélé (heures distinctes pour
    // nommer chaque étape), et une photo fermée pour tout fuseau.
    const first = relativeDate(-1, 2, '09:00');
    const middle = relativeDate(-1, 2, '10:00');
    const last = relativeDate(-1, 2, '11:00');
    const closed = relativeDate(1, 24, '08:00');
    await sendPhotoForDay(page, 30, first.input);
    await sendPhotoForDay(page, 110, middle.input);
    await sendPhotoForDay(page, 190, last.input);
    await sendPhotoForDay(page, 270, closed.input);
    const [firstId = '', middleId = '', lastId = '', closedId = ''] = itemIds(calendarId);
    expect([firstId, middleId, lastId, closedId].every((id) => id !== '')).toBe(true);
    const requested = recordRevealRequests(beaPage);

    // Act (a) : B arrive sur la grille et ouvre la visionneuse du jour.
    await openMonth(beaPage, -1);
    const button = dayButton(beaPage, first);
    await expect(button).toBeVisible({ timeout: 30_000 });
    await button.click();
    const viewer = beaPage.getByRole('dialog', { name: first.shown });

    // Assert (a) : visionneuse ouverte sur la porte de la 1re case, jamais
    // vue ; RIEN n'a été demandé à la route de révélation avant le toucher.
    await expect(viewer).toBeVisible();
    await expect(viewer).toContainText(`${TITLE} · ${alice} — photo 1 sur 3`);
    await expect(doorToOpen(viewer, first)).toBeEnabled({ timeout: 30_000 });
    await beaPage.waitForLoadState('networkidle');
    expect(requested).toEqual([]);

    // Act (b) : B touche la porte.
    await doorToOpen(viewer, first).click();

    // Assert (b) : Polaroid d'une image décodée avant affichage ; une seule
    // requête, celle de la photo de CETTE case (aucune miniature, aucun
    // préchargement des suivantes).
    const firstSrc = await expectDecodedBeforeShown(polaroidPhoto(viewer, first));
    await beaPage.waitForLoadState('networkidle');
    expect(requested).toEqual([`/api/item-reveal/${firstId}/photo`]);

    // Act + Assert (b) : « Suivant » : porte de la 2e case, jamais vue, qui
    // n'est PAS ouverte seule et n'est pas téléchargée.
    await viewer.getByRole('button', { name: 'Suivant', exact: true }).click();
    await expect(viewer).toContainText('photo 2 sur 3');
    await expect(doorToOpen(viewer, middle)).toBeEnabled({ timeout: 30_000 });
    await beaPage.waitForLoadState('networkidle');
    expect(requested).toEqual([`/api/item-reveal/${firstId}/photo`]);

    // Act (b, option B) : retour sur la 1re photo.
    await viewer.getByRole('button', { name: 'Précédent', exact: true }).click();

    // Assert (b, option B) : la 1re photo revient de la mémoire : même URL
    // blob:, toujours décodée, et AUCUNE nouvelle requête. Si la mémoire
    // disparaissait, la porte (case désormais vue) s'ouvrirait seule et
    // retéléchargerait : la liste des requêtes le montrerait.
    await expect(viewer).toContainText('photo 1 sur 3');
    expect(await expectDecodedBeforeShown(polaroidPhoto(viewer, first))).toBe(firstSrc);
    await beaPage.waitForLoadState('networkidle');
    expect(requested).toEqual([`/api/item-reveal/${firstId}/photo`]);

    // Act (c) : fermeture par la croix.
    await viewer.getByRole('button', { name: 'Fermer' }).click();

    // Assert (c) : après le bref fondu, le dialog est fermé et le focus est
    // rendu à la case de la grille.
    await expect(viewer).toHaveCount(0);
    await expect(button).toBeFocused();

    // Act (d, option A) : B rouvre la visionneuse du même jour.
    requested.length = 0;
    await button.click();

    // Assert (d, option A) : la photo déjà vue s'ouvre SEULE (Polaroid sans
    // aucun clic, après `AUTO_OPEN_DELAY_MS` de présence sur l'étape : couvert
    // par l'attente de visibilité, sans pause fixe), par la route de
    // révélation, une seule fois, sans miniature préalable ; la mémoire de
    // l'ouverture précédente a été vidée à la fermeture (nouvelle requête,
    // nouvelle URL).
    await expect(viewer).toBeVisible();
    const reopenedSrc = await expectDecodedBeforeShown(polaroidPhoto(viewer, first));
    expect(reopenedSrc).not.toBe(firstSrc);
    await beaPage.waitForLoadState('networkidle');
    expect(requested).toEqual([`/api/item-reveal/${firstId}/photo`]);

    // Act + Assert (d) : la 2e case, jamais vue, attend toujours le toucher
    // malgré l'ouverture automatique.
    await viewer.getByRole('button', { name: 'Suivant', exact: true }).click();
    await expect(doorToOpen(viewer, middle)).toBeEnabled({ timeout: 30_000 });
    await beaPage.waitForLoadState('networkidle');
    expect(requested).toEqual([`/api/item-reveal/${firstId}/photo`]);

    // Arrange (e) : l'utilisateur demande moins de mouvement.
    await beaPage.emulateMedia({ reducedMotion: 'reduce' });

    // Act + Assert (e) : ouverture de la 2e photo, toujours décodée.
    await doorToOpen(viewer, middle).click();
    const middleSrc = await expectDecodedBeforeShown(polaroidPhoto(viewer, middle));
    await beaPage.waitForLoadState('networkidle');
    expect(requested).toEqual([
      `/api/item-reveal/${firstId}/photo`,
      `/api/item-reveal/${middleId}/photo`,
    ]);

    // Act + Assert (e) : navigation au bouton puis au clavier ; la 3e porte
    // attend le toucher, la 2e revient de la mémoire (même URL, sans requête).
    await viewer.getByRole('button', { name: 'Suivant', exact: true }).click();
    await expect(viewer).toContainText('photo 3 sur 3');
    await expect(doorToOpen(viewer, last)).toBeEnabled({ timeout: 30_000 });
    // Dernière étape : « Suivant » est désactivé, et masqué (visibility:
    // hidden dans la visionneuse) ; d'où `includeHidden`.
    await expect(
      viewer.getByRole('button', { name: 'Suivant', exact: true, includeHidden: true }),
    ).toBeDisabled();
    // « Suivant » désactivé a perdu le focus : la visionneuse le rend à sa
    // scène, et les flèches du clavier marchent toujours (sans clic).
    await beaPage.keyboard.press('ArrowLeft');
    await expect(viewer).toContainText('photo 2 sur 3');
    expect(await expectDecodedBeforeShown(polaroidPhoto(viewer, middle))).toBe(middleSrc);
    await beaPage.keyboard.press('ArrowLeft');
    await expect(viewer).toContainText('photo 1 sur 3');
    await expect(polaroidPhoto(viewer, first)).toHaveAttribute('src', reopenedSrc);
    await beaPage.waitForLoadState('networkidle');
    expect(requested).toEqual([
      `/api/item-reveal/${firstId}/photo`,
      `/api/item-reveal/${middleId}/photo`,
    ]);
    expect(requested).not.toContain(`/api/item-reveal/${lastId}/photo`);

    // Act + Assert (e) : la croix ferme (aussitôt, sans fondu) et rend le
    // focus à la case.
    await viewer.getByRole('button', { name: 'Fermer' }).click();
    await expect(viewer).toHaveCount(0);
    await expect(button).toBeFocused();
    await beaPage.emulateMedia({ reducedMotion: 'no-preference' });

    // Arrange (f) : pire cas pour l'ouverture automatique : la case FUTURE est
    // marquée « vue » en base (état incohérent, que l'application n'écrit
    // jamais : `mark_items_seen` passe par `can_access_item`).
    runSql(
      `insert into public.item_views (item_id, viewer_id)
         values ('${sqlUuid(closedId)}', '${sqlUuid(beaId)}') on conflict do nothing;`,
    );
    requested.length = 0;

    // Act (f) : B affiche le mois suivant (rechargé : état lu en base) et
    // ouvre la visionneuse du jour de la case fermée.
    await openMonth(beaPage, 1);
    const closedButton = dayButton(beaPage, closed);
    await expect(closedButton).toBeVisible({ timeout: 30_000 });
    await closedButton.click();
    const closedViewer = beaPage.getByRole('dialog', { name: closed.shown });

    // Assert (f) : la case reste verrouillée, sans bouton ; elle n'est ni
    // ouverte seule ni demandée au serveur (règle 3).
    await expect(closedViewer).toBeVisible();
    const lockedCell = closedViewer.getByLabel(
      new RegExp(`^Case du ${closed.shown} à 08:00, fermée$`),
    );
    await expect(lockedCell).toBeVisible();
    await expect(lockedCell.getByRole('button')).toHaveCount(0);
    await expect(closedViewer).toContainText(`S’ouvre le ${closed.shown} à 08:00`);
    await expect(closedViewer.locator('figure.polaroid')).toHaveCount(0);
    await beaPage.waitForLoadState('networkidle');
    expect(requested).toEqual([]);

    // Act + Assert (f) : Échap ferme (fondu) et rend le focus à la case.
    await beaPage.keyboard.press('Escape');
    await expect(closedViewer).toHaveCount(0);
    await expect(closedButton).toBeFocused();
    await beaPage.waitForLoadState('networkidle');
    expect(requested).toEqual([]);

    await second.context.close();
  });
});
