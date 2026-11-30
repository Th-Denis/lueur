/**
 * Tests end-to-end de la récupération des clés (étape 3c-2), contre la pile
 * Supabase locale et le build de production.
 *
 * Couvre :
 * - restauration sur un nouvel appareil (contexte de navigateur au coffre
 *   vide) : phrase fausse (12 mots valides de la liste, dans le mauvais
 *   ordre) refusée, bonne phrase acceptée, arrivée dans l'espace ; aucune
 *   requête du nouvel appareil ne contient un mot de la phrase (règle 1) ;
 *   sauvegarde remise UNE seule fois pour les deux essais ; email « nouvel
 *   appareil » reçu par le titulaire, sans lien (règle 10) ; coffre gardé
 *   pour la connexion suivante ;
 * - « Je n'ai jamais créé de phrase » (relecture 3c-2, N2) : texte de reprise,
 *   email « tentative de création de clés » reçu une seule fois, puis
 *   « Recevoir le lien » : lien magique reçu, qui mène à /bienvenue/reprise ;
 * - page de reprise d'une inscription : sans session → connexion ; appareil
 *   vérifié → espace ; session ouverte par lien magique alors que la fenêtre
 *   d'amorçage est encore ouverte → refus générique, aucun email
 *   « création recommencée » ;
 * - rejeu d'un défi signé d'une session dans une autre (relecture 3c-1, N7) :
 *   la réponse au défi de la session A, rejouée telle quelle avec les cookies
 *   de la session B du même compte, est refusée (`expired`) et l'appareil de
 *   B reste non vérifié ; la même requête rejouée dans A aboutit (témoin :
 *   le refus vient bien de la liaison à la session).
 *
 * Non couvert ici : le parcours complet d'une inscription abandonnée
 * (fenêtre d'une heure échue → « Recevoir le lien » → « Recommencer »). Il
 * faut vieillir `profiles.key_bootstrap_opened_at`, ancré sur la confirmation
 * de l'email, et les tests e2e n'ont aucun accès SQL à la base locale (la clé
 * service_role n'a aucun droit d'écriture sur `profiles`). Ce parcours est
 * couvert en pgTAP (021, 026) et par les tests unitaires des cas d'usage.
 */
import { expect, test, type Page, type Request } from '@playwright/test';

import { localSupabaseEnvironment } from '../scripts/local-supabase-config.mjs';
import {
  assignUniqueIp,
  attemptSignIn,
  newTestPseudo,
  openOtherDevice,
  readAccessToken,
  RESTORE_PHRASE_LABEL,
  setUpKeys,
  signOut,
  signUpAndConfirm,
  submitNewKeys,
  submitPseudo,
} from './support/auth-flows';
import {
  countEmailsWithSubject,
  newTestEmail,
  SUPABASE_URL,
  TEST_PASSWORD,
  waitForEmailLink,
  waitForEmailWithSubject,
} from './support/local-stack';

/** Clé publique de la pile locale (développement). */
const ANON_KEY =
  localSupabaseEnvironment({ siteUrl: 'http://127.0.0.1' })['SUPABASE_ANON_KEY'] ?? '';

/** Sujet de l'email envoyé avant la remise de la sauvegarde. */
const NEW_DEVICE_SUBJECT = 'Lueur : nouvel appareil';
/** Sujet de l'email envoyé après une reprise d'inscription. */
const SIGNUP_RESET_SUBJECT = 'Lueur : création de vos clés recommencée';
/** Sujet de l'email envoyé quand des clés ne sont pas reconnues (N2). */
const KEY_SET_CONFLICT_SUBJECT = 'Lueur : tentative de création de clés';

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
 * @param label - Préfixe lisible de l'email.
 * @returns L'email du compte.
 */
async function reachKeySetup(page: Page, label: string): Promise<string> {
  const email = newTestEmail(label);
  await signUpAndConfirm(page, email);
  await submitPseudo(page, newTestPseudo(label));
  await expect(page).toHaveURL(/\/bienvenue\/cles$/);
  return email;
}

