/**
 * Tests end-to-end de l'authentification web (étape 3b), contre la pile
 * Supabase locale et le build de production.
 *
 * Couvre : inscription et confirmation par email, choix du pseudo,
 * connexion, absence d'énumération, mot de passe fuité, lien magique,
 * réinitialisation du mot de passe, déconnexion, pages réservées,
 * redirection ouverte, enveloppes RPC fermées à anon, et le claim `amr` qui
 * ne rajeunit pas au renouvellement du jeton (ADR 0008, « À faire en 3b »).
 *
 * Chaque test se présente avec une IP distincte (`X-Forwarded-For`, le
 * serveur de test faisant confiance au proxy) pour ne pas partager les
 * compteurs de tentatives par IP avec les autres tests.
 */
import { expect, test, type BrowserContext, type Page } from '@playwright/test';

import {
  countEmails,
  decodeJwtPayload,
  newTestEmail,
  PWNED_PASSWORD,
  randomSuffix,
  readSessionTokens,
  SUPABASE_URL,
  TEST_PASSWORD,
  waitForEmailLink,
} from './support/local-stack';
import { localSupabaseEnvironment } from '../scripts/local-supabase-config.mjs';
import { setUpKeys } from './support/auth-flows';

/** Clé anon de la pile locale (publique, identique sur tous les postes). */
const ANON_KEY =
  localSupabaseEnvironment({ siteUrl: 'http://127.0.0.1' })['SUPABASE_ANON_KEY'] ?? '';

/** Compteur d'IP de test (198.18.0.0/15 : plage réservée aux tests). */
let ipCounter = 0;

/**
 * Donne au contexte une IP de test unique.
 *
 * @param context - Contexte Playwright.
 */
async function useUniqueIp(context: BrowserContext): Promise<void> {
  ipCounter += 1;
  const suffix = `${String(process.pid % 250)}.${String(ipCounter % 250)}`;
  await context.setExtraHTTPHeaders({ 'x-forwarded-for': `198.18.${suffix}` });
}

/**
 * Inscrit un compte puis ouvre le lien de confirmation dans le même navigateur.
 *
 * @param page - Page Playwright.
 * @param email - Adresse du compte.
 */
async function signUpAndConfirm(page: Page, email: string): Promise<void> {
  const requestedAt = new Date(Date.now() - 1000);
  await page.goto('/inscription');
  await page.getByLabel('Adresse email').fill(email);
  await page.getByLabel('Mot de passe').fill(TEST_PASSWORD);
  await page.getByRole('button', { name: 'Créer mon compte' }).click();
  await expect(page.getByRole('main').getByRole('status')).toContainText('email de confirmation');
  await page.goto(await waitForEmailLink(email, { after: requestedAt }));
  await expect(page).toHaveURL(/\/bienvenue$/);
}

/**
 * Choisit un pseudo unique et arrive dans l'espace.
 *
 * @param page - Page Playwright (sur /bienvenue).
 * @returns Le pseudo choisi.
 */
async function choosePseudo(page: Page): Promise<string> {
  const pseudo = `e2e-${Date.now().toString(36)}${randomSuffix()}`.slice(0, 30);
  await page.getByLabel('Pseudo').fill(pseudo);
  await page.getByRole('button', { name: 'Valider' }).click();
  await setUpKeys(page);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(`Bonjour ${pseudo}`);
  return pseudo;
}

/**
 * Connexion par mot de passe depuis la page de connexion.
 *
 * @param page - Page Playwright.
 * @param email - Adresse.
 * @param password - Mot de passe.
 */
async function signInWithPassword(page: Page, email: string, password: string): Promise<void> {
  await page.goto('/connexion');
  await page.getByLabel('Adresse email').fill(email);
  await page.getByLabel('Mot de passe').fill(password);
  await page.getByRole('button', { name: 'Se connecter' }).click();
}

test.beforeEach(async ({ context }) => {
  await useUniqueIp(context);
});

