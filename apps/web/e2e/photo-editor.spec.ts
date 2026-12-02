/**
 * Tests end-to-end de l'éditeur de photo de l'expéditeur (retouches avant
 * chiffrement) et de la liste « Avant l'envoi » de l'édition d'un jour,
 * contre la pile Supabase locale et le build de production.
 *
 * Couvre :
 * - choisir des photos ne fait RIEN partir : liste « Avant l'envoi » avec
 *   vignettes, aucune requête autre que GET (ni action serveur, ni dépôt),
 *   aucun item en base, tant que « Envoyer » n'est pas touché ;
 * - « Retirer <nom> de la sélection » : la photo quitte la liste, le bouton
 *   passe de « Envoyer les 2 photos » à « Envoyer la photo » ;
 * - « Annuler » de la liste : plus de liste, rien en base, rien déposé ;
 * - éditeur « Retoucher la photo » : Carré, « Pivoter à droite », filtre
 *   « Noir et blanc », Valider → « (retouchée) » ;
 * - « Annuler », la croix « Annuler les retouches » et Échap ferment
 *   l'éditeur SANS changer les retouches validées (vérifié sur la photo
 *   finalement envoyée) et laissent l'édition du jour et la liste ouvertes ;
 * - la photo réellement envoyée est la photo retouchée : l'aperçu de
 *   l'expéditrice déchiffre un JPEG CARRÉ (480 × 480 depuis un 640 × 480),
 *   gris (R = G = B), tourné dans le sens horaire (la moitié gauche claire
 *   de l'original est en haut), sans segment EXIF ni marqueur de la source ;
 * - le remplacement passe aussi par la liste (« Photo de remplacement »,
 *   « Remplacer la photo ») et applique ses retouches (révision 2 en
 *   portrait 480 × 640 après un quart de tour) ;
 * - aucune violation de CSP (console et événement DOM) pendant tout le
 *   parcours.
 *
 * Non couvert ici : la géométrie fine du recadrage, des proportions et des
 * filtres (unitaire `packages/core/src/media/photo-edits.test.ts`), le geste
 * au doigt sur le cadre (pointeur, non simulé de façon fiable), le HEIC
 * (décodé par Safari seulement).
 */
import { expect, test, type Locator, type Page } from '@playwright/test';

import { assignUniqueIp } from './support/auth-flows';
import { dayPhotoRow, openDay, READY, shownDay } from './support/day-editor';
import {
  createCalendar,
  createVerifiedAccount,
  EXIF_MARKER,
  insertExif,
  sqlRows,
  sqlUuid,
} from './support/photo-flows';

/** Jour de la photo retouchée, et son heure. */
const DAY = '2099-12-24';
const TIME = '08:00';
/** Date et heure telles qu'affichées dans l'édition du jour. */
const SHOWN = `${shownDay(DAY)} à ${TIME}`;
/** Nom accessible de l'éditeur de photo. */
const EDITOR = 'Retoucher la photo';
/** Taille de l'image de test (paysage). */
const SOURCE_WIDTH = 640;
const SOURCE_HEIGHT = 480;

/**
 * Script injecté avant le code de la page : garde chaque `Blob` passé à
 * `URL.createObjectURL`, pour relire les octets de la photo DÉCHIFFRÉE
 * (aperçu) sans aucune requête (la CSP `connect-src 'self'` interdirait un
 * `fetch` d'URL `blob:`). Rien n'est modifié ni transmis.
 */
const BLOB_RECORDER = `(() => {
  const original = URL.createObjectURL;
  window.__lueurBlobs = new Map();
  URL.createObjectURL = function (object) {
    const url = original.call(URL, object);
    if (object instanceof Blob) window.__lueurBlobs.set(url, object);
    return url;
  };
})();`;

/** Script injecté : relève les violations de CSP (événement DOM). */
const CSP_RECORDER = `(() => {
  window.__cspViolations = [];
  document.addEventListener('securitypolicyviolation', (event) => {
    window.__cspViolations.push(
      event.violatedDirective + ' ' + event.blockedURI + ' ' + event.sourceFile + ':' + event.lineNumber,
    );
  });
})();`;

test.beforeEach(async ({ context }) => {
  await assignUniqueIp(context);
});

/**
 * Image de test 640 × 480 : moitié gauche jaune clair, moitié droite bleu
 * foncé (couleurs franches : un filtre noir et blanc se voit ; luminances
 * très différentes : le sens de la rotation se voit), avec un segment EXIF
 * distinctif.
 *
 * @param page - Page de notre origine (canevas).
 * @returns Les octets du JPEG.
 */
