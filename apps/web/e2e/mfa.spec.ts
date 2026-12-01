/**
 * Tests end-to-end de la sécurité du compte (étape 3b-2), contre la pile
 * Supabase locale (Mailpit compris) et le build de production.
 *
 * Couvre :
 * - activation de la MFA TOTP : QR code, secret, 10 codes de secours montrés
 *   une fois, alerte « MFA activée » envoyée par Supabase Auth ;
 * - étape MFA à la connexion : pages réservées inaccessibles avant le code,
 *   code faux refusé, code juste → session `aal2` (claim `amr` avec `totp`) ;
 * - code de secours : retire la MFA, prévient par email, ne sert qu'une fois ;
 * - facteur enrôlé directement auprès de Supabase Auth (hors parcours, comme
 *   le ferait une session volée) : ignoré, puis supprimé à la connexion avec
 *   un email au titulaire ;
 * - retrait de la MFA depuis les réglages ;
 * - changement du mot de passe : mot de passe actuel exigé, alerte de
 *   Supabase Auth, ancien mot de passe refusé ensuite ;
 * - déconnexion de tous les appareils : l'autre appareil perd sa session,
 *   email au titulaire.
 *
 * Chaque test a ses propres comptes et IP (198.19.0.0/16, voir auth-flows).
 */
import { expect, test, type Page } from '@playwright/test';

import { localSupabaseEnvironment } from '../scripts/local-supabase-config.mjs';
import {
  assignUniqueIp,
  attemptSignIn,
  createSignedOutAccount,
  newTestPseudo,
  openOtherDevice,
  readAccessToken,
  REJECTED_MESSAGE,
} from './support/auth-flows';
import {
  decodeJwtPayload,
  newTestEmail,
  readSessionTokens,
  SUPABASE_URL,
  TEST_PASSWORD,
  waitForEmailWithSubject,
} from './support/local-stack';
import { freshTotpCode, totpCode } from './support/totp';

/** Clé publique de la pile locale (développement). */
const ANON_KEY =
  localSupabaseEnvironment({ siteUrl: 'http://127.0.0.1' })['SUPABASE_ANON_KEY'] ?? '';

/** Format d'un code de secours affiché. */
const RECOVERY_CODE_FORMAT = /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;

test.beforeEach(async ({ context }) => {
  await assignUniqueIp(context);
});

/**
 * Crée un compte, s'y connecte et active la MFA depuis les réglages.
 *
 * @param page - Page Playwright.
 * @param label - Préfixe des identifiants du test.
 * @returns L'email, le secret TOTP et les codes de secours.
 */
