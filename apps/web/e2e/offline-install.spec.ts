/**
 * E2e du service worker de navigation et de l'installation (ADR 0029).
 *
 * - Hors ligne : une fois `/sw.js` actif, un chargement de page sans réseau
 *   affiche la page « Pas de connexion » (503, CSP propre, aucun script),
 *   puis « Réessayer » recharge la page une fois le réseau revenu.
 * - Rien n'est mis en cache : aucune entrée dans `caches`.
 * - Installation : la ligne « Installer l'application » des réglages ouvre
 *   la fenêtre du système quand le navigateur a fourni l'événement
 *   `beforeinstallprompt` (simulé ici : Chromium sans interface ne le
 *   déclenche pas), et donne les consignes sinon.
 */
import { expect, test, type Page } from '@playwright/test';

import {
  assignUniqueIp,
  choosePseudo,
  newTestPseudo,
  setUpKeys,
  signUpAndConfirm,
  submitPseudo,
} from './support/auth-flows';
import { newTestEmail } from './support/local-stack';

/** Autre origine (bouchon HIBP des e2e) : un « site tiers » pour le CSRF. */
const OTHER_ORIGIN = 'http://127.0.0.1:3199';
/** Page des réglages de sécurité. */
const SECURITY_PAGE = '/reglages/securite';
/** Bouton d'une action serveur envoyée par un vrai formulaire. */
const SIGN_OUT_EVERYWHERE = 'Déconnecter tous mes appareils';

// Les e2e bloquent les service workers par défaut (playwright.config.ts) :
// ce fichier teste justement le nôtre.
test.use({ serviceWorkers: 'allow' });

/**
 * Attend que `/sw.js` contrôle la page (premier chargement : il s'installe,
 * puis prend la main par `clients.claim`).
 *
 * @param page - Page Playwright.
 */
async function waitForServiceWorkerControl(page: Page): Promise<void> {
  await page.waitForFunction(async () => {
    await navigator.serviceWorker.ready;
    return navigator.serviceWorker.controller !== null;
  });
}