/**
 * Saisit une phrase sur l'écran de restauration et l'envoie.
 *
 * @param page - Page Playwright (écran de restauration).
 * @param words - Mots à saisir, dans l'ordre.
 */
async function submitRecoveryPhrase(page: Page, words: readonly string[]): Promise<void> {
  await page.getByLabel(RESTORE_PHRASE_LABEL, { exact: true }).fill(words.join(' '));
  await page.getByRole('button', { name: 'Retrouver mes clés' }).click();
}

test.describe('restauration des clés sur un nouvel appareil', () => {
  test('phrase fausse refusée, bonne phrase acceptée, sans fuite de la phrase ni seconde remise', async ({
    page,
    browser,
    baseURL,
  }) => {
    // Arrange : compte et clés créés dans le navigateur A.
    const email = await reachKeySetup(page, 'restau');
    const phrase = await setUpKeys(page);
    // Même mots, autre ordre : 12 mots valides de la liste, mais pas la bonne phrase.
    const wrongPhrase = [...phrase.slice(1), phrase[0] ?? ''];
    expect(wrongPhrase).not.toEqual(phrase);

    // Arrange : navigateur B, coffre vide, toutes ses requêtes enregistrées.
    const other = await openOtherDevice(browser, baseURL);
    const bodies: string[] = [];
    other.page.on('request', (request) => {
      bodies.push(`${request.url()} ${request.postData() ?? ''}`);
    });
    const signedInAt = new Date(Date.now() - 1000);
    expect(await attemptSignIn(other.page, email, TEST_PASSWORD)).toBeNull();
    await expect(other.page.getByLabel(RESTORE_PHRASE_LABEL, { exact: true })).toBeVisible({
      timeout: 15_000,
    });

    // Act : phrase fausse.
    await submitRecoveryPhrase(other.page, wrongPhrase);

    // Assert : refus explicite, on reste sur l'écran de restauration.
    await expect(other.page.getByRole('main').getByRole('alert')).toContainText(
      'ne correspond pas à vos clés',
      { timeout: 30_000 },
    );
    await expect(other.page).toHaveURL(/\/bienvenue\/cles$/);

    // Act : bonne phrase (casse et espaces superflus tolérés).
    await other.page
      .getByLabel(RESTORE_PHRASE_LABEL, { exact: true })
      .fill(`  ${phrase.join('   ').toUpperCase()} `);
    await other.page.getByRole('button', { name: 'Retrouver mes clés' }).click();

    // Assert : appareil vérifié, espace ouvert.
    await expect(other.page).toHaveURL(/\/espace$/, { timeout: 30_000 });

    // Assert (règle 1) : aucun mot de la phrase n'est parti vers le serveur.
    for (const word of phrase) {
      expect(bodies.some((body) => body.toLowerCase().includes(word.toLowerCase()))).toBe(false);
    }

    // Assert : l'appareil de B est vérifié, aucun nouveau jeu de clés.
    const token = await readAccessToken(other.context);
    const devices = await readRows(token, 'devices?select=verified_at,revoked_at');
    expect(devices.filter((device) => device['verified_at'] !== null)).toHaveLength(2);
    expect(await readRows(token, 'user_keys?select=id')).toHaveLength(1);

    // Assert (choix B, règle 10) : titulaire prévenu, sans lien ni donnée.
    const notice = await waitForEmailWithSubject(email, NEW_DEVICE_SUBJECT, {
      after: signedInAt,
    });
    expect(`${notice.subject}\n${notice.text}`).not.toMatch(/https?:/i);
    // Le texte fixe peut contenir un mot de la liste (« adresse », vu en e2e) :
    // on cherche donc la phrase et toute paire de mots consécutifs, jamais un
    // mot isolé (test instable sinon). Le texte fixe est vérifié en unitaire.
    expect(notice.text).not.toContain(phrase.join(' '));
    for (let index = 0; index + 1 < phrase.length; index += 1) {
      expect(notice.text).not.toContain(`${phrase[index] ?? ''} ${phrase[index + 1] ?? ''}`);
    }
    // Sauvegarde gardée en mémoire pour le second essai : une seule remise.
    expect(await countEmailsWithSubject(email, NEW_DEVICE_SUBJECT)).toBe(1);

    // Assert : clés rangées dans le coffre de B, la phrase n'est plus demandée.
    await signOut(other.page);
    expect(await attemptSignIn(other.page, email, TEST_PASSWORD)).toBeNull();
    await expect(other.page).toHaveURL(/\/espace$/, { timeout: 30_000 });
    await other.context.close();
  });
});

