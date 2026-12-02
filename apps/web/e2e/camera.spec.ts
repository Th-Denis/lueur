/**
 * Tests end-to-end de l'appareil photo de Lueur (ADR 0035), dans l'édition
 * d'un jour, avec la caméra simulée de Chromium, contre la pile Supabase
 * locale et le build de production.
 *
 * Couvre :
 * - « Prendre une photo » ouvre l'appareil ; le déclencheur s'active quand
 *   la caméra est prête ; seule une piste VIDÉO est demandée (jamais le
 *   micro) ;
 * - la croix et Échap ferment l'appareil SANS fermer l'édition du jour, et
 *   coupent la caméra (toutes les pistes « ended », voyant éteint) ;
 * - « Carré » puis déclencheur : la photo rejoint la liste « Avant l'envoi »,
 *   la caméra est coupée, et RIEN ne part (aucune requête autre que GET,
 *   aucun item en base) tant que « Envoyer » n'est pas touché ;
 * - après l'envoi, l'aperçu de l'expéditrice déchiffre un JPEG CARRÉ, sans
 *   segment EXIF ;
 * - minuteur 3 s (horloge de la page simulée) : décompte visible 3, 2, 1
 *   puis capture ; un second appui annule (aucune capture, même bien après
 *   le délai) ; changer de caméra est impossible pendant le décompte ;
 * - en-tête Permissions-Policy : `camera=(self)` et `microphone=()` ;
 * - aucune violation de CSP pendant tout le parcours.
 *
 * Non couvert ici : la géométrie fine du cadrage selon l'orientation de
 * l'écran (unitaire `camera-math.test.ts`), la lampe et le zoom (la caméra
 * simulée n'a pas ces capacités), le miroir de la caméra avant (la caméra
 * simulée est unique et sans orientation), le refus de permission (message
 * d'erreur, non simulé ici).
 */
import { expect, test, type Locator, type Page } from '@playwright/test';

import { assignUniqueIp } from './support/auth-flows';
import { confirmPendingPhotos, dayPhotoRow, openDay, READY, shownDay } from './support/day-editor';
import {
  createCalendar,
  createVerifiedAccount,
  EXIF_MARKER,
  sqlRows,
  sqlUuid,
} from './support/photo-flows';

// Caméra simulée de Chromium, permission accordée sans invite.
test.use({
  permissions: ['camera'],
  launchOptions: {
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  },
});

/** Jour de la photo, et son heure. */
const DAY = '2099-12-24';
const TIME = '08:00';
/** Date et heure telles qu'affichées dans l'édition du jour. */
const SHOWN = `${shownDay(DAY)} à ${TIME}`;
/** Nom accessible de l'appareil photo. */
const CAMERA = 'Prendre une photo';
/** Nom d'une photo prise par l'appareil. */
const CAPTURED_NAME = /photo-\d+\.jpg/;

/**
 * Script injecté : garde chaque `Blob` passé à `URL.createObjectURL`, pour
 * relire les octets de la photo DÉCHIFFRÉE (aperçu) sans aucune requête.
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

/**
 * Script injecté : garde chaque flux ouvert par `getUserMedia`, pour
 * vérifier que la caméra est bien coupée (pistes « ended ») à la fermeture.
 * Rien n'est modifié : le flux d'origine est rendu tel quel.
 */
const STREAM_SPY = `(() => {
  window.__lueurStreams = [];
  const original = MediaDevices.prototype.getUserMedia;
  MediaDevices.prototype.getUserMedia = async function (constraints) {
    const stream = await original.call(this, constraints);
    window.__lueurStreams.push(stream);
    return stream;
  };
})();`;

/** État des pistes de tous les flux ouverts. */
interface TrackStates {
  readonly video: string[];
  readonly audio: string[];
}

test.beforeEach(async ({ context }) => {
  await assignUniqueIp(context);
});

/**
 * États (`live` ou `ended`) des pistes de tous les flux ouverts jusqu'ici.
 *
 * @param page - Page du calendrier.
 * @returns Les états des pistes vidéo et audio.
 */
