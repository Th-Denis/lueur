/**
 * Tests end-to-end de la grille du propriétaire et de l'édition d'un jour
 * (ADR 0026, Conséquences et D4), contre la pile Supabase locale et le build
 * de production.
 *
 * Couvre :
 * - 5 photos sélectionnées d'un coup pour un même jour : préparées,
 *   scellées et envoyées l'une après l'autre (dépôts strictement en série :
 *   photo puis miniature de chaque item, sans entrelacement), 5 items
 *   `ready` ce jour-là en base ;
 * - la case montre une pile de cartes avec le badge « ×5 » et un nom
 *   accessible « … : 5 photos » ; une case d'une seule photo montre sa
 *   miniature déchiffrée (« 1 photo ») ;
 * - jour plein : bouton « Ajouter des photos » désactivé, « 5 photos au plus
 *   par jour » ;
 * - la base reste juge : depuis un onglet à la vue périmée (jour vide à
 *   l'affichage), une 6e photo est refusée (23514 traduit en `day_full`),
 *   avec un message clair et sans le texte brut de la base ; rien n'est
 *   déposé ;
 * - sélection trop grande pour la place restante : refus de toute la
 *   sélection dans le navigateur, aucune requête ;
 * - retrait d'une photo : l'ajout redevient possible (« 1 photo de plus ») ;
 * - Échap ferme l'édition et rend le focus à la case.
 *
 * Captures d'écran pour relecture visuelle : désactivées par défaut ;
 * `LUEUR_E2E_SCREENSHOTS_DIR=<dossier>` enregistre, en 375 px, la grille
 * (case simple et case empilée) et l'édition du jour, jamais dans le dépôt.
 *
 * Non couvert ici : le plafond en base sous concurrence et le comptage des
 * envois en attente (pgTAP 042), la logique pure (unitaire `owner-days.test.ts`),
 * `prefers-reduced-motion` (CSS).
 */
import { join } from 'node:path';

import { expect, test, type Page } from '@playwright/test';

import { assignUniqueIp } from './support/auth-flows';
import {
  addPhotosToDay,
  closeDay,
  confirmPendingPhotos,
  dayCell,
  dayEditor,
  openDay,
  READY,
  sendPhotoForDay,
  type PickedFile,
} from './support/day-editor';
import {
  createCalendar,
  createVerifiedAccount,
  makeJpegWithExif,
  sqlRows,
  sqlUuid,
} from './support/photo-flows';

/** Dossier des captures (option désactivée par défaut). */
const SCREENSHOT_DIR = process.env['LUEUR_E2E_SCREENSHOTS_DIR'] ?? '';
/** Jour rempli d'un coup, et jour d'une seule photo. */
const FULL_DAY = '2099-11-15';
const SINGLE_DAY = '2099-11-16';
/** Message d'un jour plein refusé par la base (`day_full`). */
const DAY_FULL_MESSAGE = 'Ce jour a déjà 5 photos, le maximum';
/** Chemin de la route d'envoi. */
const UPLOAD_PATH = /\/api\/item-media\/([0-9a-f-]{36})\/(\d+)\/(photo|thumbnail)$/;

test.beforeEach(async ({ context }) => {
  await assignUniqueIp(context);
});

/**
 * Enregistre une capture en 375 px de large, si l'option est active.
 *
 * @param page - Page Playwright.
 * @param name - Nom du fichier, sans extension.
 */
async function capture(page: Page, name: string): Promise<void> {
  if (SCREENSHOT_DIR === '') {
    return;
  }
  const size = page.viewportSize();
  await page.setViewportSize({ width: 375, height: 812 });
  await page.screenshot({ path: join(SCREENSHOT_DIR, `${name}-mobile.png`) });
  if (size !== null) {
    await page.setViewportSize(size);
  }
}

/**
 * Photos de test distinctes.
 *
 * @param page - Page de notre origine (canevas).
 * @param count - Nombre de photos.
 * @param firstHue - Teinte de la première.
 * @returns Les fichiers.
 */
