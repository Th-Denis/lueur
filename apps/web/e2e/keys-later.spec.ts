/**
 * Tests end-to-end de la phrase de récupération notée « plus tard »
 * (ADR 0027), contre la pile Supabase locale et le build de production.
 *
 * Couvre :
 * - D1 : l'explication de la phrase précède les 12 mots ;
 * - D2 : « Plus tard » termine l'inscription sans ressaisie (même
 *   publication : une sauvegarde chiffrée, appareil vérifié) ; la phrase est
 *   gardée dans le coffre local ; le bandeau s'affiche sur l'espace, les
 *   calendriers, les reçus et les contacts ; la page « /espace/phrase » relit
 *   la MÊME phrase, refuse un mot faux, puis, après la ressaisie, efface
 *   l'emplacement : le bandeau disparaît et la page dit qu'il n'y a plus
 *   rien à noter ;
 * - règle 1 : aucun mot de la phrase ne part vers le serveur (tel quel,
 *   encodé pour une URL, ou sans accents), ni n'est copié dans
 *   `localStorage` ou `sessionStorage` (relecture ADR 0027, N5) ;
 * - l'inscription classique (ressaisie immédiate) ne laisse ni emplacement
 *   ni bandeau ;
 * - déconnexion « appareil partagé » avec une phrase non notée : mise en
 *   garde et lien pour la noter d'abord, puis, après confirmation,
 *   emplacement effacé (N1) ;
 * - gardes de « /espace/phrase » (N4) : sans session → « /connexion » ;
 *   appareil non vérifié → « /bienvenue/cles » ; étape MFA non franchie
 *   (aal1) → « /connexion/verification » ; autre compte dans le même
 *   navigateur : ni bandeau ni phrase, et l'emplacement du premier compte
 *   reste intact.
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
  typeCheckedWords,
} from './support/auth-flows';
import { newTestEmail, TEST_PASSWORD } from './support/local-stack';
import { freshTotpCode } from './support/totp';

/** Titre du bandeau de rappel. */
const REMINDER = 'Notez votre phrase de récupération';

/** Début de l'explication de la phrase (ADR 0027, D1). */
const PURPOSE = 'Ces 12 mots servent à retrouver vos clés, donc vos photos, sur un nouvel appareil';

test.beforeEach(async ({ context }) => {
  await assignUniqueIp(context);
});

/** Mise en garde de la déconnexion « appareil partagé » (N1). */
const LOSS_WARNING = 'Votre phrase de récupération n’est pas notée';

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
 * Crée les clés en choisissant « Plus tard » ; attend l'arrivée dans l'espace.
 *
 * @param page - Page Playwright (sur /bienvenue/cles).
 * @returns Les 12 mots de la phrase.
 */
async function setUpKeysLater(page: Page): Promise<string[]> {
  await page.getByRole('button', { name: 'Créer mes clés' }).click();
  const words = page.locator('.recovery-phrase li');
  await expect(words).toHaveCount(12, { timeout: 30_000 });
  const phrase = await words.allTextContents();
  await page.getByRole('button', { name: 'J’ai noté ma phrase' }).click();
  await page.getByRole('button', { name: 'Plus tard' }).click();
  await expect(page).toHaveURL(/\/espace$/, { timeout: 30_000 });
  return phrase;
}

/**
 * Formes d'un mot à chercher dans le trafic : telle quelle, encodée pour une
 * URL, et sans accents (N5).
 *
 * @param word - Mot de la phrase.
 * @returns Les formes distinctes.
 */