test.describe('clés non reconnues sur un nouvel appareil (relecture 3c-2, N2)', () => {
  test('« Je n’ai jamais créé de phrase » : titulaire alerté une fois, puis lien de reprise reçu', async ({
    page,
    browser,
    baseURL,
  }) => {
    // Arrange : compte et clés créés dans A ; B, coffre vide, sur la restauration.
    const email = await reachKeySetup(page, 'inconnues');
    await setUpKeys(page);
    const other = await openOtherDevice(browser, baseURL);
    expect(await attemptSignIn(other.page, email, TEST_PASSWORD)).toBeNull();
    await expect(other.page.getByLabel(RESTORE_PHRASE_LABEL, { exact: true })).toBeVisible({
      timeout: 15_000,
    });
    const reportedAt = new Date(Date.now() - 1000);

    // Act : B ne reconnaît pas les clés.
    await other.page.getByRole('button', { name: 'Je n’ai jamais créé de phrase' }).click();

    // Assert : texte de reprise, alerte reçue par le titulaire, sans lien.
    await expect(other.page.getByRole('main')).toContainText(
      'Des clés ont été créées pour votre compte sans votre phrase',
    );
    const notice = await waitForEmailWithSubject(email, KEY_SET_CONFLICT_SUBJECT, {
      after: reportedAt,
    });
    expect(`${notice.subject}\n${notice.text}`).not.toMatch(/https?:/i);
    expect(await countEmailsWithSubject(email, KEY_SET_CONFLICT_SUBJECT)).toBe(1);

    // Act : demande du lien de reprise.
    const requestedAt = new Date(Date.now() - 1000);
    await other.page.getByRole('button', { name: 'Recevoir le lien' }).click();

    // Assert : confirmation, puis lien magique qui mène à la page de reprise.
    await expect(other.page.getByRole('main').getByRole('status')).toContainText(
      'Un lien vient d’être envoyé',
    );
    await other.page.goto(await waitForEmailLink(email, { after: requestedAt }));
    await expect(other.page).toHaveURL(/\/bienvenue\/reprise$/, { timeout: 15_000 });
    // Le lien de reprise n'envoie pas de seconde alerte.
    expect(await countEmailsWithSubject(email, KEY_SET_CONFLICT_SUBJECT)).toBe(1);
    await other.context.close();
  });
});

test.describe('page de reprise d’une inscription', () => {
  test('sans session : renvoie vers la connexion', async ({ page }) => {
    await page.goto('/bienvenue/reprise');
    await expect(page).toHaveURL(/\/connexion$/);
  });

  test('appareil déjà vérifié : renvoie vers l’espace, rien n’est effacé', async ({
    page,
    context,
  }) => {
    // Arrange
    await reachKeySetup(page, 'reprise-ok');
    await setUpKeys(page);

    // Act
    await page.goto('/bienvenue/reprise');

    // Assert
    await expect(page).toHaveURL(/\/espace$/);
    const token = await readAccessToken(context);
    expect(await readRows(token, 'user_keys?select=id')).toHaveLength(1);
  });

  test('lien magique alors que la fenêtre d’amorçage est encore ouverte : refus générique, aucun effacement', async ({
    page,
    browser,
    baseURL,
  }) => {
    // Arrange : compte confirmé à l'instant (fenêtre d'une heure ouverte), sans clés.
    const email = await reachKeySetup(page, 'reprise-tot');

    // Arrange : session ouverte par lien magique (preuve par email récente).
    const other = await openOtherDevice(browser, baseURL);
    const requestedAt = new Date(Date.now() - 1000);
    await other.page.goto('/connexion/lien');
    await other.page.getByLabel('Adresse email').fill(email);
    await other.page.getByRole('button', { name: 'Envoyer le lien' }).click();
    await expect(other.page.getByRole('main').getByRole('status')).toBeVisible();
    await other.page.goto(await waitForEmailLink(email, { after: requestedAt }));
    await expect(other.page).toHaveURL(/\/bienvenue\/cles$/, { timeout: 15_000 });

    // Act
    await other.page.goto('/bienvenue/reprise');
    await other.page.getByRole('button', { name: 'Recommencer la création de mes clés' }).click();

    // Assert : refus de la base, sans distinguer la raison ; on reste sur la page.
    await expect(other.page.getByRole('main').getByRole('alert')).toContainText(
      'n’est plus valable',
    );
    await expect(other.page).toHaveURL(/\/bienvenue\/reprise$/);
    expect(await countEmailsWithSubject(email, SIGNUP_RESET_SUBJECT)).toBe(0);

    // Assert : la première session (appareil A) n'a pas été fermée.
    await page.goto('/bienvenue/cles');
    await expect(page).toHaveURL(/\/bienvenue\/cles$/);
    await expect(page.getByRole('button', { name: 'Créer mes clés' })).toBeVisible();
    await other.context.close();
  });
});