async function testPhotos(page: Page, count: number, firstHue: number): Promise<PickedFile[]> {
  const files: PickedFile[] = [];
  for (let index = 0; index < count; index += 1) {
    const hue = firstHue + index * 40;
    // Une image à la fois : le canevas de la page est partagé.
    files.push({
      name: `jour-${String(index + 1)}.jpg`,
      mimeType: 'image/jpeg',
      buffer: await makeJpegWithExif(page, hue),
    });
  }
  return files;
}

/**
 * Items d'un jour en base : état, par date d'ouverture.
 *
 * @param calendarId - Calendrier.
 * @param day - Jour `AAAA-MM-JJ`.
 * @returns Les états.
 */
function dayStatuses(calendarId: string, day: string): string[] {
  return sqlRows(
    `select status from public.items
       where calendar_id = '${sqlUuid(calendarId)}'
         and reveal_local >= '${day}'::timestamp
         and reveal_local < '${day}'::timestamp + interval '1 day'
       order by reveal_local, id;`,
  );
}

test.describe('édition d’un jour : jusqu’à 5 photos', () => {
  test('5 photos d’un coup → pile « ×5 », ajout désactivé ; la base refuse une 6e ; un retrait rouvre l’ajout', async ({
    page,
    context,
  }) => {
    // Un compte (Argon2id) et six envois : délai élargi.
    test.setTimeout(300_000);

    // Arrange : un calendrier sans destinataire ; un second onglet ouvert
    // AVANT les envois, dont la vue restera périmée (jour vide).
    await createVerifiedAccount(page, 'dp-a');
    const calendarId = await createCalendar(page, 'Calendrier des journées');
    const staleTab = await context.newPage();
    await staleTab.goto(`/calendriers/${calendarId}`);
    await openDay(staleTab, FULL_DAY);
    await expect(dayEditor(staleTab).getByText('Aucune photo ce jour-là.')).toBeVisible();

    // Arrange : une case d'une seule photo, pour la comparaison visuelle.
    await sendPhotoForDay(page, 10, `${SINGLE_DAY}T18:00`);
    await closeDay(page);

    // Act : 5 photos sélectionnées d'un coup pour le même jour.
    const puts: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'PUT') {
        puts.push(new URL(request.url()).pathname);
      }
    });
    const files = await testPhotos(page, 5, 60);
    const dialog = await addPhotosToDay(page, `${FULL_DAY}T09:00`, files);

    // Assert : progression affichée, puis 5 photos prêtes dans l'édition.
    await expect(dialog.getByRole('status')).toContainText(/sur 5/);
    await expect(dialog.locator('.item-list__item .contact-list__status')).toHaveText(
      [READY, READY, READY, READY, READY],
      { timeout: 120_000 },
    );
    await expect(dialog.getByRole('status')).toHaveCount(0, { timeout: 30_000 });
    await expect(dialog.getByRole('alert')).toHaveCount(0);
    expect(dayStatuses(calendarId, FULL_DAY)).toEqual([
      'ready',
      'ready',
      'ready',
      'ready',
      'ready',
    ]);

    // Assert : dépôts en série, item par item (photo puis miniature), jamais entrelacés.
    const items: string[] = [];
    for (const [index, path] of puts.entries()) {
      const match = UPLOAD_PATH.exec(path);
      expect(match, path).not.toBeNull();
      const [, itemId = '', revision, part] = match ?? [];
      expect(revision).toBe('1');
      expect(part).toBe(index % 2 === 0 ? 'photo' : 'thumbnail');
      if (index % 2 === 0) {
        items.push(itemId);
      } else {
        expect(itemId).toBe(items.at(-1));
      }
    }
    expect(puts).toHaveLength(10);
    expect(new Set(items).size).toBe(5);

    // Assert : jour plein, bouton d'ajout désactivé avec son explication.
    await expect(dialog.getByLabel('Ajouter des photos')).toBeDisabled();
    await expect(dialog.getByText('5 photos au plus par jour', { exact: true })).toBeVisible();
    await capture(page, 'proprietaire-edition-jour-plein');

    // Assert : Échap ferme et rend le focus à la case, qui montre la pile « ×5 ».
    await page.keyboard.press('Escape');
    await expect(dayEditor(page)).toHaveCount(0);
    const fullCell = dayCell(page, FULL_DAY);
    await expect(fullCell).toBeFocused();
    await expect(fullCell).toHaveAccessibleName('15 novembre 2099 : 5 photos');
    await expect(fullCell.locator('.photo-stack__badge')).toHaveText('×5');
    await expect(fullCell.locator('.photo-card')).toHaveCount(3);
    const singleCell = dayCell(page, SINGLE_DAY);
    await expect(singleCell).toHaveAccessibleName('16 novembre 2099 : 1 photo');
    await expect(singleCell.locator('.photo-stack__badge')).toHaveCount(0);
    // Miniature déchiffrée dans le navigateur : une URL blob:, jamais une adresse du serveur.
    await expect(singleCell.locator('img')).toHaveAttribute('src', /^blob:/, { timeout: 30_000 });
    await expect(fullCell.locator('img')).toHaveAttribute('src', /^blob:/, { timeout: 30_000 });
    await capture(page, 'proprietaire-grille');

    // Act : la vue périmée (jour vide à l'affichage) tente une 6e photo.
    const stalePuts: string[] = [];
    staleTab.on('request', (request) => {
      if (request.method() === 'PUT') {
        stalePuts.push(request.url());
      }
    });
    const [sixth] = await testPhotos(staleTab, 1, 300);
    if (sixth === undefined) {
      throw new Error('photo de test absente');
    }
    await dayEditor(staleTab).getByLabel('Ajouter des photos').setInputFiles(sixth);
    await confirmPendingPhotos(dayEditor(staleTab));

    // Assert : refus de la base (day_full), message clair, rien de brut, rien déposé.
    const staleAlert = dayEditor(staleTab).getByRole('alert');
    await expect(staleAlert).toContainText(DAY_FULL_MESSAGE, { timeout: 30_000 });
    await expect(staleAlert).not.toContainText('trop de photos ce jour-là');
    await expect(staleAlert).toContainText('« jour-1.jpg »');
    expect(stalePuts).toEqual([]);
    expect(dayStatuses(calendarId, FULL_DAY)).toHaveLength(5);
    await staleTab.close();

    // Act + Assert : une sélection trop grande pour la place restante est
    // refusée en entier dans le navigateur (4 photos, 1 seule place après un
    // retrait) ; aucune action serveur.
    const editor = await openDay(page, FULL_DAY);
    await editor.getByRole('button', { name: /^Retirer la photo 1 sur 5 du/ }).click();
    await editor.getByRole('button', { name: 'Retirer définitivement' }).click();
    await expect(editor.locator('.item-list__item')).toHaveCount(4, { timeout: 20_000 });
    expect(dayStatuses(calendarId, FULL_DAY)).toHaveLength(4);

    // Assert : l'ajout redevient possible, pour une photo.
    await expect(editor.getByLabel('Ajouter des photos')).toBeEnabled();
    await expect(
      editor.getByText('Jusqu’à 1 photo de plus ce jour-là', { exact: false }),
    ).toBeVisible();
    const actions: string[] = [];
    page.on('request', (request) => {
      if (request.headers()['next-action'] !== undefined || request.method() === 'PUT') {
        actions.push(request.url());
      }
    });
    await editor.getByLabel('Ajouter des photos').setInputFiles(await testPhotos(page, 2, 200));
    await expect(editor.getByRole('alert')).toContainText('ce jour ne peut plus en recevoir que 1');
    expect(actions).toEqual([]);
    await closeDay(page);
    await expect(dayCell(page, FULL_DAY)).toHaveAccessibleName('15 novembre 2099 : 4 photos');
    await expect(dayCell(page, FULL_DAY).locator('.photo-stack__badge')).toHaveText('×4');
  });
});
