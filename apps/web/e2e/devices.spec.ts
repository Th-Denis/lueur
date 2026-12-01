/**
 * Tests end-to-end de la gestion des appareils (étape 3d, ADR 0012), contre
 * la pile Supabase locale et le build de production.
 *
 * Couvre :
 * - un compte vérifié sur deux navigateurs (le second par la phrase de
 *   récupération) : « /reglages/appareils » liste les deux, dont « (cet
 *   appareil) » ; la session ouverte par la confirmation de l'inscription
 *   n'est pas un premier facteur récent pour la base (`email/signup` hors de
 *   la liste fermée) : « Déconnecter » demande donc le mot de passe ; un mot
 *   de passe faux est refusé (« Mot de passe ou code incorrect. ») ; le bon
 *   mot de passe déconnecte l'autre appareil SANS remplacer la session
 *   courante ni créer d'appareil ; email « appareil déconnecté » reçu une
 *   fois, sans lien ; l'autre navigateur perd l'accès à la navigation
 *   suivante ;
 * - connexion par mot de passe récente (claim `amr`) : déconnexion directe,
 *   sans mot de passe demandé ;
 * - gardes : sans session → connexion ; appareil non vérifié → page des clés ;
 * - IDOR : l'action serveur rejouée par un autre compte avec l'identifiant
 *   d'un appareil de la victime n'a aucun effet (`not_found`), aucun email.
 *
 * Non couvert ici : le parcours MFA de la réauthentification (code TOTP en
 * plus du mot de passe). Il exige une session `aal2` sur un appareil vérifié
 * dont l'authentification de premier facteur a plus de 10 minutes, sans
 * moyen de vieillir `amr` en e2e ; il est couvert par les tests unitaires
 * (ordre des compteurs, anti-rejeu) et en pgTAP (027 : TOTP exigé sur la
 * session de preuve).
 */
import { expect, test, type BrowserContext, type Page, type Request } from '@playwright/test';

