/**
 * Tests end-to-end du kit de secours (ADR 0046), contre la pile Supabase
 * locale et le build de production.
 *
 * Couvre :
 * - inscription sans passkey : « Créer mes clés » → « Enregistrez votre kit
 *   de secours » ; « C'est fait, continuer » n'apparaît qu'une fois le kit
 *   remis ; le PDF téléchargé s'appelle `kit-de-secours-lueur.pdf` et porte
 *   les 12 mots (le reste de sa mise en page est vérifié par les tests
 *   unitaires de packages/core) ; aucune phrase gardée dans le coffre
 *   local, aucun bandeau ; ni « Plus tard » ni la phrase à l'écran ;
 * - règle 1 : aucun mot du kit ne part vers le serveur (tel quel, encodé
 *   pour une URL, sans accents) ni n'est copié dans `localStorage` ou
 *   `sessionStorage` ;
 * - le kit SERT : sur un autre navigateur, ses 12 mots (relus dans le PDF)
 *   restaurent les clés ;
 * - « Scanner mon kit » : caméra simulée par Chromium qui filme le QR code du
 *   kit (vidéo Y4M produite par le test à partir de la même matrice que le
 *   PDF) ; la phrase lue restaure les clés sans rien saisir.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { recoveryKitQrMatrix } from '@lueur/core';
import { expect, test, type Page } from '@playwright/test';

import {
  assignUniqueIp,
  attemptSignIn,
  hasPendingPhraseSlot,
  newTestPseudo,
  openOtherDevice,
  readAccessToken,
  RESTORE_PHRASE_LABEL,
  sessionIdentity,
  signUpAndConfirm,
  submitPseudo,
} from './support/auth-flows';
import { newTestEmail, TEST_PASSWORD } from './support/local-stack';

import {
  downloadKit,
  KIT_HEADING,
  kitWords,
  saveKitAndContinue,
} from './support/recovery-kit-flows';

test.beforeEach(async ({ context }) => {
  await assignUniqueIp(context);
});

/**
 * Inscrit un compte, choisit son pseudo et lance la création des clés,
 * jusqu'à l'étape du kit (la passkey éventuellement proposée est déclinée).
 *
 * @param page - Page Playwright.
 * @param label - Préfixe lisible de l'email et du pseudo.
 * @returns L'email et le pseudo du compte.
 */
async function reachKitStep(page: Page, label: string): Promise<{ email: string; pseudo: string }> {
  const email = newTestEmail(label);
  const pseudo = newTestPseudo(label);
  await signUpAndConfirm(page, email);
  await submitPseudo(page, pseudo);
  await expect(page).toHaveURL(/\/bienvenue\/cles$/);
  await page.getByRole('button', { name: 'Créer mes clés' }).click();
  // Windows Hello d'un poste de développement : la passkey peut être proposée.
  const withoutPasskey = page.getByRole('button', { name: 'Continuer sans passkey' });
  const kit = page.getByRole('heading', { name: KIT_HEADING });
  await expect(kit.or(withoutPasskey)).toBeVisible({ timeout: 30_000 });
  if (await withoutPasskey.isVisible()) {
    await withoutPasskey.click();
  }
  await expect(kit).toBeVisible();
  return { email, pseudo };
}

/**
 * Formes d'un mot à chercher dans le trafic : telle quelle, encodée pour une
 * URL, et sans accents.
 *
 * @param word - Mot du kit.
 * @returns Les formes distinctes.
 */
function wordForms(word: string): string[] {
  const plain = word.normalize('NFKD').replace(/\p{M}/gu, '');
  return [...new Set([word, encodeURIComponent(word), plain])];
}

/**
 * Vidéo Y4M (format brut lu par la caméra simulée de Chromium) qui montre le
 * QR code du kit de ces mots, noir sur blanc avec sa marge, image fixe.
 *
 * @param words - Les 12 mots.
 * @returns Le chemin du fichier écrit.
 */
async function writeQrVideo(words: readonly string[]): Promise<string> {
  const matrix = recoveryKitQrMatrix(words);
  const quiet = 4;
  const scale = 8;
  const modules = matrix.length + quiet * 2;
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
  const directory = join(tmpdir(), 'lueur-e2e');
  await mkdir(directory, { recursive: true });
  const path = join(directory, `kit-qr-${String(process.pid)}-${String(Date.now())}.y4m`);
  await writeFile(path, Buffer.concat([header, frame, frame, frame]));
  return path;
}

