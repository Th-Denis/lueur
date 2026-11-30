/**
 * Tests end-to-end de la mise en place des clés (étape 3c-1), contre la pile
 * Supabase locale et le build de production.
 *
 * Couvre :
 * - l'espace est inaccessible tant que les clés ne sont pas créées ;
 * - phrase de 12 mots, ressaisie de 3 mots : un mot faux est refusé ;
 * - publication : un seul jeu de clés publiques, sauvegarde chiffrée de
 *   169 octets, appareil vérifié ;
 * - aucune requête vers le serveur ne contient un mot de la phrase (règle 1) ;
 * - aucune violation de CSP pendant la génération (WebAssembly autorisé) ;
 * - nouvelle connexion dans le même navigateur : appareil vérifié par le
 *   coffre local, sans phrase ;
 * - autre navigateur, sans coffre : écran de restauration, espace fermé ;
 * - « appareil partagé » à la déconnexion : coffre effacé, la nouvelle
 *   connexion dans ce navigateur ne vérifie plus l'appareil seule ; traces
 *   locales du compte (épingles des clés des contacts, révisions des titres
 *   et des items, cases découvertes de l'étape 7a) effacées, celles d'un
 *   autre compte conservées (relecture 5c-1, N5).
 */
import { expect, test, type Page } from '@playwright/test';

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
import { newTestEmail, SUPABASE_URL, TEST_PASSWORD } from './support/local-stack';

/** Clé publique de la pile locale (développement). */
const ANON_KEY =
  localSupabaseEnvironment({ siteUrl: 'http://127.0.0.1' })['SUPABASE_ANON_KEY'] ?? '';

test.beforeEach(async ({ context }) => {
  await assignUniqueIp(context);
});

/**
 * Lit une table par l'API REST, au nom de la session du test.
 *
 * @param token - Jeton d'accès.
 * @param path - Chemin et requête PostgREST.
 * @returns Les lignes.
 */
async function readRows(token: string, path: string): Promise<Record<string, unknown>[]> {
  const response = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    headers: { apikey: ANON_KEY, Authorization: `Bearer ${token}` },
  });
  expect(response.ok).toBe(true);
  return (await response.json()) as Record<string, unknown>[];
}

/**
 * Inscrit un compte, choisit son pseudo et attend la page des clés.
 *
 * @param page - Page Playwright.
 * @returns L'email du compte.
 */
async function reachKeySetup(page: Page): Promise<string> {
  const email = newTestEmail('cles');
  await signUpAndConfirm(page, email);
  await submitPseudo(page, newTestPseudo('cles'));
  await expect(page).toHaveURL(/\/bienvenue\/cles$/);
  return email;
}