import { localSupabaseEnvironment } from '../scripts/local-supabase-config.mjs';
import {
  assignUniqueIp,
  attemptSignIn,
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
import {
  countEmailsWithSubject,
  decodeJwtPayload,
  newTestEmail,
  readSessionTokens,
  SUPABASE_URL,
  TEST_PASSWORD,
  waitForEmailWithSubject,
} from './support/local-stack';

/** Clé publique de la pile locale (développement). */
const ANON_KEY =
  localSupabaseEnvironment({ siteUrl: 'http://127.0.0.1' })['SUPABASE_ANON_KEY'] ?? '';

/** Sujet de l'email envoyé après la déconnexion d'un appareil. */
const DEVICE_REVOKED_SUBJECT = 'Lueur : appareil déconnecté';
/** Page des appareils. */
const DEVICES_PAGE = '/reglages/appareils';
/** Bouton de déconnexion d'un autre appareil. */
const REVOKE_BUTTON = 'Déconnecter cet appareil';
/** Méthodes `amr` reconnues comme premier facteur par la base (ADR 0008). */
const FIRST_FACTOR_METHODS = ['password', 'otp', 'magiclink', 'oauth', 'sso/saml'];

test.beforeEach(async ({ context }) => {
  await assignUniqueIp(context);
});

/** Ligne `devices` lue par l'API REST. */
interface DeviceRow {
  readonly id: string;
  readonly session_id: string | null;
  readonly revoked_at: string | null;
}

/**
 * Lit les appareils visibles par la session d'un contexte (RLS).
 *
 * @param context - Contexte Playwright.
 * @returns Les lignes visibles.
 */
async function readDevices(context: BrowserContext): Promise<DeviceRow[]> {
  const response = await fetch(`${SUPABASE_URL}/rest/v1/devices?select=id,session_id,revoked_at`, {
    headers: { apikey: ANON_KEY, Authorization: `Bearer ${await readAccessToken(context)}` },
  });
  expect(response.ok).toBe(true);
  return (await response.json()) as DeviceRow[];
}

/**
 * Appareils actifs (non révoqués, liés à une session) parmi des lignes.
 *
 * @param rows - Lignes lues.
 * @returns Les lignes actives.
 */
function active(rows: readonly DeviceRow[]): DeviceRow[] {
  return rows.filter((row) => row.revoked_at === null && row.session_id !== null);
}

/**
 * Inscrit un compte, choisit son pseudo et crée ses clés (appareil vérifié).
 *
 * @param page - Page Playwright.
 * @param label - Préfixe lisible de l'email.
 * @returns L'email et la phrase de récupération.
 */
async function createVerifiedAccount(
  page: Page,
  label: string,
): Promise<{ email: string; phrase: string[] }> {
  const email = newTestEmail(label);
  await signUpAndConfirm(page, email);
  await submitPseudo(page, newTestPseudo(label));
  await expect(page).toHaveURL(/\/bienvenue\/cles$/);
  const phrase = await setUpKeys(page);
  return { email, phrase };
}

/**
 * Connecte un second navigateur (coffre vide) et le vérifie par la phrase.
 *
 * @param page - Page du second navigateur.
 * @param email - Adresse du compte.
 * @param phrase - Phrase de récupération.
 */
async function signInAndRestore(
  page: Page,
  email: string,
  phrase: readonly string[],
): Promise<void> {
  expect(await attemptSignIn(page, email, TEST_PASSWORD)).toBeNull();
  await page.getByLabel(RESTORE_PHRASE_LABEL, { exact: true }).fill(phrase.join(' '));
  await page.getByRole('button', { name: 'Retrouver mes clés avec ma phrase' }).click();
  await expect(page).toHaveURL(/\/espace$/, { timeout: 30_000 });
}

/**
 * Vérifie qu'un navigateur déconnecté à distance a perdu l'accès : son jeton
 * d'accès, encore valable en signature (ES256, vérifié localement), ne voit
 * plus rien sous RLS ; son refresh token est refusé par GoTrue ; la page
 * réservée suivante le renvoie vers la connexion.
 *
 * Pourquoi la redirection est vérifiée : `getClaims` accepte le jeton
 * localement, puis la lecture des facteurs MFA échoue sur la session
 * supprimée ; la garde des pages vérifie alors auprès de GoTrue que la
 * session a disparu (`sessionWasRevoked`) et redirige, au lieu d'une page
 * d'erreur (défaut trouvé par les tests de l'étape 3d, corrigé).
 *
 * @param context - Contexte du navigateur déconnecté.
 * @param page - Sa page.
 */
async function expectAccessLost(context: BrowserContext, page: Page): Promise<void> {
  const tokens = await readSessionTokens(context);
  expect(tokens).not.toBeNull();
  const rows = await fetch(`${SUPABASE_URL}/rest/v1/devices?select=id`, {
    headers: { apikey: ANON_KEY, Authorization: `Bearer ${tokens?.accessToken ?? ''}` },
  });
  expect(rows.ok).toBe(true);
  expect(await rows.json()).toEqual([]);
  const refresh = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
    method: 'POST',
    headers: { apikey: ANON_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ refresh_token: tokens?.refreshToken ?? '' }),
  });
  expect(refresh.status).toBeGreaterThanOrEqual(400);
  await page.goto('/espace');
  await expect(page).toHaveURL(/\/connexion$/);
  await expect(page.getByRole('heading', { level: 1, name: /Bonjour/ })).toHaveCount(0);
}

