/**
 * Tests end-to-end de l'ajout d'un appareil par QR code (ADR 0047, PR B),
 * contre la pile Supabase locale et le build de production, avec deux
 * navigateurs du même compte.
 *
 * Mise en place : l'appareil VÉRIFIÉ (la source) tourne dans un Chromium
 * lancé avec une caméra simulée, qui lit un fichier vidéo Y4M ; le NOUVEL
 * appareil (la cible) tourne dans un autre contexte. Le test lit le texte du
 * QR code affiché par la cible (`data-qr-text`, données publiques), écrit la
 * vidéo de ce QR à l'emplacement que lit la caméra, puis la source le scanne.
 * Chromium n'ouvre le fichier qu'au démarrage de la capture : une image
 * blanche y est déposée avant le lancement, remplacée ensuite.
 *
 * Couvre les conditions de fusion posées par la relecture de sécurité de la
 * PR A :
 * - les deux écrans affichent le même code à 6 chiffres ;
 * - AUCUNE remise n'a lieu avant « Les codes sont identiques » sur la cible,
 *   même une fois l'enveloppe déposée par la source : prouvé par l'absence
 *   d'email « nouvel appareil » (envoyé à chaque remise, après la base) et
 *   par la cible restée sur la comparaison ;
 * - après confirmation sur la cible, les clés arrivent et l'espace s'ouvre ;
 *   un seul email « nouvel appareil » ;
 * - « Les codes sont différents » sur la cible annule : la source ne peut
 *   plus déposer, rien n'est remis, aucun email.
 */
import { writeFile } from 'node:fs/promises';

import { deviceTransferQrMatrix } from '@lueur/core';
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
  type PlaywrightWorkerArgs,
} from '@playwright/test';

import {
  assignUniqueIp,
  attemptSignIn,
  newTestPseudo,
  openOtherDevice,
  signUpAndConfirm,
  submitPseudo,
} from './support/auth-flows';
import { countEmailsWithSubject, newTestEmail, TEST_PASSWORD } from './support/local-stack';
import { KIT_HEADING, saveKitAndContinue } from './support/recovery-kit-flows';

/** Sujet de l'email envoyé à chaque remise des clés à un nouvel appareil. */
const NEW_DEVICE_SUBJECT = 'Lueur : appareil ajouté par QR code';

/**
 * Écrit une vidéo Y4M (image fixe) : la matrice donnée en noir sur blanc,
 * avec sa marge, ou une image blanche si la matrice est vide.
 *
 * @param path - Fichier à écrire.
 * @param matrix - Modules du QR code (`true` = noir).
 */
async function writeQrVideo(path: string, matrix: readonly (readonly boolean[])[]): Promise<void> {
  const quiet = 4;
  const scale = 8;
  const modules = Math.max(matrix.length, 21) + quiet * 2;
  // Dimensions paires (sous-échantillonnage 4:2:0).
  const side = modules * scale + ((modules * scale) % 2);
  const luma = Buffer.alloc(side * side, 235);
  matrix.forEach((row, y) => {
    row.forEach((dark, x) => {
      if (!dark) {
        return;
      }
      for (let dy = 0; dy < scale; dy += 1) {
        const offset = ((y + quiet) * scale + dy) * side + (x + quiet) * scale;
        luma.fill(16, offset, offset + scale);
      }
    });
  });
  const chroma = Buffer.alloc((side / 2) * (side / 2) * 2, 128);
  const frame = Buffer.concat([Buffer.from('FRAME\n'), luma, chroma]);
  const header = Buffer.from(
    `YUV4MPEG2 W${String(side)} H${String(side)} F10:1 Ip A1:1 C420jpeg\n`,
  );
  await writeFile(path, Buffer.concat([header, frame, frame, frame]));
}

/** Les deux appareils du test et le compte. */
interface TwoDevices {
  readonly email: string;
  readonly source: Page;
  readonly target: Page;
  /** Chemin de la vidéo lue par la caméra de la source. */
  readonly video: string;
  readonly close: () => Promise<void>;
}

/**
 * Crée un compte sur un Chromium à caméra simulée (appareil vérifié, avec le
 * kit enregistré), puis connecte un second appareil, resté sur l'écran
 * « Retrouver vos clés ».
 *
 * @param playwright - Fixture Playwright (lancement d'un Chromium dédié).
 * @param browser - Navigateur du test (pour le nouvel appareil).
 * @param baseURL - Adresse du site.
 * @param label - Préfixe lisible de l'email et du pseudo.
 * @returns Les deux appareils.
 */