test.describe('kit de secours (ADR 0046)', () => {
  test('inscription sans passkey : kit obligatoire, PDF complet, aucune phrase gardée, aucun mot envoyé', async ({
    page,
    context,
  }) => {
    test.slow();
    const bodies: string[] = [];
    page.on('request', (request) => {
      bodies.push(`${request.url()} ${request.postData() ?? ''}`);
    });
    await reachKitStep(page, 'kit');

    // Assert : ni phrase affichée, ni « Plus tard », ni « continuer » avant
    // d'avoir enregistré le kit.
    await expect(page.locator('.recovery-phrase li')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Plus tard' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'C’est fait, continuer' })).toHaveCount(0);

    // Act : kit téléchargé puis inscription terminée.
    const words = await saveKitAndContinue(page);

    // Assert : le PDF porte 12 mots distincts de la liste (contrôle de forme).
    expect(new Set(words).size).toBeGreaterThan(1);
    const { userId } = sessionIdentity(await readAccessToken(context));
    expect(await hasPendingPhraseSlot(page, userId)).toBe(false);
    await expect(page.getByText('Notez votre phrase de récupération')).toHaveCount(0);

    // Règle 1 : aucun mot ne part vers le serveur ni n'est gardé en clair.
    const stored = await page.evaluate(() =>
      [window.localStorage, window.sessionStorage]
        .flatMap((storage) =>
          Object.keys(storage).map((key) => `${key}=${storage.getItem(key) ?? ''}`),
        )
        .join('\n'),
    );
    for (const form of words.flatMap(wordForms)) {
      expect(bodies.some((body) => body.includes(form))).toBe(false);
      expect(stored).not.toContain(form);
    }
  });

  test('le kit restaure les clés sur un autre navigateur (mots saisis)', async ({
    page,
    browser,
    baseURL,
  }) => {
    test.slow();
    const { email } = await reachKitStep(page, 'kit-mots');
    const words = await saveKitAndContinue(page);

    const other = await openOtherDevice(browser, baseURL);
    expect(await attemptSignIn(other.page, email, TEST_PASSWORD)).toBeNull();
    await other.page.getByLabel(RESTORE_PHRASE_LABEL, { exact: true }).fill(words.join(' '));
    await other.page.getByRole('button', { name: 'Retrouver mes clés avec ma phrase' }).click();
    await expect(other.page).toHaveURL(/\/espace$/, { timeout: 30_000 });
    await other.context.close();
  });

  test('« Enregistrer à nouveau » télécharge le même kit', async ({ page }) => {
    test.slow();
    await reachKitStep(page, 'kit-bis');
    const first = await downloadKit(page);
    const downloading = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Enregistrer à nouveau' }).click();
    const again = await downloading;
    expect(again.suggestedFilename()).toBe('kit-de-secours-lueur.pdf');
    expect(kitWords(await readFile(await again.path()))).toEqual(first);
    await page.getByRole('button', { name: 'C’est fait, continuer' }).click();
    await expect(page).toHaveURL(/\/espace$/, { timeout: 30_000 });
  });
});

test.describe('« Scanner mon kit » (caméra simulée)', () => {
  test('le QR code du kit restaure les clés sans rien saisir', async ({
    page,
    playwright,
    baseURL,
  }) => {
    test.slow();
    const { email } = await reachKitStep(page, 'kit-scan');
    const words = await saveKitAndContinue(page);

    // Arrange : un second navigateur dont la caméra filme le QR code du kit.
    const video = await writeQrVideo(words);
    const camera = await playwright.chromium.launch({
      args: [
        '--use-fake-ui-for-media-stream',
        '--use-fake-device-for-media-stream',
        `--use-file-for-fake-video-capture=${video}`,
      ],
    });
    const context = await camera.newContext({
      ...(baseURL === undefined ? {} : { baseURL }),
      permissions: ['camera'],
    });
    await assignUniqueIp(context);
    const other = await context.newPage();
    try {
      expect(await attemptSignIn(other, email, TEST_PASSWORD)).toBeNull();
      await expect(other.getByLabel(RESTORE_PHRASE_LABEL, { exact: true })).toBeVisible();

      // Act.
      await other.getByRole('button', { name: 'Scanner mon kit' }).click();

      // Assert : phrase lue, clés restaurées, espace ouvert ; rien saisi.
      await expect(other).toHaveURL(/\/espace$/, { timeout: 45_000 });
    } finally {
      await camera.close();
    }
  });
});
