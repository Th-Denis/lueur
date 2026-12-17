/**
 * Tests end-to-end de la page « /espace/phrase » et du bandeau de la phrase
 * « à noter plus tard » (ADR 0027), contre la pile Supabase locale et le
 * build de production.
 *
 * Depuis l'ADR 0046, l'inscription n'offre plus « Plus tard » : le kit de
 * secours (ou la phrase notée) est obligatoire. La page et le bandeau ne
 * servent plus qu'aux comptes créés avant, dont la phrase attend encore dans
 * le coffre local d'un appareil de l'alpha.
 *
 * Couvre :
 * - une inscription d'aujourd'hui ne laisse ni emplacement « phrase à noter »
 *   ni bandeau, et la page dit qu'il n'y a rien à noter ;
 * - gardes de « /espace/phrase » (N4) : sans session → « /connexion » ;
 *   appareil non vérifié → « /bienvenue/cles » ; étape MFA non franchie
 *   (aal1) → « /connexion/verification ».
 *
 * NON COUVERT en e2e depuis l'ADR 0046 : le bandeau, l'affichage et la
 * ressaisie de la phrase gardée, le kit proposé sur cette page et la mise en
 * garde de la déconnexion « appareil partagé ». Aucun parcours ne crée plus
 * l'emplacement, et le déposer à la main dans le coffre demanderait de la
 * cryptographie dans les tests, interdite hors de packages/crypto (règle 2,
 * contrôlée par le lint). Le coffre lui-même (écriture, relecture, effacement
 * de la phrase) reste couvert par les tests de packages/crypto ; la création
 * du kit, par ceux de packages/core et e2e/recovery-kit.spec.ts.
 */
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
  setUpKeys,
  signOut,
  signUpAndConfirm,
  submitPseudo,
} from './support/auth-flows';
import { newTestEmail, TEST_PASSWORD } from './support/local-stack';
import { freshTotpCode } from './support/totp';

/** Titre du bandeau de rappel. */
const REMINDER = 'Notez votre phrase de récupération';

test.beforeEach(async ({ context }) => {
  await assignUniqueIp(context);
});

/**
 * Inscrit un compte, choisit son pseudo et attend la page des clés.
 *
 * @param page - Page Playwright.
 * @returns L'email du compte.
 */
async function reachKeySetup(page: Page): Promise<string> {
  const email = newTestEmail('plustard');
  await signUpAndConfirm(page, email);
  await submitPseudo(page, newTestPseudo('plustard'));
  await expect(page).toHaveURL(/\/bienvenue\/cles$/);
  return email;
}

/**
 * Active la validation en deux étapes depuis les réglages (forme courte du
 * parcours vérifié en détail par mfa.spec.ts).
 *
 * @param page - Page Playwright (connexion récente par mot de passe, sans
 *   facteur, appareil vérifié).
 */
async function enableMfa(page: Page): Promise<void> {
  await page.goto('/reglages/securite');
  await page.getByRole('button', { name: 'Activer la validation en deux étapes' }).click();
  await expect(page.getByRole('img', { name: /QR code/ })).toBeVisible();
  const secret = (await page.locator('.totp-secret').textContent()) ?? '';
  await page
    .getByLabel('Code à 6 chiffres affiché par l’application')
    .fill(await freshTotpCode(secret));
  await page.getByRole('button', { name: 'Activer', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Vos codes de secours' })).toBeVisible();
}

/**
 * Bandeau de rappel de la page.
 *
 * @param page - Page Playwright.
 * @returns Le localisateur du bandeau.
 */
function reminder(page: Page): ReturnType<Page['getByRole']> {
  return page.getByRole('complementary', { name: REMINDER });
}

test.describe('phrase « à noter plus tard » (ADR 0027) depuis l’ADR 0046', () => {
  test('inscription d’aujourd’hui : ni emplacement ni bandeau, rien à noter', async ({
    page,
    context,
  }) => {
    await reachKeySetup(page);
    await setUpKeys(page);
    const { userId } = sessionIdentity(await readAccessToken(context));
    expect(await hasPendingPhraseSlot(page, userId)).toBe(false);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(reminder(page)).toHaveCount(0);
    await page.goto('/espace/phrase');
    await expect(page.getByRole('status')).toContainText('Aucune phrase à noter');
  });
});

test.describe('gardes de la page de la phrase (relecture ADR 0027, N4)', () => {
  test('sans session : renvoi vers la connexion', async ({ page }) => {
    await page.goto('/espace/phrase');
    await expect(page).toHaveURL(/\/connexion$/);
  });

  test('appareil non vérifié : renvoi vers la mise en place des clés', async ({
    page,
    browser,
    baseURL,
  }) => {
    const email = await reachKeySetup(page);
    await setUpKeys(page);

    const other = await openOtherDevice(browser, baseURL);
    expect(await attemptSignIn(other.page, email, TEST_PASSWORD)).toBeNull();
    await expect(other.page.getByLabel(RESTORE_PHRASE_LABEL, { exact: true })).toBeVisible();
    await other.page.goto('/espace/phrase');
    await expect(other.page).toHaveURL(/\/bienvenue\/cles$/);
    await expect(other.page.locator('.recovery-phrase li')).toHaveCount(0);
    await other.context.close();
  });

  test('étape MFA non franchie (aal1) : renvoi vers la vérification', async ({ page }) => {
    const email = await reachKeySetup(page);
    await setUpKeys(page);
    // Activer la MFA exige une connexion récente (session issue d'une
    // connexion par mot de passe, comme dans mfa.spec.ts).
    await signOut(page);
    expect(await attemptSignIn(page, email, TEST_PASSWORD)).toBeNull();
    await enableMfa(page);
    await page.goto('/espace');
    await signOut(page);

    // Mot de passe seul : session aal1, la page de la phrase reste fermée.
    await page.goto('/connexion');
    await page.getByLabel('Adresse email').fill(email);
    await page.getByLabel('Mot de passe').fill(TEST_PASSWORD);
    await page.getByRole('button', { name: 'Se connecter' }).click();
    await expect(page).toHaveURL(/\/connexion\/verification$/);
    await page.goto('/espace/phrase');
    await expect(page).toHaveURL(/\/connexion\/verification$/);
    await expect(page.locator('.recovery-phrase li')).toHaveCount(0);
  });
});