test.describe('appareils connectés', () => {
  test('mot de passe demandé, faux refusé, juste accepté : l’autre appareil est déconnecté et le titulaire prévenu', async ({
    page,
    context,
    browser,
    baseURL,
  }) => {
    // Arrange : compte vérifié dans A (session de la confirmation d'inscription).
    const { email, phrase } = await createVerifiedAccount(page, 'appareils-mdp');
    const accessToken = await readAccessToken(context);
    const methods = ((decodeJwtPayload(accessToken)['amr'] ?? []) as { method: string }[]).map(
      (entry) => entry.method,
    );
    // Prémisse du test : la session de A n'a aucun premier facteur reconnu.
    expect(methods.some((method) => FIRST_FACTOR_METHODS.includes(method))).toBe(false);
    const sessionBefore = sessionIdentity(accessToken).sessionId;

    // Arrange : B, vérifié par la phrase de récupération.
    const other = await openOtherDevice(browser, baseURL);
    await signInAndRestore(other.page, email, phrase);
    const devicesBefore = await readDevices(context);
    expect(active(devicesBefore)).toHaveLength(2);

    // Act : liste depuis A.
    await page.goto(DEVICES_PAGE);

    // Assert : deux appareils, A signalé, un seul bouton (celui de B).
    const items = page.locator('.device-list__item');
    await expect(items).toHaveCount(2);
    await expect(items.filter({ hasText: '(cet appareil)' })).toHaveCount(1);
    await expect(page.getByRole('button', { name: REVOKE_BUTTON })).toHaveCount(1);
    // Aucun identifiant de session ni jeton dans la page (règle : rien ne sort).
    const html = await page.content();
    for (const row of devicesBefore) {
      expect(html).not.toContain(row.session_id ?? 'jamais');
    }

    // Act : déconnexion de B, refusée par la base (premier facteur absent).
    await page.getByRole('button', { name: REVOKE_BUTTON }).click();

    // Assert : mot de passe demandé.
    const passwordField = page.getByLabel('Mot de passe', { exact: true });
    await expect(passwordField).toBeVisible();

    // Act : mauvais mot de passe.
    await passwordField.fill('pas le bon mot de passe du tout');
    await page.getByRole('button', { name: 'Confirmer et déconnecter' }).click();

    // Assert : refus, B toujours actif, aucun email.
    await expect(page.getByRole('main').getByRole('alert')).toHaveText(
      'Mot de passe ou code incorrect.',
    );
    expect(active(await readDevices(context))).toHaveLength(2);
    expect(await countEmailsWithSubject(email, DEVICE_REVOKED_SUBJECT)).toBe(0);

    // Act : bon mot de passe.
    const revokedAt = new Date(Date.now() - 1000);
    await passwordField.fill(TEST_PASSWORD);
    await page.getByRole('button', { name: 'Confirmer et déconnecter' }).click();

    // Assert : déconnexion confirmée, liste mise à jour.
    await expect(page.getByRole('main').getByRole('status')).toContainText('Appareil déconnecté', {
      timeout: 15_000,
    });
    await expect(items).toHaveCount(1);
    await expect(items.first()).toContainText('(cet appareil)');

    // Assert : la session de A n'a pas été remplacée, aucun appareil créé
    // par la session de preuve (même nombre de lignes, une de moins active).
    expect(sessionIdentity(await readAccessToken(context)).sessionId).toBe(sessionBefore);
    const devicesAfter = await readDevices(context);
    expect(devicesAfter).toHaveLength(devicesBefore.length);
    expect(active(devicesAfter)).toHaveLength(1);
    expect(active(devicesAfter)[0]?.session_id).toBe(sessionBefore);

    // Assert (règle 10) : titulaire prévenu une fois, sans lien ni nom d'appareil.
    const notice = await waitForEmailWithSubject(email, DEVICE_REVOKED_SUBJECT, {
      after: revokedAt,
    });
    expect(`${notice.subject}\n${notice.text}`).not.toMatch(/https?:/i);
    expect(notice.text).not.toMatch(/chrome|firefox|windows|linux/i);
    expect(await countEmailsWithSubject(email, DEVICE_REVOKED_SUBJECT)).toBe(1);

    // Assert : B perd l'accès tout de suite.
    await expectAccessLost(other.context, other.page);
    await other.context.close();
  });

  test('connexion par mot de passe récente : déconnexion directe, sans mot de passe demandé', async ({
    page,
    context,
    browser,
    baseURL,
  }) => {
    // Arrange : compte vérifié, puis reconnexion par mot de passe dans A
    // (appareil vérifié par le coffre local, claim amr « password » frais).
    const { email, phrase } = await createVerifiedAccount(page, 'appareils-direct');
    await signOut(page);
    expect(await attemptSignIn(page, email, TEST_PASSWORD)).toBeNull();
    await expect(page).toHaveURL(/\/espace$/, { timeout: 30_000 });
    const other = await openOtherDevice(browser, baseURL);
    await signInAndRestore(other.page, email, phrase);
    const revokedAt = new Date(Date.now() - 1000);

    // Act
    await page.goto(DEVICES_PAGE);
    await page.getByRole('button', { name: REVOKE_BUTTON }).click();

    // Assert : aucun mot de passe demandé, B déconnecté, email reçu.
    await expect(page.getByRole('main').getByRole('status')).toContainText('Appareil déconnecté', {
      timeout: 15_000,
    });
    await expect(page.getByLabel('Mot de passe', { exact: true })).toHaveCount(0);
    expect(active(await readDevices(context))).toHaveLength(1);
    await waitForEmailWithSubject(email, DEVICE_REVOKED_SUBJECT, { after: revokedAt });
    await expectAccessLost(other.context, other.page);
    await other.context.close();
  });
});