async function trackStates(page: Page): Promise<TrackStates> {
  return page.evaluate(() => {
    const streams = (window as unknown as { __lueurStreams: MediaStream[] }).__lueurStreams;
    return {
      video: streams.flatMap((stream) => stream.getVideoTracks().map((track) => track.readyState)),
      audio: streams.flatMap((stream) => stream.getAudioTracks().map((track) => track.readyState)),
    };
  });
}

/**
 * Attend que toutes les pistes ouvertes soient coupées (au moins une ouverte).
 *
 * @param page - Page du calendrier.
 */
async function expectCameraOff(page: Page): Promise<void> {
  await expect
    .poll(async () => {
      const { video } = await trackStates(page);
      return video.length > 0 && video.every((state) => state === 'ended');
    })
    .toBe(true);
}

/**
 * Fenêtre d'édition du jour (par son titre : l'appareil photo est un second
 * dialogue, imbriqué).
 *
 * @param page - Page du calendrier.
 * @returns Le localisateur.
 */
function dayDialog(page: Page): Locator {
  return page.getByRole('dialog', { name: shownDay(DAY) });
}

/**
 * Appareil photo ouvert.
 *
 * @param page - Page du calendrier.
 * @returns Le localisateur.
 */
function camera(page: Page): Locator {
  return page.getByRole('dialog', { name: CAMERA });
}

/**
 * Liste « Avant l'envoi » de l'édition du jour.
 *
 * @param page - Page du calendrier.
 * @returns Le localisateur.
 */
function pendingList(page: Page): Locator {
  return dayDialog(page).getByRole('region', { name: 'Avant l’envoi' });
}

/**
 * Ouvre l'appareil photo et attend que la caméra soit prête (déclencheur
 * actif, une piste vidéo en cours).
 *
 * @param page - Page du calendrier, édition du jour ouverte.
 * @returns L'appareil photo.
 */
async function openCamera(page: Page): Promise<Locator> {
  await dayDialog(page).getByRole('button', { name: CAMERA, exact: true }).click();
  const opened = camera(page);
  await expect(opened.getByRole('button', { name: 'Prendre la photo' })).toBeEnabled({
    timeout: 15_000,
  });
  const { video } = await trackStates(page);
  expect(video.filter((state) => state === 'live')).toHaveLength(1);
  return opened;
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
 * Ouvre l'aperçu de l'expéditrice et relit la photo déchiffrée (octets
 * relevés par `BLOB_RECORDER`, taille décodée).
 *
 * @param page - Page du calendrier, édition du jour ouverte.
 * @returns Les octets et la taille décodée.
 */
async function previewSentPhoto(
  page: Page,
): Promise<{ bytes: Buffer; naturalWidth: number; naturalHeight: number }> {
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
    return {
      base64: btoa(binary),
      naturalWidth: element.naturalWidth,
      naturalHeight: element.naturalHeight,
    };
  });
  await row.getByRole('button', { name: 'Fermer l’aperçu' }).click();
  return {
    bytes: Buffer.from(seen.base64, 'base64'),
    naturalWidth: seen.naturalWidth,
    naturalHeight: seen.naturalHeight,
  };
}