test('sans réseau, un chargement de page affiche « Pas de connexion », sans rien en cache', async ({
  page,
  context,
}) => {
  // Arrange : première visite en ligne, service worker actif.
  await page.goto('/');
  await waitForServiceWorkerControl(page);

  // Act : réseau coupé, nouvelle page.
  await context.setOffline(true);
  const response = await page.goto('/connexion');

  // Assert : page hors ligne, 503, CSP sans script ni ressource externe.
  expect(response?.status()).toBe(503);
  await expect(page.getByRole('heading', { level: 1, name: 'Pas de connexion' })).toBeVisible();
  const csp = response?.headers()['content-security-policy'] ?? '';
  expect(csp).toContain("default-src 'none'");
  expect(csp).not.toContain('script-src');
  expect(response?.headers()['cache-control']).toBe('no-store');
  expect(await page.locator('script').count()).toBe(0);
  // Aucune mise en cache (ADR 0029, D2).
  expect(await page.evaluate(async () => (await caches.keys()).length)).toBe(0);

  // Act : réseau revenu, « Réessayer ».
  await context.setOffline(false);
  await page.getByRole('link', { name: 'Réessayer' }).click();

  // Assert : la vraie page revient, à la même adresse.
  await expect(page).toHaveURL(/\/connexion$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Se connecter' })).toBeVisible();
});

test('une erreur du serveur reste une erreur du serveur, pas la page hors ligne', async ({
  page,
}) => {
  // Arrange
  await page.goto('/');
  await waitForServiceWorkerControl(page);

  // Act : adresse inconnue, réseau disponible.
  const response = await page.goto('/adresse-qui-n-existe-pas');

  // Assert : la 404 du site, transmise telle quelle.
  expect(response?.status()).toBe(404);
  await expect(page.getByText('Pas de connexion')).toHaveCount(0);
});

test.describe('contrôles inchangés avec le service worker actif (relecture 0029, N1)', () => {
  test('redirection sans session et en-têtes de sécurité transmis tels quels', async ({ page }) => {
    // Arrange
    await page.goto('/');
    await waitForServiceWorkerControl(page);

    // Act : page protégée, sans session, passée par le service worker.
    const response = await page.goto('/espace');

    // Assert : renvoi vers la connexion ; CSP à nonce du site conservée.
    await expect(page).toHaveURL(/\/connexion/);
    const csp = response?.headers()['content-security-policy'] ?? '';
    expect(csp).toMatch(/script-src[^;]*'nonce-/);
    expect(
      await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL ?? null),
    ).toMatch(/\/sw\.js$/);
  });

  test('un formulaire d’un autre site ne déclenche pas une action serveur (CSRF)', async ({
    page,
    context,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    // Arrange : compte connecté, service worker actif. « Déconnecter tous mes
    // appareils » est un vrai formulaire (action serveur envoyable sans
    // JavaScript) : ses champs cachés sont relevés sur notre page.
    await assignUniqueIp(context);
    await signUpAndConfirm(page, newTestEmail('csrf'));
    await choosePseudo(page, newTestPseudo('csrf'));
    await page.goto(SECURITY_PAGE);
    await waitForServiceWorkerControl(page);
    const hidden = await page
      .locator('form', { has: page.getByRole('button', { name: SIGN_OUT_EVERYWHERE }) })
      .evaluate((form) =>
        [...form.querySelectorAll('input[type="hidden"]')].map((input) => ({
          name: (input as HTMLInputElement).name,
          value: (input as HTMLInputElement).value,
        })),
      );
    expect(hidden.length).toBeGreaterThan(0);
    const forged = { target: `${String(baseURL)}${SECURITY_PAGE}`, fields: hidden };

    /**
     * Envoie le formulaire reconstruit depuis la page courante (navigation
     * POST, interceptée par le service worker de la destination).
     */
    const submitForged = async (): Promise<void> => {
      await page.evaluate(({ target, fields }) => {
        const form = document.createElement('form');
        form.method = 'POST';
        form.action = target;
        form.enctype = 'multipart/form-data';
        for (const field of fields) {
          const input = document.createElement('input');
          input.type = 'hidden';
          input.name = field.name;
          input.value = field.value;
          form.append(input);
        }
        document.body.append(form);
        form.submit();
      }, forged);
      await page.waitForLoadState('load');
    };

    // Act : la requête envoyée depuis une autre origine (navigation POST,
    // transmise par le service worker de notre origine).
    await page.goto(OTHER_ORIGIN).catch(() => undefined);
    const posted = page.waitForResponse((response) => response.request().method() === 'POST');
    await submitForged();

    // Assert : refusée par le serveur (contrôle d'origine des actions
    // serveur), et la session est toujours valide. Note : un envoi sans
    // JavaScript depuis notre propre origine est refusé de la même façon,
    // avec ou sans service worker (comportement antérieur à l'ADR 0029) ;
    // aucun témoin positif n'est donc possible ici.
    expect((await posted).status()).toBeGreaterThanOrEqual(400);
    // La page d'erreur peut se recharger d'elle-même : nouvel essai tant
    // qu'une navigation en interrompt une autre.
    await expect(async () => {
      await page.goto(SECURITY_PAGE);
      await expect(page).toHaveURL(new RegExp(`${SECURITY_PAGE}$`));
    }).toPass({ timeout: 15_000 });
  });
});

test.describe('installer l’application depuis les réglages', () => {
  test('bouton direct quand le navigateur le permet ; consignes sinon', async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    // Arrange : compte prêt, sur « Réglages » (/espace).
    await assignUniqueIp(context);
    await signUpAndConfirm(page, newTestEmail('install'));
    await submitPseudo(page, newTestPseudo('install'));
    await setUpKeys(page);

    // Assert (a) : sans événement d'installation (Chromium sans interface),
    // la ligne déplie les consignes du menu du navigateur.
    const install = page.getByRole('button', { name: 'Installer l’application' });
    await expect(install).toBeVisible();
    await install.click();
    await expect(page.getByText('Ouvrez le menu du navigateur')).toBeVisible();

    // Act (b) : le navigateur annonce l'installation possible (simulé).
    await page.evaluate(() => {
      const event = new Event('beforeinstallprompt', { cancelable: true });
      const calls = { prompt: 0 };
      Object.assign(window, { installCalls: calls });
      Object.assign(event, {
        prompt: () => {
          calls.prompt += 1;
          return Promise.resolve();
        },
        userChoice: Promise.resolve({ outcome: 'accepted' }),
      });
      window.dispatchEvent(event);
    });
    await install.click();

    // Assert (b) : la fenêtre du système a été demandée une fois, puis la
    // ligne disparaît (installation acceptée).
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { installCalls: { prompt: number } }).installCalls.prompt,
        ),
      )
      .toBe(1);
    await expect(install).toHaveCount(0);
  });
});