test.describe('gardes de la page des appareils', () => {
  test('sans session : renvoie vers la connexion', async ({ page }) => {
    await page.goto(DEVICES_PAGE);
    await expect(page).toHaveURL(/\/connexion$/);
  });

  test('appareil non vérifié : renvoie vers la page des clés', async ({
    page,
    browser,
    baseURL,
  }) => {
    // Arrange : compte vérifié dans A ; B connecté sans saisir la phrase.
    const { email } = await createVerifiedAccount(page, 'appareils-garde');
    const other = await openOtherDevice(browser, baseURL);
    expect(await attemptSignIn(other.page, email, TEST_PASSWORD)).toBeNull();
    await expect(other.page.getByLabel(RESTORE_PHRASE_LABEL, { exact: true })).toBeVisible({
      timeout: 15_000,
    });

    // Act
    await other.page.goto(DEVICES_PAGE);

    // Assert
    await expect(other.page).toHaveURL(/\/bienvenue\/cles$/);
    await other.context.close();
  });
});

test.describe('protection IDOR de la déconnexion', () => {
  test('l’action rejouée par un autre compte avec l’appareil de la victime n’a aucun effet', async ({
    page,
    context,
    browser,
    baseURL,
  }) => {
    // Arrange : victime, appareil vérifié.
    const victim = await createVerifiedAccount(page, 'idor-victime');
    const victimSession = sessionIdentity(await readAccessToken(context)).sessionId;
    const victimDevice = (await readDevices(context)).find(
      (row) => row.session_id === victimSession,
    );
    expect(victimDevice).toBeDefined();

    // Arrange : attaquant vérifié (Y1), avec un second appareil non vérifié
    // (Y2) pour faire apparaître le bouton de déconnexion.
    const attacker = await openOtherDevice(browser, baseURL);
    const { email: attackerEmail } = await createVerifiedAccount(attacker.page, 'idor-attaquant');
    const attackerSecond = await openOtherDevice(browser, baseURL);
    expect(await attemptSignIn(attackerSecond.page, attackerEmail, TEST_PASSWORD)).toBeNull();
    const secondSession = sessionIdentity(await readAccessToken(attackerSecond.context)).sessionId;
    const secondDevice = (await readDevices(attacker.context)).find(
      (row) => row.session_id === secondSession,
    );
    expect(secondDevice).toBeDefined();

    // Arrange : capture de l'appel de l'action serveur (bloqué, sans effet).
    let captured: Request | null = null;
    await attacker.page.route(
      (url) => url.pathname === DEVICES_PAGE,
      async (route) => {
        const request = route.request();
        if (request.method() === 'POST' && (request.postData() ?? '').includes('"deviceId"')) {
          captured = request;
          await route.abort();
          return;
        }
        await route.continue();
      },
    );
    await attacker.page.goto(DEVICES_PAGE);
    await attacker.page.getByRole('button', { name: REVOKE_BUTTON }).click();
    await expect.poll(() => captured !== null, { timeout: 15_000 }).toBe(true);
    const request = captured as unknown as Request;
    const body = request.postData() ?? '';
    expect(body).toContain(secondDevice?.id ?? 'absent');
    const headers = Object.fromEntries(
      Object.entries(await request.allHeaders()).filter(([name]) =>
        ['next-action', 'next-router-state-tree', 'content-type', 'accept', 'origin'].includes(
          name.toLowerCase(),
        ),
      ),
    );
    expect(headers['next-action']).toBeTruthy();

    // Act : même action, avec l'appareil de la victime, sous la session de l'attaquant.
    const forged = await attacker.context.request.post(`${baseURL ?? ''}${DEVICES_PAGE}`, {
      headers,
      data: body.replace(secondDevice?.id ?? 'absent', victimDevice?.id ?? 'absent'),
    });

    // Assert : refus neutre, l'appareil de la victime reste actif, aucun email.
    const forgedText = await forged.text();
    expect(forgedText).toContain('"reason":"not_found"');
    expect(forgedText).not.toContain('"status":"ok"');
    const victimRow = (await readDevices(context)).find((row) => row.id === victimDevice?.id);
    expect(victimRow?.revoked_at).toBeNull();
    expect(victimRow?.session_id).toBe(victimSession);
    await page.goto('/espace');
    await expect(page).toHaveURL(/\/espace$/);

    // Témoin : la requête rejouée telle quelle atteint bien l'action (refus
    // de la base faute de premier facteur récent, ou déconnexion).
    const genuine = await attacker.context.request.post(`${baseURL ?? ''}${DEVICES_PAGE}`, {
      headers,
      data: body,
    });
    expect(await genuine.text()).toMatch(/"reason":"reauthentication_required"|"status":"ok"/);
    expect(await countEmailsWithSubject(victim.email, DEVICE_REVOKED_SUBJECT)).toBe(0);
    await attacker.context.close();
    await attackerSecond.context.close();
  });
});