async function makeHalfAndHalfJpeg(page: Page): Promise<Buffer> {
  const dataUrl = await page.evaluate(
    ([width, height]) => {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d');
      if (context === null) {
        throw new Error('canevas indisponible');
      }
      context.fillStyle = '#ffe040';
      context.fillRect(0, 0, width / 2, height);
      context.fillStyle = '#1030a0';
      context.fillRect(width / 2, 0, width / 2, height);
      return canvas.toDataURL('image/jpeg', 0.95);
    },
    [SOURCE_WIDTH, SOURCE_HEIGHT] as const,
  );
  return insertExif(Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64'));
}

/**
 * Items d'un calendrier en base : révision et état.
 *
 * @param calendarId - Calendrier.
 * @returns Les lignes `revision|status`.
 */
function itemRows(calendarId: string): string[] {
  return sqlRows(
    `select revision || '|' || status from public.items
       where calendar_id = '${sqlUuid(calendarId)}' order by reveal_local, id;`,
  );
}

/**
 * Journal des requêtes autres que GET (actions serveur, dépôts…).
 *
 * @param page - Page Playwright.
 * @returns Le journal, rempli au fil de l'eau (méthode et chemin).
 */
function recordWrites(page: Page): string[] {
  const writes: string[] = [];
  page.on('request', (request) => {
    if (request.method() !== 'GET') {
      writes.push(`${request.method()} ${new URL(request.url()).pathname}`);
    }
  });
  return writes;
}

/**
 * Fenêtre d'édition du jour (par son titre : l'éditeur de photo est un
 * second dialogue, imbriqué).
 *
 * @param page - Page du calendrier.
 * @returns Le localisateur.
 */
function dayDialog(page: Page): Locator {
  return page.getByRole('dialog', { name: shownDay(DAY) });
}

/**
 * Éditeur de photo ouvert.
 *
 * @param page - Page du calendrier.
 * @returns Le localisateur.
 */
function photoEditor(page: Page): Locator {
  return page.getByRole('dialog', { name: EDITOR });
}

/**
 * Ouvre l'éditeur d'une photo de la liste et attend qu'elle soit décodée.
 *
 * @param page - Page du calendrier.
 * @param name - Nom du fichier.
 * @returns L'éditeur.
 */
async function openEditor(page: Page, name: string): Promise<Locator> {
  await dayDialog(page)
    .getByRole('button', { name: `Retoucher ${name}` })
    .click();
  const editor = photoEditor(page);
  await expect(editor.getByRole('button', { name: 'Valider' })).toBeEnabled({ timeout: 15_000 });
  return editor;
}

/**
 * Dimensions et segments d'un JPEG, lus dans ses marqueurs (jusqu'au début
 * des données d'image).
 *
 * @param jpeg - Octets.
 * @returns Largeur, hauteur et marqueurs des segments rencontrés.
 */
function readJpeg(jpeg: Buffer): { width: number; height: number; markers: number[] } {
  expect([...jpeg.subarray(0, 2)]).toEqual([0xff, 0xd8]);
  const markers: number[] = [];
  let width = 0;
  let height = 0;
  let offset = 2;
  while (offset + 4 <= jpeg.length) {
    expect(jpeg[offset]).toBe(0xff);
    const marker = jpeg[offset + 1] ?? 0;
    markers.push(marker);
    const length = jpeg.readUInt16BE(offset + 2);
    // SOF0 à SOF15, sauf DHT (C4), JPG (C8) et DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      height = jpeg.readUInt16BE(offset + 5);
      width = jpeg.readUInt16BE(offset + 7);
    }
    if (marker === 0xda) {
      break;
    }
    offset += 2 + length;
  }
  return { width, height, markers };
}

/**
 * Ouvre l'aperçu de l'expéditrice et relit la photo déchiffrée : octets
 * (relevés par `BLOB_RECORDER`), taille décodée et quelques pixels.
 *
 * @param page - Page du calendrier, édition du jour ouverte.
 * @returns Les octets, la taille et les pixels échantillonnés (haut, bas).
 */