async function twoDevices(
  playwright: PlaywrightWorkerArgs['playwright'],
  browser: Browser,
  baseURL: string | undefined,
  label: string,
): Promise<TwoDevices> {
  // Dans le dossier de sortie propre au test (CodeQL : pas de fichier
  // temporaire partagé).
  const video = test.info().outputPath('transfert-qr.y4m');
  await writeQrVideo(video, []);
  const camera = await playwright.chromium.launch({
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-video-capture=${video}`,
    ],
  });
  const sourceContext: BrowserContext = await camera.newContext({
    ...(baseURL === undefined ? {} : { baseURL }),
    permissions: ['camera'],
  });
  await assignUniqueIp(sourceContext);
  const source = await sourceContext.newPage();

  // Appareil vérifié : inscription complète, kit enregistré.
  const email = newTestEmail(label);
  await signUpAndConfirm(source, email);
  await submitPseudo(source, newTestPseudo(label));
  await source.getByRole('button', { name: 'Créer mes clés' }).click();
  const withoutPasskey = source.getByRole('button', { name: 'Continuer sans passkey' });
  const kit = source.getByRole('heading', { name: KIT_HEADING });
  await expect(kit.or(withoutPasskey)).toBeVisible({ timeout: 30_000 });
  if (await withoutPasskey.isVisible()) {
    await withoutPasskey.click();
  }
  await saveKitAndContinue(source);
  await expect(source).toHaveURL(/\/espace$/, { timeout: 30_000 });

  // Nouvel appareil : connecté, sans clés.
  const other = await openOtherDevice(browser, baseURL);
  expect(await attemptSignIn(other.page, email, TEST_PASSWORD)).toBeNull();
  await expect(
    other.page.getByRole('button', { name: 'Utiliser un appareil déjà connecté' }),
  ).toBeVisible({ timeout: 30_000 });

  return {
    email,
    source,
    target: other.page,
    video,
    close: async () => {
      await other.context.close();
      await camera.close();
    },
  };
}

/**
 * Affiche le QR code sur la cible, le fait filmer par la caméra de la
 * source, et lance le scan.
 *
 * @param devices - Les deux appareils.
 */
async function scanTargetQr(devices: TwoDevices): Promise<void> {
  const { source, target, video } = devices;
  await target.getByRole('button', { name: 'Utiliser un appareil déjà connecté' }).click();
  const qr = target.getByRole('img', { name: 'QR code à scanner avec votre autre appareil' });
  await expect(qr).toBeVisible({ timeout: 30_000 });
  const text = await qr.getAttribute('data-qr-text');
  expect(text).toMatch(/^LUEUR-T1:/);
  await writeQrVideo(video, deviceTransferQrMatrix(text ?? ''));

  await source.goto('/reglages/appareils');
  await source.getByRole('button', { name: 'Scanner le QR code du nouvel appareil' }).click();
}

test.describe('ajout d’un appareil par QR code (ADR 0047)', () => {
  test('même code sur les deux écrans, aucune remise avant la confirmation sur le nouvel appareil, puis clés reçues', async ({
    playwright,
    browser,
    baseURL,
  }) => {
    test.slow();
    const devices = await twoDevices(playwright, browser, baseURL, 'transfert');
    const { email, source, target } = devices;
    try {
      await scanTargetQr(devices);

      // Assert : avertissement explicite et même code des deux côtés.
      await expect(source.getByText('un accès complet à votre compte')).toBeVisible({
        timeout: 30_000,
      });
      const sourceCode = source.getByTestId('device-transfer-code');
      const targetCode = target.getByTestId('device-transfer-code');
      await expect(targetCode).toBeVisible({ timeout: 15_000 });
      const code = (await sourceCode.textContent()) ?? '';
      expect(code).toMatch(/^\d{3} \d{3}$/);
      await expect(targetCode).toHaveText(code);

      // Act : la source confirme et dépose l'enveloppe ; la cible, non.
      await source.getByRole('button', { name: 'Les codes sont identiques' }).click();
      await expect(source.getByText('Clés envoyées.')).toBeVisible({ timeout: 15_000 });
      // Plusieurs tours d'interrogation de la cible (toutes les 2 s).
      await target.waitForTimeout(6000);

      // Assert (relecture PR A, B1) : rien n'est remis tant que la cible n'a
      // pas confirmé : elle compare toujours, et aucun email de remise.
      await expect(target.getByRole('button', { name: 'Les codes sont identiques' })).toBeVisible();
      expect(await countEmailsWithSubject(email, NEW_DEVICE_SUBJECT)).toBe(0);

      // Act : la cible confirme.
      await target.getByRole('button', { name: 'Les codes sont identiques' }).click();

      // Assert : clés reçues, appareil vérifié, espace ouvert ; un email.
      await expect(target).toHaveURL(/\/espace$/, { timeout: 30_000 });
      await expect
        .poll(() => countEmailsWithSubject(email, NEW_DEVICE_SUBJECT), { timeout: 15_000 })
        .toBe(1);
    } finally {
      await devices.close();
    }
  });

  test('« Les codes sont différents » sur le nouvel appareil annule : rien n’est remis', async ({
    playwright,
    browser,
    baseURL,
  }) => {
    test.slow();
    const devices = await twoDevices(playwright, browser, baseURL, 'transfert-refus');
    const { email, source, target } = devices;
    try {
      await scanTargetQr(devices);
      await expect(target.getByTestId('device-transfer-code')).toBeVisible({ timeout: 30_000 });
      await expect(source.getByTestId('device-transfer-code')).toBeVisible();

      // Act : la cible refuse, puis la source tente de déposer.
      await target.getByRole('button', { name: 'Les codes sont différents' }).click();
      await expect(target.getByText('Transfert annulé')).toBeVisible();
      await source.getByRole('button', { name: 'Les codes sont identiques' }).click();

      // Assert : le transfert n'existe plus ; aucune remise, aucun email ;
      // la cible n'a pas de clés (toujours hors de l'espace).
      await expect(source.getByText('n’est plus valable')).toBeVisible({ timeout: 15_000 });
      expect(await countEmailsWithSubject(email, NEW_DEVICE_SUBJECT)).toBe(0);
      await expect(target).not.toHaveURL(/\/espace$/);
    } finally {
      await devices.close();
    }
  });
});