test.describe('rejeu d’un défi signé (relecture 3c-1, N7)', () => {
  test('la réponse au défi de la session A, rejouée dans la session B, est refusée', async ({
    page,
    context,
    browser,
    baseURL,
  }) => {
    // Arrange : dans A, la réponse au défi (action serveur portant la
    // signature) est capturée puis bloquée : le défi de A reste ouvert.
    const email = await reachKeySetup(page, 'rejeu');
    let captured: Request | null = null;
    await page.route(
      (url) => url.pathname === '/bienvenue/cles',
      async (route) => {
        const request = route.request();
        if (request.method() === 'POST' && (request.postData() ?? '').includes('"signature"')) {
          captured = request;
          await route.abort();
          return;
        }
        await route.continue();
      },
    );
    await submitNewKeys(page);
    await expect.poll(() => captured !== null, { timeout: 30_000 }).toBe(true);
    const replayed = captured as unknown as Request;
    const sourceHeaders = await replayed.allHeaders();
    const body = replayed.postData() ?? '';
    // En-têtes de l'action serveur seulement : ni cookie, ni IP de A.
    const headers = Object.fromEntries(
      Object.entries(sourceHeaders).filter(([name]) =>
        ['next-action', 'next-router-state-tree', 'content-type', 'accept', 'origin'].includes(
          name.toLowerCase(),
        ),
      ),
    );
    expect(headers['next-action']).toBeTruthy();

    // Arrange : session B du même compte (mot de passe connu), coffre vide.
    const other = await openOtherDevice(browser, baseURL);
    expect(await attemptSignIn(other.page, email, TEST_PASSWORD)).toBeNull();
    await expect(other.page.getByLabel(RESTORE_PHRASE_LABEL, { exact: true })).toBeVisible({
      timeout: 15_000,
    });

    // Act : rejeu dans B, octet pour octet, avec les cookies de B.
    const inOther = await other.context.request.post(`${baseURL ?? ''}/bienvenue/cles`, {
      headers,
      data: body,
    });

    // Assert : défi inconnu pour la session B, appareil de B non vérifié.
    const otherText = await inOther.text();
    expect(otherText).toContain('"reason":"expired"');
    expect(otherText).not.toContain('"status":"ok"');
    const otherDevices = await readRows(
      await readAccessToken(other.context),
      'devices?select=verified_at',
    );
    expect(otherDevices.length).toBeGreaterThan(0);
    expect(otherDevices.every((device) => device['verified_at'] === null)).toBe(true);

    // Témoin : la même requête, rejouée dans A, aboutit. Le refus de B tient
    // donc à la liaison du défi à la session, pas à une requête mal formée.
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    const inSource = await context.request.post(`${baseURL ?? ''}/bienvenue/cles`, {
      headers,
      data: body,
    });
    expect(await inSource.text()).toContain('"status":"ok"');
    await page.goto('/espace');
    await expect(page).toHaveURL(/\/espace$/, { timeout: 15_000 });
    await other.context.close();
  });
});