test.describe('mise en place des clés', () => {
  test('phrase, ressaisie, publication et appareil vérifié, sans fuite de la phrase', async ({
    page,
    context,
  }) => {
    await reachKeySetup(page);
    // L'espace reste fermé tant que les clés ne sont pas créées.
    await page.goto('/espace');
    await expect(page).toHaveURL(/\/bienvenue\/cles$/);

    // Toutes les requêtes vers le serveur, et toute violation de CSP.
    const bodies: string[] = [];
    page.on('request', (request) => {
      bodies.push(`${request.url()} ${request.postData() ?? ''}`);
    });
    const violations: string[] = [];
    page.on('console', (message) => {
      if (message.type() === 'error' && /Content Security Policy/i.test(message.text())) {
        violations.push(message.text());
      }
    });

    await page.getByRole('button', { name: 'Créer mes clés' }).click();
    const items = page.locator('.recovery-phrase li');
    await expect(items).toHaveCount(12, { timeout: 30_000 });
    const phrase = await items.allTextContents();
    await page.getByRole('button', { name: 'J’ai noté ma phrase' }).click();

    // Un mot faux : refusé, rien n'est publié.
    const fields = await page.getByLabel(/^Mot n° \d+$/).all();
    expect(fields).toHaveLength(3);
    for (const field of fields) {
      await field.fill('faux');
    }
    await page.getByRole('button', { name: 'Valider' }).click();
    await expect(page.getByRole('main').getByRole('alert')).toContainText('ne correspond pas');

    // Les bons mots (casse et espaces tolérés) : publication et vérification.
    for (const field of fields) {
      const position = Number(((await field.getAttribute('name')) ?? '').replace('word-', ''));
      await field.fill(`  ${(phrase[position] ?? '').toUpperCase()} `);
    }
    await page.getByRole('button', { name: 'Valider' }).click();
    await expect(page).toHaveURL(/\/espace$/, { timeout: 30_000 });

    // Règle 1 : aucun mot de la phrase ne part vers le serveur.
    for (const word of phrase) {
      expect(bodies.some((body) => body.includes(word))).toBe(false);
    }
    expect(violations).toEqual([]);

    // Un seul jeu de clés publiques, une sauvegarde chiffrée v1, appareil vérifié.
    const token = await readAccessToken(context);
    const keys = await readRows(token, 'user_keys?select=id,enc_public_key,sign_public_key');
    expect(keys).toHaveLength(1);
    const backups = await readRows(
      token,
      'user_key_backups?select=encrypted_private_key_backup,kdf_params',
    );
    expect(backups).toHaveLength(1);
    // bytea en hexadécimal : « \x » puis 2 caractères par octet.
    expect(String(backups[0]?.['encrypted_private_key_backup'])).toMatch(/^\\x01[0-9a-f]{336}$/);
    expect(backups[0]?.['kdf_params']).toMatchObject({
      algorithm: 'argon2id13',
      opsLimit: 3,
      memLimitBytes: 67_108_864,
    });
    const devices = await readRows(token, 'devices?select=verified_at,revoked_at');
    expect(devices.some((device) => device['verified_at'] !== null)).toBe(true);
  });

  test('nouvelle connexion dans le même navigateur : appareil vérifié par le coffre local', async ({
    page,
  }) => {
    const email = await reachKeySetup(page);
    await setUpKeys(page);
    await signOut(page);

    // Nouvelle session = nouvel appareil, vérifié sans phrase grâce au coffre.
    expect(await attemptSignIn(page, email, TEST_PASSWORD)).toBeNull();
    await expect(page).toHaveURL(/\/espace$/, { timeout: 30_000 });
  });

  test('appareil partagé : la déconnexion efface les clés et les traces locales du compte, la phrase sera redemandée', async ({
    page,
    context,
  }) => {
    const email = await reachKeySetup(page);
    await setUpKeys(page);

    // Arrange : traces locales du compte (épingles, révisions d'un titre et
    // d'un item, case découverte) et d'un autre compte du même navigateur,
    // aux clés qu'utilisent les écrans.
    const { userId } = sessionIdentity(await readAccessToken(context));
    const otherUserId = '0190f0f0-0000-7000-8000-0000000000ee';
    const calendarId = '0190f0f0-0000-7000-8000-0000000000d1';
    const contactId = '0190f0f0-0000-7000-8000-0000000000c1';
    // Depuis l'étape 7a : révision des items et cases déjà découvertes.
    const itemId = '0190f0f0-0000-7000-8000-0000000000e1';
    const own = [
      `lueur:contact-key-pins:v1:${userId}:${contactId}`,
      `lueur:calendar-title-revision:v1:${userId}:${calendarId}`,
      `lueur:item-revision:v1:${userId}:${itemId}`,
      `lueur:item-seen:v1:${userId}:${itemId}`,
    ];
    const others = [
      `lueur:contact-key-pins:v1:${otherUserId}:${contactId}`,
      `lueur:calendar-title-revision:v1:${otherUserId}:${calendarId}`,
      `lueur:item-revision:v1:${otherUserId}:${itemId}`,
      `lueur:item-seen:v1:${otherUserId}:${itemId}`,
    ];
    await page.evaluate(
      (keys) => {
        for (const key of keys) {
          window.localStorage.setItem(key, '1');
        }
      },
      [...own, ...others],
    );

    // Act
    await page.getByLabel(/Appareil partagé/).check();
    await page.getByRole('button', { name: 'Se déconnecter' }).click();
    await expect(page).toHaveURL(/\/connexion$/);

    // Assert : traces du compte effacées, celles de l'autre compte intactes.
    const remaining = await page.evaluate(() => Object.keys(window.localStorage));
    for (const key of own) {
      expect(remaining).not.toContain(key);
    }
    for (const key of others) {
      expect(remaining).toContain(key);
    }

    // Même navigateur, coffre vidé : l'appareil ne peut plus se vérifier seul.
    expect(await attemptSignIn(page, email, TEST_PASSWORD)).toBeNull();
    await expect(page.getByLabel(RESTORE_PHRASE_LABEL, { exact: true })).toBeVisible();
  });

  test('autre navigateur sans coffre : écran de restauration, espace fermé', async ({
    page,
    browser,
    baseURL,
  }) => {
    const email = await reachKeySetup(page);
    await setUpKeys(page);

    const other = await openOtherDevice(browser, baseURL);
    expect(await attemptSignIn(other.page, email, TEST_PASSWORD)).toBeNull();
    await expect(other.page.getByLabel(RESTORE_PHRASE_LABEL, { exact: true })).toBeVisible();
    await other.page.goto('/espace');
    await expect(other.page).toHaveURL(/\/bienvenue\/cles$/);
    await other.context.close();
  });
});