test.describe('appareil photo de Lueur', () => {
  test('la page autorise la caméra pour Lueur seule et jamais le micro (Permissions-Policy)', async ({
    page,
  }) => {
    // Act
    const response = await page.goto('/');

    // Assert
    const policy = response?.headers()['permissions-policy'] ?? '';
    expect(policy.split(/,\s*/)).toEqual(
      expect.arrayContaining(['camera=(self)', 'microphone=()']),
    );
  });

  test('fermer par la croix ou Échap garde le jour ouvert et coupe la caméra ; une photo carrée rejoint « Avant l’envoi » sans rien envoyer, puis part chiffrée', async ({
    page,
    context,
  }) => {
    // Un compte (Argon2id), un envoi, un décodage : délai élargi.
    test.setTimeout(180_000);

    // Arrange : relevés (blobs déchiffrés, violations de CSP, flux de la
    // caméra, en-têtes des pages), compte et calendrier sans destinataire.
    const consoleCsp: string[] = [];
    page.on('console', (message) => {
      if (message.type() === 'error' && /Content Security Policy/i.test(message.text())) {
        consoleCsp.push(message.text());
      }
    });
    const documentPolicies: { path: string; policy: string }[] = [];
    page.on('response', (response) => {
      if (response.request().isNavigationRequest() && response.status() === 200) {
        documentPolicies.push({
          path: new URL(response.url()).pathname,
          policy: response.headers()['permissions-policy'] ?? '',
        });
      }
    });
    await context.addInitScript({ content: BLOB_RECORDER });
    await context.addInitScript({ content: CSP_RECORDER });
    await context.addInitScript({ content: STREAM_SPY });
    await createVerifiedAccount(page, 'cam-a');
    const calendarId = await createCalendar(page, 'Calendrier photographié');
    // Violations relevées à partir d'ici seulement (même raison que
    // photo-editor.spec.ts : sonde JIT de Zod 4 sur « Mes calendriers »).
    await page.evaluate(() => {
      (window as unknown as { __cspViolations: string[] }).__cspViolations.length = 0;
    });
    const dialog = await openDay(page, DAY);
    await dialog.getByLabel('Heure d’ouverture').fill(TIME);
    const writes = recordWrites(page);

    // Act + Assert (a) : ouverture, puis fermeture par la croix.
    let opened = await openCamera(page);
    expect((await trackStates(page)).audio).toEqual([]);
    await opened.getByRole('button', { name: 'Fermer l’appareil photo' }).click();
    await expect(camera(page)).toHaveCount(0);
    await expect(dayDialog(page)).toBeVisible();
    await expectCameraOff(page);

    // Act + Assert (b) : réouverture, puis Échap.
    await openCamera(page);
    await page.keyboard.press('Escape');
    await expect(camera(page)).toHaveCount(0);
    await expect(dayDialog(page)).toBeVisible();
    await expectCameraOff(page);

    // Act (c) : réouverture, « Carré », déclencheur.
    opened = await openCamera(page);
    await opened.getByRole('button', { name: 'Carré' }).click();
    await expect(opened.getByRole('button', { name: 'Carré' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await opened.getByRole('button', { name: 'Prendre la photo' }).click();

    // Assert (c) : appareil fermé, caméra coupée, jour ouvert, la photo dans
    // la liste « Avant l'envoi », rien d'envoyé ni en base.
    await expect(camera(page)).toHaveCount(0);
    await expect(dayDialog(page)).toBeVisible();
    await expectCameraOff(page);
    await expect(pendingList(page).getByRole('listitem')).toHaveCount(1);
    await expect(pendingList(page).getByRole('listitem')).toContainText(CAPTURED_NAME);
    await expect(pendingList(page).getByRole('button', { name: 'Envoyer la photo' })).toBeVisible();
    expect(writes).toEqual([]);
    expect(itemRows(calendarId)).toEqual([]);
    // Jamais de piste audio sur tout l'usage de la caméra.
    const tracks = await trackStates(page);
    expect(tracks.video).toHaveLength(3);
    expect(tracks.audio).toEqual([]);

    // Act (d) : envoi.
    await confirmPendingPhotos(dayDialog(page));

    // Assert (d) : prête, une seule ligne en base, dépôt chiffré passé.
    await expect(dayPhotoRow(page, SHOWN).locator('.contact-list__status')).toHaveText(READY, {
      timeout: 30_000,
    });
    expect(itemRows(calendarId)).toEqual(['1|ready']);
    expect(writes.some((write) => write.startsWith('PUT /api/item-media/'))).toBe(true);

    // Assert (e) : la photo déchiffrée est carrée et sans EXIF.
    const sent = await previewSentPhoto(page);
    expect(sent.naturalWidth).toBeGreaterThan(0);
    expect(sent.naturalHeight).toBe(sent.naturalWidth);
    const { width, height, markers } = readJpeg(sent.bytes);
    expect({ width, height }).toEqual({ width: sent.naturalWidth, height: sent.naturalWidth });
    expect(markers).not.toContain(0xe1);
    expect(sent.bytes.toString('latin1')).not.toContain(EXIF_MARKER);

    // Assert (f) : chaque page reçue autorise la caméra pour Lueur seule,
    // jamais le micro.
    expect(documentPolicies.length).toBeGreaterThan(0);
    for (const { policy } of documentPolicies) {
      expect(policy).toContain('camera=(self)');
      expect(policy).toContain('microphone=()');
    }

    // Assert (g) : aucune violation de CSP sur tout le parcours.
    const violations = await page.evaluate(
      () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
    );
    expect({ violations, consoleCsp }).toEqual({ violations: [], consoleCsp: [] });
  });

  test('minuteur de 3 s : décompte puis capture ; un second appui annule sans capture', async ({
    page,
    context,
  }) => {
    test.setTimeout(180_000);

    // Arrange : compte, calendrier, jour et appareil ouverts, minuteur 3 s.
    await context.addInitScript({ content: STREAM_SPY });
    await createVerifiedAccount(page, 'cam-t');
    const calendarId = await createCalendar(page, 'Calendrier minuté');
    const dialog = await openDay(page, DAY);
    await dialog.getByLabel('Heure d’ouverture').fill(TIME);
    const writes = recordWrites(page);
    const opened = await openCamera(page);
    await opened.getByRole('button', { name: 'Minuteur : désactivé' }).click();
    const timerButton = opened.getByRole('button', { name: 'Minuteur : 3 secondes' });
    await expect(timerButton).toHaveAttribute('aria-pressed', 'true');
    // Horloge de la page simulée et figée : le décompte n'avance que sur
    // ordre du test (aucune attente réelle, aucune dépendance à la machine).
    await page.clock.install();
    await page.clock.pauseAt(Date.now() + 1000);
    const countdown = opened.locator('.camera__countdown');
    const flip = opened.getByRole('button', { name: 'Passer à la caméra avant' });

    // Act (a) : premier appui, une seconde passe, second appui.
    await opened.getByRole('button', { name: 'Prendre la photo' }).click();
    await expect(countdown).toHaveText('3');
    await expect(flip).toBeDisabled();
    await page.clock.runFor(1000);
    await expect(countdown).toHaveText('2');
    await opened.getByRole('button', { name: 'Annuler le minuteur' }).click();

    // Assert (a) : décompte arrêté, et toujours rien bien après le délai.
    await expect(countdown).toHaveCount(0);
    await expect(opened.getByRole('button', { name: 'Prendre la photo' })).toBeEnabled();
    await page.clock.runFor(10_000);
    await expect(camera(page)).toBeVisible();
    await expect(countdown).toHaveCount(0);
    await expect(pendingList(page)).toHaveCount(0);
    await expect(flip).toBeEnabled();

    // Act (b) : nouvel appui, le minuteur va au bout.
    await opened.getByRole('button', { name: 'Prendre la photo' }).click();
    await expect(countdown).toHaveText('3');
    await page.clock.runFor(1000);
    await expect(countdown).toHaveText('2');
    await page.clock.runFor(1000);
    await expect(countdown).toHaveText('1');
    // Pas encore de capture avant la fin du décompte.
    await expect(pendingList(page)).toHaveCount(0);
    await page.clock.runFor(1000);

    // Assert (b) : une seule photo prise, caméra coupée, rien d'envoyé.
    await expect(camera(page)).toHaveCount(0);
    await expect(pendingList(page).getByRole('listitem')).toHaveCount(1);
    await expect(pendingList(page).getByRole('listitem')).toContainText(CAPTURED_NAME);
    await expectCameraOff(page);
    expect(writes).toEqual([]);
    expect(itemRows(calendarId)).toEqual([]);
  });
});