async function createAccountWithMfa(
  page: Page,
  label: string,
): Promise<{ email: string; secret: string; recoveryCodes: string[] }> {
  const email = newTestEmail(label);
  await createSignedOutAccount(page, email, newTestPseudo(label));
  expect(await attemptSignIn(page, email, TEST_PASSWORD)).toBeNull();

  const startedAt = new Date(Date.now() - 1000);
  await page.goto('/reglages/securite');
  await page.getByRole('button', { name: 'Activer la validation en deux étapes' }).click();
  await expect(page.getByRole('img', { name: /QR code/ })).toBeVisible();
  // L'image doit réellement se décoder (régression : préfixe data: en double,
  // image cassée dont seul le texte de remplacement s'affichait).
  await expect
    .poll(() =>
      page
        .getByRole('img', { name: /QR code/ })
        .evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0),
    )
    .toBe(true);
  const secret = (await page.locator('.totp-secret').textContent()) ?? '';
  expect(secret).toMatch(/^[A-Z2-7]{16,}$/);

  await page
    .getByLabel('Code à 6 chiffres affiché par l’application')
    .fill(await freshTotpCode(secret));
  await page.getByRole('button', { name: 'Activer', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Vos codes de secours' })).toBeVisible();
  const recoveryCodes = await page.locator('.recovery-codes code').allTextContents();
  expect(recoveryCodes).toHaveLength(10);
  for (const code of recoveryCodes) {
    expect(code).toMatch(RECOVERY_CODE_FORMAT);
  }
  // Alerte native de Supabase Auth, sans contenu personnel.
  const alert = await waitForEmailWithSubject(email, 'validation en deux étapes activée', {
    after: startedAt,
  });
  expect(alert.text).not.toContain(email);
  return { email, secret, recoveryCodes };
}

/**
 * Se connecte par mot de passe et attend l'étape MFA.
 *
 * @param page - Page Playwright.
 * @param email - Adresse du compte.
 */
async function signInUntilMfaStep(page: Page, email: string): Promise<void> {
  await page.goto('/connexion');
  await page.getByLabel('Adresse email').fill(email);
  await page.getByLabel('Mot de passe').fill(TEST_PASSWORD);
  await page.getByRole('button', { name: 'Se connecter' }).click();
  await expect(page).toHaveURL(/\/connexion\/verification$/);
}

/**
 * Se déconnecte depuis l'espace (le bouton y figure).
 *
 * @param page - Page Playwright.
 */
async function signOutFromSpace(page: Page): Promise<void> {
  await page.goto('/espace');
  await page.getByRole('button', { name: 'Se déconnecter' }).click();
  await expect(page).toHaveURL(/\/connexion$/);
}

test.describe('validation en deux étapes', () => {
  test('activation, puis code exigé à la connexion : faux refusé, juste accepté (aal2)', async ({
    page,
    context,
  }) => {
    const { email, secret } = await createAccountWithMfa(page, 'mfa-actif');
    await signOutFromSpace(page);

    await signInUntilMfaStep(page, email);
    // Les pages réservées renvoient vers l'étape MFA tant que le code manque.
    await page.goto('/espace');
    await expect(page).toHaveURL(/\/connexion\/verification$/);
    await page.goto('/reglages/securite');
    await expect(page).toHaveURL(/\/connexion\/verification$/);

    // Code faux : refusé (le code de la fenêtre d'il y a 10 minutes).
    const stale = totpCode(secret, new Date(Date.now() - 10 * 60_000));
    await page.getByLabel('Code à 6 chiffres').fill(stale === totpCode(secret) ? '000000' : stale);
    await page.getByRole('button', { name: 'Valider' }).click();
    await expect(page.getByRole('main').getByRole('alert')).toContainText('Code incorrect');

    await page.getByLabel('Code à 6 chiffres').fill(await freshTotpCode(secret));
    await page.getByRole('button', { name: 'Valider' }).click();
    await expect(page).toHaveURL(/\/espace$/);

    const claims = decodeJwtPayload(await readAccessToken(context));
    expect(claims['aal']).toBe('aal2');
    const methods = (claims['amr'] as { method: string }[]).map((entry) => entry.method);
    expect(methods).toContain('totp');
    expect(methods).toContain('password');
  });

  test('un code TOTP déjà accepté ne sert pas une seconde fois (ASVS V2.8.4)', async ({ page }) => {
    const { email, secret } = await createAccountWithMfa(page, 'mfa-rejeu');
    await signOutFromSpace(page);
    // Code jamais présenté (différent de celui de l'activation), rejoué tel
    // quel juste après, dans sa fenêtre de validité.
    const code = await freshTotpCode(secret);
    await signInUntilMfaStep(page, email);
    await page.getByLabel('Code à 6 chiffres').fill(code);
    await page.getByRole('button', { name: 'Valider' }).click();
    await expect(page).toHaveURL(/\/espace$/);
    await signOutFromSpace(page);

    await signInUntilMfaStep(page, email);
    await page.getByLabel('Code à 6 chiffres').fill(code);
    await page.getByRole('button', { name: 'Valider' }).click();
    await expect(page.getByRole('main').getByRole('alert')).toContainText('Code incorrect');
  });

  test('code de secours : retire la MFA, prévient par email, ne sert qu’une fois', async ({
    page,
  }) => {
    const { email, recoveryCodes } = await createAccountWithMfa(page, 'mfa-secours');
    const [firstCode = ''] = recoveryCodes;
    await signOutFromSpace(page);

    await signInUntilMfaStep(page, email);
    const usedAt = new Date(Date.now() - 1000);
    // Saisie tolérante : minuscules et espaces.
    await page.getByLabel('Code de secours').fill(firstCode.toLowerCase().replaceAll('-', ' '));
    await page.getByRole('button', { name: 'Utiliser ce code de secours' }).click();
    await expect(page).toHaveURL(/\/reglages\/securite\?secours=utilise$/);
    await expect(page.getByRole('main')).toContainText('Inactive');
    const notice = await waitForEmailWithSubject(email, 'code de secours utilisé', {
      after: usedAt,
    });
    expect(notice.text).not.toContain(email);
    expect(notice.html).not.toMatch(/<a\s/i);

    // La MFA a disparu : plus d'étape MFA à la connexion suivante.
    await signOutFromSpace(page);
    expect(await attemptSignIn(page, email, TEST_PASSWORD)).toBeNull();
    await expect(page).toHaveURL(/\/espace$/);
  });

  test('code de secours inconnu ou malformé : même refus', async ({ page }) => {
    const { email } = await createAccountWithMfa(page, 'mfa-secours-faux');
    await signOutFromSpace(page);
    await signInUntilMfaStep(page, email);
    for (const attempt of ['0000-0000-0000', 'pas-un-code']) {
      await page.getByLabel('Code de secours').fill(attempt);
      await page.getByRole('button', { name: 'Utiliser ce code de secours' }).click();
      await expect(page.getByRole('main').getByRole('alert').last()).toContainText(
        'Code de secours incorrect',
      );
    }
    await expect(page).toHaveURL(/\/connexion\/verification$/);
  });

  test('retrait de la MFA depuis les réglages (session aal2 récente)', async ({ page }) => {
    const { email } = await createAccountWithMfa(page, 'mfa-retrait');
    const removedAt = new Date(Date.now() - 1000);
    await page.goto('/reglages/securite');
    await page.getByRole('button', { name: 'Retirer la validation en deux étapes' }).click();
    // La page est recalculée : le parcours d'activation réapparaît.
    await expect(
      page.getByRole('button', { name: 'Activer la validation en deux étapes' }),
    ).toBeVisible();
    await waitForEmailWithSubject(email, 'validation en deux étapes retirée', {
      after: removedAt,
    });
    await page.reload();
    await expect(page.getByRole('main')).toContainText('Inactive');
  });

  test('facteur enrôlé hors parcours (session volée) : ignoré puis supprimé à la connexion', async ({
    page,
    context,
  }) => {
    const email = newTestEmail('mfa-inconnu');
    await createSignedOutAccount(page, email, newTestPseudo('mfa-inconnu'));
    expect(await attemptSignIn(page, email, TEST_PASSWORD)).toBeNull();

    // Une session volée enrôle et vérifie son propre TOTP, directement
    // auprès de Supabase Auth, sans passer par le site.
    const accessToken = await readAccessToken(context);
    const headers = {
      apikey: ANON_KEY,
      authorization: `Bearer ${accessToken}`,
      'content-type': 'application/json',
    };
    const enrolled = (await (
      await fetch(`${SUPABASE_URL}/auth/v1/factors`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ factor_type: 'totp', friendly_name: 'intrus' }),
      })
    ).json()) as { id: string; totp: { secret: string } };
    const challenge = (await (
      await fetch(`${SUPABASE_URL}/auth/v1/factors/${enrolled.id}/challenge`, {
        method: 'POST',
        headers,
      })
    ).json()) as { id: string };
    const verify = await fetch(`${SUPABASE_URL}/auth/v1/factors/${enrolled.id}/verify`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        challenge_id: challenge.id,
        code: await freshTotpCode(enrolled.totp.secret),
      }),
    });
    expect(verify.status).toBe(200);

    // Le site ne reconnaît pas ce facteur : pas d'étape MFA exigée.
    await page.goto('/espace');
    await expect(page).toHaveURL(/\/espace$/);

    // À la connexion suivante, il est supprimé et le titulaire prévenu.
    await signOutFromSpace(page);
    const signedInAt = new Date(Date.now() - 1000);
    expect(await attemptSignIn(page, email, TEST_PASSWORD)).toBeNull();
    await expect(page).toHaveURL(/\/espace$/);
    await waitForEmailWithSubject(email, 'validation en deux étapes retirée', {
      after: signedInAt,
    });
    const factors = (await (
      await fetch(`${SUPABASE_URL}/auth/v1/user`, {
        headers: { apikey: ANON_KEY, authorization: `Bearer ${await readAccessToken(context)}` },
      })
    ).json()) as { factors?: unknown[] };
    expect(factors.factors ?? []).toHaveLength(0);
  });
});