async function previewSentPhoto(page: Page): Promise<{
  bytes: Buffer;
  naturalWidth: number;
  naturalHeight: number;
  top: number[];
  bottom: number[];
}> {
  const row = dayPhotoRow(page, SHOWN);
  await row.getByRole('button', { name: new RegExp(`^Aperçu de la photo du ${SHOWN}`) }).click();
  const image = row.getByRole('img', { name: new RegExp(`^Aperçu de la photo du ${SHOWN}`) });
  await expect(image).toBeVisible({ timeout: 30_000 });
  const seen = await image.evaluate(async (element: HTMLImageElement) => {
    await element.decode();
    const blobs = (window as unknown as { __lueurBlobs: Map<string, Blob> }).__lueurBlobs;
    const blob = blobs.get(element.src);
    if (blob === undefined) {
      throw new Error('blob de l’aperçu non relevé');
    }
    const raw = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    for (const byte of raw) {
      binary += String.fromCharCode(byte);
    }
    // Pixels lus sur un canevas (URL blob: de notre origine : non « teinté »).
    const canvas = document.createElement('canvas');
    canvas.width = element.naturalWidth;
    canvas.height = element.naturalHeight;
    const context = canvas.getContext('2d');
    if (context === null) {
      throw new Error('canevas indisponible');
    }
    context.drawImage(element, 0, 0);
    const at = (x: number, y: number): number[] => [
      ...context.getImageData(Math.floor(x), Math.floor(y), 1, 1).data.subarray(0, 3),
    ];
    return {
      base64: btoa(binary),
      naturalWidth: element.naturalWidth,
      naturalHeight: element.naturalHeight,
      top: at(element.naturalWidth / 2, element.naturalHeight / 8),
      bottom: at(element.naturalWidth / 2, (element.naturalHeight * 7) / 8),
    };
  });
  await row.getByRole('button', { name: 'Fermer l’aperçu' }).click();
  return { ...seen, bytes: Buffer.from(seen.base64, 'base64') };
}

/**
 * Vérifie qu'une photo déchiffrée est un JPEG propre : sans segment EXIF
 * (APP1), sans le marqueur distinctif de la source.
 *
 * @param bytes - Octets déchiffrés.
 * @returns Les dimensions lues dans le JPEG.
 */
function expectCleanJpeg(bytes: Buffer): { width: number; height: number } {
  const { width, height, markers } = readJpeg(bytes);
  expect(markers).not.toContain(0xe1);
  expect(bytes.includes(Buffer.from('Exif\0\0', 'latin1'))).toBe(false);
  expect(bytes.toString('latin1')).not.toContain(EXIF_MARKER);
  return { width, height };
}

