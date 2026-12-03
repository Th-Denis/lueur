/**
 * Vidéos courtes de bout en bout (ADR 0037).
 *
 * Couvre :
 * - choix d'une vidéo dans l'édition du jour : liste « Avant l'envoi » sans
 *   « Retoucher », envoi, ligne « (vidéo, prête) » ;
 * - stockage : un seul fichier principal chiffré, de la taille EXACTE de la
 *   vidéo d'origine + 41 octets (aucun réencodage : métadonnées neutralisées
 *   à taille égale), et une miniature ;
 * - propriétaire : pictogramme « vidéo » sur la miniature de la grille,
 *   aperçu lu par un lecteur `<video>` (URL `blob:`) ;
 * - destinataire : la case ouverte montre un lecteur `<video>` sans son au
 *   départ, `playsinline`, URL `blob:`, de la durée d'origine ; aucune
 *   violation de CSP (la page ne peut pas relire l'URL `blob:` par `fetch` :
 *   `connect-src 'self'`) ;
 * - refus avant tout envoi d'une vidéo de plus de 30 s (message clair, aucun
 *   dépôt).
 *
 * Vidéos de test (`support/fixtures`, générées par ffmpeg) : VP9 dans un
 * MP4, parce que le Chromium de Playwright ne décode pas le H.264 ; la
 * courte (2 s) porte un lieu (`©xyz`) et un titre « LIEU-SECRET-E2E ».
 *
 * Non couvert ici : l'absence des métadonnées dans la vidéo déchiffrée,
 * vérifiée octet par octet en unitaire (`video-format.test.ts`) ; chaque cas
 * de la liste blanche des boîtes et des tables
 * mal formées (unitaire `video-format.test.ts`), les bornes de taille en
 * base (pgTAP 047), le budget et le délai de la route d'envoi (unitaire).
 */
import { readFileSync } from 'node:fs';

import { expect, test, type Page } from '@playwright/test';

import { assignUniqueIp, openOtherDevice } from './support/auth-flows';
import { dayPhotoRow, openDay, shownDay } from './support/day-editor';
import {
  addRecipient,
  becomeContacts,
  bucketNames,
  createCalendar,
  createVerifiedAccount,
  downloadObject,
  installUploadRecorder,
  recordedUploads,
  sqlRows,
  sqlUuid,
} from './support/photo-flows';

/** Titre du calendrier. */
const TITLE = 'Vidéos de l’été';
/** Vidéo courte (2 s) portant un lieu et un titre. */
const SHORT_VIDEO = readFileSync(new URL('./support/fixtures/video-courte.mp4', import.meta.url));
/** Vidéo de 31 s, refusée. */
const LONG_VIDEO = readFileSync(new URL('./support/fixtures/video-longue.mp4', import.meta.url));
/** Surcoût d'une enveloppe chiffrée v1 : version, nonce, étiquette. */
const ENVELOPE_OVERHEAD = 41;
/** Nom accessible de la grille de la destinataire. */
const RECEIVED_GRID = 'Calendrier des photos reçues';

test.beforeEach(async ({ context }) => {
  await assignUniqueIp(context);
});

/**
 * Jour du mois précédent (ouvert pour tout fuseau), au format du champ.
 *
 * @param day - Jour du mois.
 * @returns La date `AAAA-MM-JJ`.
 */
function previousMonthDay(day: number): string {
  const now = new Date();
  return new Date(Date.UTC(now.getFullYear(), now.getMonth() - 1, day)).toISOString().slice(0, 10);
}

/**
 * Relève les violations de CSP de la page.
 *
 * @param page - Page Playwright.
 */
async function recordCspViolations(page: Page): Promise<void> {
  await page.evaluate(() => {
    document.addEventListener('securitypolicyviolation', (event) => {
      (window as unknown as { cspViolations?: string[] }).cspViolations ??= [];
      (window as unknown as { cspViolations: string[] }).cspViolations.push(
        `${event.violatedDirective} ${event.blockedURI}`,
      );
    });
  });
}