test('inscription, confirmation, pseudo, déconnexion puis reconnexion', async ({
  page,
  context,
}) => {
  const email = newTestEmail('parcours');
  await signUpAndConfirm(page, email);
  await choosePseudo(page);

  // Session dans des cookies httpOnly : illisibles par le JavaScript de la page.
  const sessionCookies = (await context.cookies()).filter((cookie) =>
    /^__Host-lueur-session(\.\d+)?$/.test(cookie.name),
  );
  expect(sessionCookies.length).toBeGreaterThan(0);
  for (const cookie of sessionCookies) {
    expect(cookie.httpOnly).toBe(true);
    expect(cookie.secure).toBe(true);
  }
  expect(await page.evaluate(() => document.cookie)).not.toContain('lueur-session');

  await page.getByRole('button', { name: 'Se déconnecter' }).click();
  await expect(page).toHaveURL(/\/connexion$/);
  await page.goto('/espace');
  await expect(page).toHaveURL(/\/connexion$/);

  await signInWithPassword(page, email, TEST_PASSWORD);
  await expect(page).toHaveURL(/\/espace$/);

  // Cookie d'appareil connu posé après la connexion réussie.
  const deviceCookie = (await context.cookies()).find(
    (cookie) => cookie.name === '__Host-lueur-device',
  );
  expect(deviceCookie?.httpOnly).toBe(true);
  expect(deviceCookie?.sameSite).toBe('Strict');
});

test('connexion refusée : même message pour un email inconnu et un mauvais mot de passe', async ({
  page,
}) => {
  const email = newTestEmail('enum');
  await signUpAndConfirm(page, email);
  await choosePseudo(page);
  await page.getByRole('button', { name: 'Se déconnecter' }).click();

  await signInWithPassword(page, email, 'mauvais mot de passe très long');
  const wrongPassword = await page.getByRole('main').getByRole('alert').textContent();

  await signInWithPassword(page, newTestEmail('inconnu'), 'mauvais mot de passe très long');
  const unknownEmail = await page.getByRole('main').getByRole('alert').textContent();

  expect(wrongPassword).toBe(unknownEmail);
  expect(wrongPassword).toContain('Email ou mot de passe incorrect');
});

test('inscription : même réponse pour une adresse déjà inscrite', async ({ page }) => {
  const email = newTestEmail('doublon');
  await signUpAndConfirm(page, email);

  await page.goto('/inscription');
  await page.getByLabel('Adresse email').fill(email);
  await page.getByLabel('Mot de passe').fill(TEST_PASSWORD);
  await page.getByRole('button', { name: 'Créer mon compte' }).click();
  await expect(page.getByRole('main').getByRole('status')).toContainText('email de confirmation');
});

test('inscription : un mot de passe présent dans une fuite connue est refusé', async ({ page }) => {
  await page.goto('/inscription');
  await page.getByLabel('Adresse email').fill(newTestEmail('fuite'));
  await page.getByLabel('Mot de passe').fill(PWNED_PASSWORD);
  await page.getByRole('button', { name: 'Créer mon compte' }).click();
  await expect(page.getByRole('main').getByRole('alert')).toContainText('fuite de données connue');
});

test('lien magique : connexion pour un compte existant, réponse identique sinon', async ({
  page,
  context,
}) => {
  const email = newTestEmail('magique');
  await signUpAndConfirm(page, email);
  await choosePseudo(page);
  await page.getByRole('button', { name: 'Se déconnecter' }).click();

  const unknown = newTestEmail('magique-inconnu');
  await page.goto('/connexion/lien');
  await page.getByLabel('Adresse email').fill(unknown);
  await page.getByRole('button', { name: 'Envoyer le lien' }).click();
  const unknownMessage = await page.getByRole('main').getByRole('status').textContent();
  expect(await countEmails(unknown)).toBe(0);

  const requestedAt = new Date(Date.now() - 1000);
  await page.goto('/connexion/lien');
  await page.getByLabel('Adresse email').fill(email);
  await page.getByRole('button', { name: 'Envoyer le lien' }).click();
  await expect(page.getByRole('main').getByRole('status')).toHaveText(unknownMessage ?? '');

  await page.goto(await waitForEmailLink(email, { after: requestedAt }));
  await expect(page).toHaveURL(/\/espace$/);
  const tokens = await readSessionTokens(context);
  const methods = (decodeJwtPayload(tokens?.accessToken ?? '')['amr'] ?? []) as {
    method: string;
  }[];
  // GoTrue nomme « magiclink » la connexion par lien magique (flux PKCE) :
  // méthode de premier facteur reconnue par private.request_is_recently_authenticated.
  expect(methods.map((entry) => entry.method)).toContain('magiclink');
});

