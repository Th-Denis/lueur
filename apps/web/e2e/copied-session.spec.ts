/**
 * E2e de la session copiée sans clés (ADR 0031).
 *
 * Simule l'application installée sur iPhone : un second contexte reçoit une
 * COPIE des cookies du premier (ce que fait iOS à l'ajout sur l'écran
 * d'accueil), un coffre local vide, et l'affichage `standalone`.
 *
 * - Application installée sans clés : renvoi vers « /connexion » avec l'avis,
 *   cookies de session de l'application effacés ;
 * - la session d'origine (« Safari ») n'est PAS révoquée ;
 * - même copie dans un onglet ordinaire : aucun renvoi (cas inchangé).
 */
import { expect, test, type BrowserContext } from '@playwright/test';

import {
  assignUniqueIp,
  newTestPseudo,
  setUpKeys,
  signUpAndConfirm,
  submitPseudo,
} from './support/auth-flows';
import { newTestEmail } from './support/local-stack';

/** Préfixe des cookies de session (src/server/supabase/clients.ts). */
const SESSION_COOKIE = '__Host-lueur-session';

/**
 * Nouveau contexte avec une copie des cookies d'un autre (coffre vide).
 *
 * @param source - Contexte d'origine.
 * @param standalone - Simule l'application ouverte depuis l'écran d'accueil.
 * @returns Le contexte « copié ».
 */
async function copiedContext(source: BrowserContext, standalone: boolean): Promise<BrowserContext> {
  const browser = source.browser();
  if (browser === null) {
    throw new Error('navigateur indisponible');
  }
  const copy = await browser.newContext();
  await copy.addCookies(await source.cookies());
  if (standalone) {
    await copy.addInitScript(() => {
      const original = window.matchMedia.bind(window);
      window.matchMedia = (query: string) => {
        const list = original(query);
        if (query === '(display-mode: standalone)') {
          Object.defineProperty(list, 'matches', { value: true });
        }
        return list;
      };
    });
  }
  return copy;
}

test('l’app installée sans clés quitte la session copiée, sans déconnecter « Safari »', async ({
  page,
  context,
}) => {
  test.setTimeout(150_000);
  // Arrange : compte complet dans le contexte d'origine (« Safari »).
  await assignUniqueIp(context);
  await signUpAndConfirm(page, newTestEmail('copie'));
  await submitPseudo(page, newTestPseudo('copie'));
  await setUpKeys(page);

  // Act : l'« application installée » reçoit la copie des cookies.
  const app = await copiedContext(context, true);
  const appPage = await app.newPage();
  await appPage.goto('/espace');

  // Assert : renvoi vers la connexion avec l'avis ; plus de session dans l'app.
  await expect(appPage).toHaveURL(/\/connexion\?app=nouvel-appareil$/, { timeout: 30_000 });
  await expect(
    appPage.getByText('Connectez-vous une première fois dans l’app.', { exact: true }),
  ).toBeVisible();
  expect((await app.cookies()).some((cookie) => cookie.name.startsWith(SESSION_COOKIE))).toBe(
    false,
  );

  // Assert : la session d'origine n'est pas révoquée.
  await page.goto('/espace');
  await expect(page).toHaveURL(/\/espace$/);
  await expect(page.getByRole('heading', { level: 1, name: /^Bonjour / })).toBeVisible();
  await app.close();
});

test('dans un onglet ordinaire, la même copie ne déclenche aucun renvoi', async ({
  page,
  context,
}) => {
  test.setTimeout(150_000);
  await assignUniqueIp(context);
  await signUpAndConfirm(page, newTestEmail('onglet'));
  await submitPseudo(page, newTestPseudo('onglet'));
  await setUpKeys(page);

  const tab = await copiedContext(context, false);
  const tabPage = await tab.newPage();
  await tabPage.goto('/espace');

  // Assert : la page s'affiche (comportement d'avant l'ADR 0031).
  await expect(tabPage.getByRole('heading', { level: 1, name: /^Bonjour / })).toBeVisible();
  await tabPage.waitForLoadState('networkidle');
  await expect(tabPage).toHaveURL(/\/espace$/);
  await tab.close();
});