test.describe('vidéos courtes', () => {
  test('envoi sans réencodage, pictogramme et aperçu, lecture chez la destinataire, refus au-delà de 30 s', async ({
    page,
    browser,
    baseURL,
  }) => {
    // Deux comptes (Argon2id) et un envoi de vidéo : délai élargi.
    test.setTimeout(300_000);

    // Arrange : A (expéditrice) et B (destinataire) en contact.
    const alice = await createVerifiedAccount(page, 'vd-a');
    const second = await openOtherDevice(browser, baseURL);
    const bea = await createVerifiedAccount(second.page, 'vd-b');
    await becomeContacts(second.page, page, alice, bea);
    const calendarId = await createCalendar(page, TITLE);
    await addRecipient(page, bea);
    const day = previousMonthDay(5);
    const shown = `${shownDay(day)} à 08:00`;
    // Relevé des dépôts : effectif au prochain chargement.
    await installUploadRecorder(page);
    await page.reload();

    // Act (a) : refus d'une vidéo de 31 s, avant tout dépôt.
    let dialog = await openDay(page, day);
    await dialog.getByLabel('Heure d’ouverture').fill('08:00');
    await dialog.getByLabel('Ajouter des photos').setInputFiles({
      name: 'longue.mp4',
      mimeType: 'video/mp4',
      buffer: LONG_VIDEO,
    });
    await dialog.getByRole('button', { name: 'Envoyer la photo' }).click();

    // Assert (a) : message clair, rien de déposé.
    await expect(dialog.getByRole('alert')).toContainText('plus de 30 secondes', {
      timeout: 30_000,
    });
    expect(await recordedUploads(page)).toEqual([]);

    // Act (b) : la vidéo courte, choisie puis envoyée.
    dialog = await openDay(page, day);
    await dialog.getByLabel('Heure d’ouverture').fill('08:00');
    await dialog.getByLabel('Ajouter des photos').setInputFiles({
      name: 'courte.mp4',
      mimeType: 'video/mp4',
      buffer: SHORT_VIDEO,
    });

    // Assert (b) : pas de retouche pour une vidéo.
    const pendingItem = dialog.locator('.pending-photos__item');
    await expect(pendingItem).toContainText('Vidéo');
    await expect(pendingItem.getByRole('button', { name: /^Retoucher/ })).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Envoyer la photo' }).click();
    const row = dayPhotoRow(page, shown);
    await expect(row.locator('.contact-list__status').first()).toHaveText(
      /^\(vidéo, (prête|figée)\)$/,
      { timeout: 60_000 },
    );

    // Assert (c) : en base, une vidéo ; au stockage, la taille exacte de
    // l'original + l'enveloppe (aucun réencodage), et une miniature.
    const [itemId = ''] = sqlRows(
      `select id from public.items where calendar_id = '${sqlUuid(calendarId)}' and media_type = 'video';`,
    );
    expect(itemId).not.toBe('');
    expect(await bucketNames(`${calendarId}/${itemId}/1`)).toEqual(['photo', 'thumbnail']);
    const stored = await downloadObject(`${calendarId}/${itemId}/1/photo`);
    expect(stored.length).toBe(SHORT_VIDEO.length + ENVELOPE_OVERHEAD);
    // Chiffré : ni le titre ni le lieu d'origine en clair au stockage.
    expect(stored.includes(Buffer.from('LIEU-SECRET-E2E'))).toBe(false);

    // Assert (d) : aperçu du propriétaire par un lecteur vidéo.
    await row.getByRole('button', { name: /^Aperçu/ }).click();
    const preview = row.locator('video');
    await expect(preview).toBeVisible({ timeout: 30_000 });
    expect(await preview.getAttribute('src')).toMatch(/^blob:/);

    // Assert (e) : pictogramme « vidéo » sur la miniature de la grille.
    await page.keyboard.press('Escape');
    await expect(page.locator('.photo-card__video').first()).toBeVisible({ timeout: 30_000 });

    // Act (f) : la destinataire ouvre la case.
    const beaPage = second.page;
    await beaPage.goto(`/recus?calendrier=${calendarId}`);
    const grid = beaPage.getByRole('region', { name: RECEIVED_GRID });
    await grid.getByRole('button', { name: 'Mois précédent' }).click();
    await grid.getByRole('button', { name: new RegExp(`^${shownDay(day)} : `) }).click();
    await recordCspViolations(beaPage);
    const viewer = beaPage.getByRole('dialog', { name: shownDay(day) });
    const openButton = viewer.getByRole('button', {
      name: new RegExp(`^Ouvrir la case du ${shownDay(day)} à 08:00$`),
    });
    await expect(openButton).toBeEnabled({ timeout: 30_000 });
    await openButton.click();

    // Assert (f) : lecteur natif, sans son, lu dans la page, URL blob:, et
    // durée lue (la vidéo est décodable telle quelle).
    const video = viewer.locator('figure.polaroid video');
    await expect(video).toBeVisible({ timeout: 30_000 });
    await expect(video).toHaveAttribute('aria-label', /^Vidéo du /);
    const state = await video.evaluate(async (element: HTMLVideoElement) => {
      if (element.readyState < 1) {
        await new Promise((resolve) => {
          element.addEventListener('loadedmetadata', resolve, { once: true });
        });
      }
      return {
        scheme: element.src.slice(0, 5),
        muted: element.muted,
        playsInline: element.playsInline,
        controls: element.controls,
        duration: Math.round(element.duration),
      };
    });
    expect(state).toEqual({
      scheme: 'blob:',
      muted: true,
      playsInline: true,
      controls: true,
      duration: 2,
    });
    // Pas de plein écran zoomable d'image pour une vidéo.
    await expect(viewer.getByRole('button', { name: 'Voir la photo en plein écran' })).toHaveCount(
      0,
    );
    const violations = await beaPage.evaluate(
      () => (window as unknown as { cspViolations?: string[] }).cspViolations ?? [],
    );
    expect(violations).toEqual([]);
  });
});