test.describe('réglages de sécurité', () => {
  test('changement du mot de passe : actuel exigé, alerte envoyée, ancien refusé', async ({
    page,
  }) => {
    const email = newTestEmail('mdp-change');
    await createSignedOutAccount(page, email, newTestPseudo('mdp-change'));
    expect(await attemptSignIn(page, email, TEST_PASSWORD)).toBeNull();
    await page.goto('/reglages/securite');

    const newPassword = 'un autre mot de passe e2e bien long';
    await page.getByLabel('Mot de passe actuel').fill('pas le bon mot de passe du tout');
    await page.getByLabel('Nouveau mot de passe', { exact: true }).fill(newPassword);
    await page.getByLabel('Confirmer le nouveau mot de passe').fill(newPassword);
    await page.getByRole('button', { name: 'Changer le mot de passe' }).click();
    await expect(page.getByRole('main').getByRole('alert')).toContainText(
      'Mot de passe actuel incorrect',
    );

    const changedAt = new Date(Date.now() - 1000);
    await page.getByLabel('Mot de passe actuel').fill(TEST_PASSWORD);
    await page.getByLabel('Nouveau mot de passe', { exact: true }).fill(newPassword);
    await page.getByLabel('Confirmer le nouveau mot de passe').fill(newPassword);
    await page.getByRole('button', { name: 'Changer le mot de passe' }).click();
    await expect(page.getByRole('main').getByRole('status')).toContainText(
      'Votre mot de passe a été changé',
    );
    await waitForEmailWithSubject(email, 'mot de passe a été changé', { after: changedAt });

    await signOutFromSpace(page);
    expect(await attemptSignIn(page, email, TEST_PASSWORD)).toContain(REJECTED_MESSAGE);
    expect(await attemptSignIn(page, email, newPassword)).toBeNull();
  });

  test('déconnexion de tous les appareils : l’autre appareil perd sa session, email envoyé', async ({
    page,
    browser,
    baseURL,
  }) => {
    const email = newTestEmail('partout');
    await createSignedOutAccount(page, email, newTestPseudo('partout'));
    expect(await attemptSignIn(page, email, TEST_PASSWORD)).toBeNull();
    const other = await openOtherDevice(browser, baseURL);
    expect(await attemptSignIn(other.page, email, TEST_PASSWORD)).toBeNull();

    const signedOutAt = new Date(Date.now() - 1000);
    await page.goto('/reglages/securite');
    await page.getByRole('button', { name: 'Déconnecter tous mes appareils' }).click();
    await expect(page).toHaveURL(/\/connexion\?deconnexion=tous$/);
    await expect(page.getByRole('main').getByRole('status')).toContainText(
      'Tous vos appareils ont été déconnectés',
    );
    await waitForEmailWithSubject(email, 'tous vos appareils ont été déconnectés', {
      after: signedOutAt,
    });

    // L'autre appareil : son refresh token est révoqué par Supabase Auth ;
    // au renouvellement suivant, il sera renvoyé à la connexion.
    const otherTokens = await readSessionTokens(other.context);
    expect(otherTokens).not.toBeNull();
    const refresh = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
      method: 'POST',
      headers: { apikey: ANON_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ refresh_token: otherTokens?.refreshToken ?? '' }),
    });
    expect(refresh.status).toBeGreaterThanOrEqual(400);
    await other.context.close();
  });
});