test('réinitialisation : nouveau mot de passe, puis connexion avec lui', async ({ page }) => {
  const email = newTestEmail('reinit');
  await signUpAndConfirm(page, email);
  await choosePseudo(page);
  await page.getByRole('button', { name: 'Se déconnecter' }).click();

  const requestedAt = new Date(Date.now() - 1000);
  await page.goto('/mot-de-passe/oubli');
  await page.getByLabel('Adresse email').fill(email);
  await page.getByRole('button', { name: 'Envoyer le lien' }).click();
  await expect(page.getByRole('main').getByRole('status')).toBeVisible();

  await page.goto(await waitForEmailLink(email, { after: requestedAt }));
  await expect(page).toHaveURL(/\/mot-de-passe\/nouveau$/);
  const newPassword = 'un tout nouveau mot de passe e2e';
  await page.getByLabel('Nouveau mot de passe').fill(newPassword);
  await page.getByLabel('Confirmer le mot de passe').fill(newPassword);
  await page.getByRole('button', { name: 'Enregistrer' }).click();
  await expect(page.getByRole('main').getByRole('status')).toContainText(
    'mot de passe a été changé',
  );

  await page.goto('/espace');
  await page.getByRole('button', { name: 'Se déconnecter' }).click();
  await signInWithPassword(page, email, TEST_PASSWORD);
  await expect(page.getByRole('main').getByRole('alert')).toContainText(
    'Email ou mot de passe incorrect',
  );
  await signInWithPassword(page, email, newPassword);
  await expect(page).toHaveURL(/\/espace$/);
});

test('nouveau mot de passe refusé sans lien de réinitialisation', async ({ page }) => {
  const email = newTestEmail('sans-lien');
  await signUpAndConfirm(page, email);
  await choosePseudo(page);
  await page.goto('/mot-de-passe/nouveau');
  await page.getByLabel('Nouveau mot de passe').fill('un autre mot de passe assez long');
  await page.getByLabel('Confirmer le mot de passe').fill('un autre mot de passe assez long');
  await page.getByRole('button', { name: 'Enregistrer' }).click();
  await expect(page.getByRole('main').getByRole('alert')).toContainText(
    'lien de réinitialisation a expiré',
  );
});

test('pages réservées : redirection vers la connexion sans session', async ({ page }) => {
  for (const path of ['/espace', '/bienvenue']) {
    await page.goto(path);
    await expect(page).toHaveURL(/\/connexion$/);
  }
});

test('retour de lien : aucune redirection ouverte, lien invalide refusé', async ({ page }) => {
  await page.goto('/auth/callback?code=faux&next=https://exemple.invalid/');
  await expect(page).toHaveURL(/\/connexion\?erreur=lien$/);
  await expect(page.getByRole('main').getByRole('alert')).toContainText('n’est plus valable');
});

test('enveloppes RPC service_role : refusées avec la clé anon', async ({ request }) => {
  for (const fn of ['record_auth_attempt', 'record_auth_event', 'set_pseudo']) {
    const response = await request.post(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
      headers: { apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}` },
      data: {},
    });
    expect(response.ok()).toBe(false);
  }
});

test('renouvellement du jeton : le claim amr garde la date de la connexion', async ({
  page,
  context,
}) => {
  const email = newTestEmail('amr');
  await signUpAndConfirm(page, email);
  await choosePseudo(page);
  await page.getByRole('button', { name: 'Se déconnecter' }).click();
  await signInWithPassword(page, email, TEST_PASSWORD);
  await expect(page).toHaveURL(/\/espace$/);

  const tokens = await readSessionTokens(context);
  expect(tokens).not.toBeNull();
  const before = decodeJwtPayload(tokens?.accessToken ?? '')['amr'] as {
    method: string;
    timestamp: number;
  }[];
  const passwordAt = before.find((entry) => entry.method === 'password')?.timestamp;
  expect(passwordAt).toBeDefined();

  // Attendre que l'horloge avance, puis renouveler directement auprès de GoTrue.
  await new Promise((resolve) => setTimeout(resolve, 2000));
  const refreshed = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
    method: 'POST',
    headers: { apikey: ANON_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ refresh_token: tokens?.refreshToken }),
  });
  expect(refreshed.ok).toBe(true);
  const { access_token: renewed } = (await refreshed.json()) as { access_token: string };
  const after = decodeJwtPayload(renewed)['amr'] as { method: string; timestamp: number }[];
  expect(after.find((entry) => entry.method === 'password')?.timestamp).toBe(passwordAt);
  expect(decodeJwtPayload(renewed)['iat']).not.toBe(
    decodeJwtPayload(tokens?.accessToken ?? '')['iat'],
  );
});