test.describe('éditeur de photo avant l’envoi', () => {
  test('rien ne part avant « Envoyer » ; retouches (carré, rotation, noir et blanc) appliquées à la photo chiffrée ; annulation sans effet ; remplacement retouché', async ({
    page,
    context,
  }) => {
    // Un compte (Argon2id), deux envois, trois décodages : délai élargi.
    test.setTimeout(240_000);

    // Arrange : relevés (blobs déchiffrés, violations de CSP), compte et
    // calendrier sans destinataire.
    const consoleCsp: string[] = [];
    page.on('console', (message) => {
      if (message.type() === 'error' && /Content Security Policy/i.test(message.text())) {
        consoleCsp.push(message.text());
      }
    });
    await context.addInitScript({ content: BLOB_RECORDER });
    await context.addInitScript({ content: CSP_RECORDER });
    await createVerifiedAccount(page, 'pe-a');
    const calendarId = await createCalendar(page, 'Calendrier retouché');
    const source = await makeHalfAndHalfJpeg(page);
    const second = await makeHalfAndHalfJpeg(page);
    const writes = recordWrites(page);
    // Violations relevées à partir d'ici seulement (même document : la
    // création du calendrier navigue côté client). Pourquoi : la sonde JIT de
    // Zod 4 (`Function("")` dans un try) déclenche une violation
    // `script-src eval` dès la page « Mes calendriers », sans lien avec
    // l'éditeur ; elle est signalée à part.
    await page.evaluate(() => {
      (window as unknown as { __cspViolations: string[] }).__cspViolations.length = 0;
    });

    // Act (a) : deux photos choisies.
    const dialog = await openDay(page, DAY);
    await dialog.getByLabel('Heure d’ouverture').fill(TIME);
    await dialog.getByLabel('Ajouter des photos').setInputFiles([
      { name: 'plage.jpg', mimeType: 'image/jpeg', buffer: source },
      { name: 'foret.jpg', mimeType: 'image/jpeg', buffer: second },
    ]);

    // Assert (a) : liste « Avant l'envoi », vignettes, rien d'envoyé.
    const pendingList = dayDialog(page).getByRole('region', { name: 'Avant l’envoi' });
    await expect(pendingList.getByRole('listitem')).toHaveCount(2);
    await expect(pendingList.getByRole('listitem').nth(0)).toContainText('plage.jpg');
    await expect(pendingList.getByRole('listitem').nth(1)).toContainText('foret.jpg');
    await expect(pendingList.getByRole('button', { name: 'Envoyer les 2 photos' })).toBeVisible();
    // Vignette dessinée sur l'appareil (canevas non vide).
    await expect
      .poll(() =>
        pendingList
          .locator('canvas')
          .first()
          .evaluate((canvas: HTMLCanvasElement) => canvas.width),
      )
      .toBeGreaterThan(0);

    // Act + Assert (b) : retrait de « foret.jpg » de la sélection.
    await pendingList.getByRole('button', { name: 'Retirer foret.jpg de la sélection' }).click();
    await expect(pendingList.getByRole('listitem')).toHaveCount(1);
    await expect(pendingList).not.toContainText('foret.jpg');
    await expect(pendingList.getByRole('button', { name: 'Envoyer la photo' })).toBeVisible();

    // Act + Assert (c) : « Annuler » de la liste → plus de liste, rien en base.
    await pendingList.getByRole('button', { name: 'Annuler', exact: true }).click();
    await expect(pendingList).toHaveCount(0);
    await expect(dayDialog(page)).toBeVisible();
    expect(itemRows(calendarId)).toEqual([]);
    expect(writes).toEqual([]);

    // Act (d) : la photo choisie de nouveau, puis retouchée : Carré, quart de
    // tour à droite, noir et blanc.
    await dayDialog(page)
      .getByLabel('Ajouter des photos')
      .setInputFiles({ name: 'plage.jpg', mimeType: 'image/jpeg', buffer: source });
    await expect(pendingList.getByRole('listitem')).toHaveCount(1);
    await expect(pendingList).not.toContainText('(retouchée)');
    let editor = await openEditor(page, 'plage.jpg');
    await editor.getByRole('button', { name: 'Carré' }).click();
    await expect(editor.getByRole('button', { name: 'Carré' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await editor.getByRole('button', { name: 'Pivoter à droite' }).click();
    await editor.getByRole('button', { name: 'Noir et blanc' }).click();
    await expect(editor.getByRole('button', { name: 'Noir et blanc' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await editor.getByRole('button', { name: 'Valider' }).click();

    // Assert (d) : éditeur fermé, photo « (retouchée) », toujours rien envoyé.
    await expect(photoEditor(page)).toHaveCount(0);
    await expect(pendingList.getByRole('listitem')).toContainText('plage.jpg (retouchée)');
    // La vignette est redessinée avec les retouches, depuis la copie réduite
    // gardée pour ce fichier (ADR 0033, N5) : carrée, non vide.
    await expect
      .poll(() =>
        pendingList
          .locator('canvas')
          .first()
          .evaluate((canvas: HTMLCanvasElement) => [canvas.width, canvas.height]),
      )
      .toEqual([112, 112]);

    // Act + Assert (e) : trois fermetures sans validation (« Annuler », la
    // croix, Échap), après des changements qui auraient tout défait : les
    // retouches validées restent, l'édition du jour et la liste aussi.
    const cancellations: ((current: Locator) => Promise<void>)[] = [
      (current) => current.getByRole('button', { name: 'Annuler', exact: true }).click(),
      (current) => current.getByRole('button', { name: 'Annuler les retouches' }).click(),
      () => page.keyboard.press('Escape'),
    ];
    for (const cancel of cancellations) {
      editor = await openEditor(page, 'plage.jpg');
      // L'éditeur rouvre sur les retouches validées.
      await expect(editor.getByRole('button', { name: 'Noir et blanc' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      await editor.getByRole('button', { name: 'Pivoter à gauche' }).click();
      await editor.getByRole('button', { name: 'Chaud' }).click();
      await editor.getByRole('button', { name: 'Réinitialiser' }).click();
      await editor.getByRole('button', { name: 'Pivoter à gauche' }).click();
      await editor.getByRole('button', { name: 'Original' }).click();
      await cancel(editor);
      await expect(photoEditor(page)).toHaveCount(0);
      await expect(dayDialog(page)).toBeVisible();
      await expect(pendingList.getByRole('listitem')).toContainText('plage.jpg (retouchée)');
    }
    editor = await openEditor(page, 'plage.jpg');
    await expect(editor.getByRole('button', { name: 'Noir et blanc' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await editor.getByRole('button', { name: 'Annuler', exact: true }).click();
    await expect(photoEditor(page)).toHaveCount(0);
    expect(itemRows(calendarId)).toEqual([]);
    expect(writes).toEqual([]);

    // Act (f) : envoi.
    await pendingList.getByRole('button', { name: 'Envoyer la photo' }).click();

    // Assert (f) : prête, une seule ligne en base, liste fermée.
    await expect(dayPhotoRow(page, SHOWN).locator('.contact-list__status')).toHaveText(READY, {
      timeout: 30_000,
    });
    await expect(pendingList).toHaveCount(0);
    expect(itemRows(calendarId)).toEqual(['1|ready']);
    expect(writes.some((write) => write.startsWith('PUT /api/item-media/'))).toBe(true);

    // Assert (g) : la photo déchiffrée est la photo retouchée.
    const sent = await previewSentPhoto(page);
    // Carré : 480 × 480 (toute la hauteur d'un 640 × 480), décodé et dans le JPEG.
    expect([sent.naturalWidth, sent.naturalHeight]).toEqual([SOURCE_HEIGHT, SOURCE_HEIGHT]);
    expect(expectCleanJpeg(sent.bytes)).toEqual({ width: SOURCE_HEIGHT, height: SOURCE_HEIGHT });
    // Noir et blanc : R = G = B (à la compression près).
    for (const pixel of [sent.top, sent.bottom]) {
      const [red = 0, green = 0, blue = 0] = pixel;
      expect(Math.max(red, green, blue) - Math.min(red, green, blue)).toBeLessThanOrEqual(6);
    }
    // Quart de tour horaire : la moitié gauche (claire) passe en haut.
    expect(sent.top[0] ?? 0).toBeGreaterThan(170);
    expect(sent.bottom[0] ?? 255).toBeLessThan(90);

    // Act (h) : remplacement, retouché d'un quart de tour à gauche.
    await dayPhotoRow(page, SHOWN)
      .getByLabel(/^Remplacer la photo du/)
      .setInputFiles({ name: 'autre.jpg', mimeType: 'image/jpeg', buffer: second });
    const replacementList = dayDialog(page).getByRole('region', { name: 'Photo de remplacement' });
    await expect(replacementList.getByRole('listitem')).toHaveCount(1);
    // Une seule photo remplace : pas de retrait de la sélection.
    await expect(
      replacementList.getByRole('button', { name: 'Retirer autre.jpg de la sélection' }),
    ).toHaveCount(0);
    expect(itemRows(calendarId)).toEqual(['1|ready']);
    editor = await openEditor(page, 'autre.jpg');
    await editor.getByRole('button', { name: 'Pivoter à gauche' }).click();
    await editor.getByRole('button', { name: 'Valider' }).click();
    await expect(replacementList.getByRole('listitem')).toContainText('autre.jpg (retouchée)');
    await replacementList.getByRole('button', { name: 'Remplacer la photo' }).click();

    // Assert (h) : révision 2 prête, en portrait 480 × 640, couleurs gardées,
    // la moitié gauche (claire) en BAS après un quart antihoraire.
    await expect.poll(() => itemRows(calendarId), { timeout: 30_000 }).toEqual(['2|ready']);
    await expect(dayPhotoRow(page, SHOWN).locator('.contact-list__status')).toHaveText(READY, {
      timeout: 30_000,
    });
    const replaced = await previewSentPhoto(page);
    expect([replaced.naturalWidth, replaced.naturalHeight]).toEqual([SOURCE_HEIGHT, SOURCE_WIDTH]);
    expect(expectCleanJpeg(replaced.bytes)).toEqual({ width: SOURCE_HEIGHT, height: SOURCE_WIDTH });
    const [red = 0, , blue = 0] = replaced.bottom;
    expect(red - blue).toBeGreaterThan(100);
    expect(replaced.top[2] ?? 0).toBeGreaterThan(replaced.top[0] ?? 255);

    // Assert : aucune violation de CSP sur tout le parcours.
    const violations = await page.evaluate(
      () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
    );
    expect({ violations, consoleCsp }).toEqual({ violations: [], consoleCsp: [] });
  });
});