function wordForms(word: string): string[] {
  const plain = word.normalize('NFKD').replace(/\p{M}/gu, '');
  return [...new Set([word, encodeURIComponent(word), plain])];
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

/**
 * Lit tout le contenu de `localStorage` et `sessionStorage`.
 *
 * @param page - Page Playwright.
 * @returns Clés et valeurs, concaténées.
 */
async function webStorageDump(page: Page): Promise<string> {
  return page.evaluate(() =>
    [window.localStorage, window.sessionStorage]
      .flatMap((storage) =>
        Object.keys(storage).map((key) => `${key}=${storage.getItem(key) ?? ''}`),
      )
      .join('\n'),
  );
}

test.describe('phrase de récupération notée plus tard (ADR 0027)', () => {
  test('« Plus tard », bandeau, page de la phrase, ressaisie : emplacement effacé et bandeau retiré', async ({
    page,
    context,
  }) => {
    await reachKeySetup(page);
    // Toutes les requêtes vers le serveur (règle 1).
    const bodies: string[] = [];
    page.on('request', (request) => {
      bodies.push(`${request.url()} ${request.postData() ?? ''}`);
    });

    // Arrange : l'explication précède les mots, puis « Plus tard » à la
    // place de la ressaisie.
    await page.getByRole('button', { name: 'Créer mes clés' }).click();
    const words = page.locator('.recovery-phrase li');
    await expect(words).toHaveCount(12, { timeout: 30_000 });
    await expect(page.getByText(PURPOSE)).toBeVisible();
    const phrase = await words.allTextContents();
    await page.getByRole('button', { name: 'J’ai noté ma phrase' }).click();
    await page.getByRole('button', { name: 'Plus tard' }).click();
    await expect(page).toHaveURL(/\/espace$/, { timeout: 30_000 });
    const { userId } = sessionIdentity(await readAccessToken(context));

    // Assert : phrase gardée, bandeau sur l'espace et les pages principales.
    expect(await hasPendingPhraseSlot(page, userId)).toBe(true);
    await expect(reminder(page)).toBeVisible();
    for (const path of ['/calendriers', '/recus', '/contacts']) {
      await page.goto(path);
      await expect(reminder(page)).toBeVisible();
    }

    // Act : page de la phrase, depuis le bandeau.
    await page.goto('/espace');
    await reminder(page).getByRole('link', { name: 'Noter ma phrase maintenant' }).click();
    await expect(page).toHaveURL(/\/espace\/phrase$/);
    const shown = page.locator('.recovery-phrase li');
    await expect(shown).toHaveCount(12);
    expect(await shown.allTextContents()).toEqual(phrase);
    await expect(page.getByText(PURPOSE)).toBeVisible();
    await page.getByRole('button', { name: 'J’ai noté ma phrase' }).click();

    // Un mot faux : refusé, l'emplacement reste.
    const fields = await page.getByLabel(/^Mot n° \d+$/).all();
    expect(fields).toHaveLength(3);
    for (const field of fields) {
      await field.fill('faux');
    }
    await page.getByRole('button', { name: 'Valider' }).click();
    await expect(page.getByRole('main').getByRole('alert')).toContainText('ne correspond pas');
    expect(await hasPendingPhraseSlot(page, userId)).toBe(true);

    // Les bons mots : phrase effacée du coffre.
    await typeCheckedWords(page, phrase);
    await expect(page.getByRole('status')).toContainText('C’est noté');
    expect(await hasPendingPhraseSlot(page, userId)).toBe(false);

    // Plus de bandeau, et la page n'a plus rien à montrer.
    await page.goto('/espace');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(reminder(page)).toHaveCount(0);
    await page.goto('/espace/phrase');
    await expect(page.getByRole('status')).toContainText('Aucune phrase à noter');
    await expect(page.locator('.recovery-phrase li')).toHaveCount(0);

    // Règle 1 : aucun mot de la phrase ne part vers le serveur ni n'est
    // copié dans le stockage web.
    const stored = await webStorageDump(page);
    for (const form of phrase.flatMap(wordForms)) {
      expect(bodies.some((body) => body.includes(form))).toBe(false);
      expect(stored).not.toContain(form);
    }
  });

  test('inscription classique (ressaisie immédiate) : ni emplacement ni bandeau', async ({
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

  test('appareil partagé avec une phrase non notée : mise en garde, puis effacement confirmé', async ({
    page,
    context,
  }) => {
    await reachKeySetup(page);
    await setUpKeysLater(page);
    const { userId } = sessionIdentity(await readAccessToken(context));
    expect(await hasPendingPhraseSlot(page, userId)).toBe(true);

    // Act : « appareil partagé », première demande.
    await page.getByLabel(/Appareil partagé/).check();
    await page.getByRole('button', { name: 'Se déconnecter' }).click();

    // Assert : mise en garde, rien n'est effacé, lien pour noter d'abord.
    const warning = page.getByRole('alert').filter({ hasText: LOSS_WARNING });
    await expect(warning).toBeVisible();
    await expect(warning.getByRole('link', { name: 'La noter d’abord' })).toHaveAttribute(
      'href',
      '/espace/phrase',
    );
    await expect(page).toHaveURL(/\/espace$/);
    expect(await hasPendingPhraseSlot(page, userId)).toBe(true);

    // Confirmation explicite : coffre et phrase effacés, déconnexion.
    await warning.getByRole('button', { name: 'Effacer quand même et me déconnecter' }).click();
    await expect(page).toHaveURL(/\/connexion$/);
    expect(await hasPendingPhraseSlot(page, userId)).toBe(false);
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
    await setUpKeysLater(page);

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
    await setUpKeysLater(page);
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

  test('autre compte dans le même navigateur : ni bandeau ni phrase du premier compte', async ({
    page,
    context,
  }) => {
    // Compte A : « Plus tard », puis déconnexion simple (coffre conservé).
    await reachKeySetup(page);
    await setUpKeysLater(page);
    const first = sessionIdentity(await readAccessToken(context)).userId;
    await signOut(page);

    // Compte B, même navigateur, inscription classique.
    await reachKeySetup(page);
    await setUpKeys(page);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(reminder(page)).toHaveCount(0);
    await page.goto('/espace/phrase');
    await expect(page.getByRole('status')).toContainText('Aucune phrase à noter');
    await expect(page.locator('.recovery-phrase li')).toHaveCount(0);

    // L'emplacement de A n'a pas été touché par la visite de B.
    expect(await hasPendingPhraseSlot(page, first)).toBe(true);
  });
});
