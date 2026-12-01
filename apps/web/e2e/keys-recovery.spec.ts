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
 *   vérifié → espace ;
 * - inscription usurpée pendant l'heure d'amorçage (étape 8b-2, ADR 0024,
 *   D1) : un tiers qui connaît le mot de passe publie son jeu de clés (sans
 *   vérifier son appareil) dans l'heure ; le titulaire alerté demande le lien
 *   de reprise, l'ouvre, et « Recommencer » réussit tout de suite (avant
 *   l'ADR 0024 : refus générique jusqu'à la fin de l'heure) ; jeu du tiers
 *   effacé, session du tiers fermée, email « création recommencée » reçu une
 *   fois, puis le titulaire crée ses propres clés ;
 * - limite des appareils (ADR 0024, D2) : la confirmation de l'email et 9
 *   connexions par mot de passe (chacune un nouvel appareil, comme la boucle
 *   d'un tiers) épuisent la limite de 10 nouveaux appareils par 24 h ; la
 *   connexion suivante par mot de passe est refusée (`appareils`), celle du
 *   titulaire par lien magique réussit quand même, et le mot de passe reste
 *   refusé ensuite (la levée ne vaut que pour la session prouvée par email) ;
 * - rejeu d'un défi signé d'une session dans une autre (relecture 3c-1, N7) :
 *   la réponse au défi de la session A, rejouée telle quelle avec les cookies
 *   de la session B du même compte, est refusée (`expired`) et l'appareil de
 *   B reste non vérifié ; la même requête rejouée dans A aboutit (témoin :
 *   le refus vient bien de la liaison à la session).
 *
 * Non couvert ici : la reprise d'une inscription abandonnée après la fin de
 * l'heure (il faudrait vieillir `profiles.key_bootstrap_opened_at`) ; depuis
 * l'ADR 0024, la reprise suit les mêmes règles pendant et après l'heure, et
 * le cas « fenêtre échue » est couvert en pgTAP (021, 026, 041). Le plafond
 * de 25 appareils actifs des sessions prouvées est couvert en pgTAP (041) :
 * l'atteindre en e2e demanderait 25 contextes de navigateur.
 *
 * Lecture de contrôle : le nombre d'appareils créés en 24 h est lu par `psql`
 * en superutilisateur de la pile LOCALE (`runSql`, comme
 * e2e/maintenance.spec.ts), en LECTURE seule : une session non vérifiée ne
 * voit que son propre appareil par l'API. Rien n'est écrit ni antidaté en
 * base : les appareils sont tous créés par de vraies connexions.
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
import { runSql } from './support/photo-flows';

/** Clé publique de la pile locale (développement). */
const ANON_KEY =
  localSupabaseEnvironment({ siteUrl: 'http://127.0.0.1' })['SUPABASE_ANON_KEY'] ?? '';

/** Sujet de l'email envoyé avant la remise de la sauvegarde. */
const NEW_DEVICE_SUBJECT = 'Lueur : nouvel appareil';
/** Sujet de l'email envoyé après une reprise d'inscription. */
const SIGNUP_RESET_SUBJECT = 'Lueur : création de vos clés recommencée';
/** Sujet de l'email envoyé quand des clés ne sont pas reconnues (N2). */
const KEY_SET_CONFLICT_SUBJECT = 'Lueur : tentative de création de clés';
/** Début du message de la limite des appareils (formulaire de connexion). */
const DEVICE_LIMIT_MESSAGE = 'Ce compte a atteint le nombre maximal d’appareils';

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
 * Connexion par mot de passe d'un compte SANS clés : la connexion mène à la
 * page des clés (« Vos clés »), que `attemptSignIn` n'attend pas.
 *
 * @param page - Page Playwright.
 * @param email - Adresse du compte.
 */
async function signInWithoutKeys(page: Page, email: string): Promise<void> {
  await page.goto('/connexion');
  await page.getByLabel('Adresse email').fill(email);
  await page.getByLabel('Mot de passe').fill(TEST_PASSWORD);
  await page.getByRole('button', { name: 'Se connecter' }).click();
  await expect(page).toHaveURL(/\/bienvenue\/cles$/, { timeout: 15_000 });
}

/**
 * Connexion par lien magique depuis /connexion/lien, lien ouvert dans le
 * même navigateur (PKCE).
 *
 * @param page - Page Playwright.
 * @param email - Adresse du compte.
 */
async function signInWithMagicLink(page: Page, email: string): Promise<void> {
  const requestedAt = new Date(Date.now() - 1000);
  await page.goto('/connexion/lien');
  await page.getByLabel('Adresse email').fill(email);
  await page.getByRole('button', { name: 'Envoyer le lien' }).click();
  await expect(page.getByRole('main').getByRole('status')).toBeVisible();
  await page.goto(await waitForEmailLink(email, { after: requestedAt }));
}

/**
 * Nombre d'appareils du compte créés dans les 24 dernières heures (lecture
 * de contrôle en superutilisateur de la pile locale).
 *
 * @param email - Adresse du compte (générée par `newTestEmail`).
 * @returns Le nombre d'appareils.
 */
function devicesCreatedInLastDay(email: string): number {
  // L'adresse vient de newTestEmail ; on la contrôle quand même avant de
  // l'insérer dans la requête (aucune apostrophe possible).
  expect(email).toMatch(/^[a-z0-9.+-]+@example\.test$/);
  return Number(
    runSql(
      `select count(*) from public.devices as d join auth.users as u on u.id = d.user_id
       where u.email = '${email}' and d.created_at > now() - interval '24 hours'`,
    ),
  );
}

/**
 * Saisit une phrase sur l'écran de restauration et l'envoie.
 *
 * @param page - Page Playwright (écran de restauration).
 * @param words - Mots à saisir, dans l'ordre.
 */
async function submitRecoveryPhrase(page: Page, words: readonly string[]): Promise<void> {
  await page.getByLabel(RESTORE_PHRASE_LABEL, { exact: true }).fill(words.join(' '));
  await page.getByRole('button', { name: 'Retrouver mes clés avec ma phrase' }).click();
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
    await other.page.getByRole('button', { name: 'Retrouver mes clés avec ma phrase' }).click();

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
});

test.describe('inscription usurpée pendant l’heure d’amorçage (étape 8b-2, ADR 0024, D1)', () => {
  test('le titulaire alerté reprend tout de suite : jeu du tiers effacé, session du tiers fermée', async ({
    page,
    context,
    browser,
    baseURL,
  }) => {
    // Arrange : le titulaire confirme son adresse (fenêtre d'une heure
    // ouverte) puis s'arrête avant de créer ses clés.
    const email = await reachKeySetup(page, 'usurpe');

    // Arrange : un tiers qui connaît le mot de passe se connecte et publie son
    // propre jeu de clés ; la réponse au défi est bloquée, son appareil reste
    // donc non vérifié (sinon la reprise serait fermée pour de bon).
    const intruder = await openOtherDevice(browser, baseURL);
    await signInWithoutKeys(intruder.page, email);
    let blocked = false;
    await intruder.page.route(
      (url) => url.pathname === '/bienvenue/cles',
      async (route) => {
        const request = route.request();
        if (request.method() === 'POST' && (request.postData() ?? '').includes('"signature"')) {
          blocked = true;
          await route.abort();
          return;
        }
        await route.continue();
      },
    );
    await submitNewKeys(intruder.page);
    await expect.poll(() => blocked, { timeout: 30_000 }).toBe(true);

    // Arrange : le titulaire revient ; son coffre est vide, on lui demande une
    // phrase qu'il n'a jamais créée. Il le signale et demande le lien.
    await page.goto('/bienvenue/cles');
    await expect(page.getByLabel(RESTORE_PHRASE_LABEL, { exact: true })).toBeVisible({
      timeout: 15_000,
    });
    await page.getByRole('button', { name: 'Je n’ai jamais créé de phrase' }).click();
    await expect(page.getByRole('main')).toContainText(
      'Des clés ont été créées pour votre compte sans votre phrase',
    );
    const requestedAt = new Date(Date.now() - 1000);
    await page.getByRole('button', { name: 'Recevoir le lien' }).click();
    await expect(page.getByRole('main').getByRole('status')).toContainText(
      'Un lien vient d’être envoyé',
    );
    await page.goto(await waitForEmailLink(email, { after: requestedAt }));
    await expect(page).toHaveURL(/\/bienvenue\/reprise$/, { timeout: 15_000 });
    const restartedAt = new Date(Date.now() - 1000);

    // Act : « Recommencer », toujours dans l'heure d'amorçage.
    await page.getByRole('button', { name: 'Recommencer la création de mes clés' }).click();

    // Assert : la reprise réussit sans attendre la fin de l'heure (avant
    // l'ADR 0024 : alerte « n'est plus valable » et rien d'effacé).
    await expect(page.getByRole('button', { name: 'Créer mes clés' })).toBeVisible({
      timeout: 15_000,
    });
    await expect(page).toHaveURL(/\/bienvenue\/cles$/);
    expect(await readRows(await readAccessToken(context), 'user_keys?select=id')).toHaveLength(0);

    // Assert : titulaire prévenu une fois, sans lien (règle 10).
    const notice = await waitForEmailWithSubject(email, SIGNUP_RESET_SUBJECT, {
      after: restartedAt,
    });
    expect(`${notice.subject}\n${notice.text}`).not.toMatch(/https?:/i);
    expect(await countEmailsWithSubject(email, SIGNUP_RESET_SUBJECT)).toBe(1);

    // Assert : la session du tiers est fermée (son appareil a été révoqué).
    await intruder.page.unrouteAll({ behavior: 'ignoreErrors' });
    await intruder.page.goto('/bienvenue/cles');
    await expect(intruder.page).toHaveURL(/\/connexion$/);

    // Assert : le titulaire crée ses propres clés dans la fenêtre rouverte.
    await setUpKeys(page);
    await intruder.context.close();
  });
});

test.describe('limite des appareils et connexion par lien (étape 8b-2, ADR 0024, D2)', () => {
  test('la limite des 24 h épuisée par mot de passe ne bloque pas la connexion du titulaire par lien', async ({
    page,
    browser,
    baseURL,
  }) => {
    // Le parcours ouvre une douzaine de contextes de navigateur.
    test.setTimeout(180_000);

    // Arrange : compte vérifié ; l'appareil de la confirmation compte dans la
    // limite des 24 h.
    const email = await reachKeySetup(page, 'limite');
    await setUpKeys(page);

    // Arrange : connexions par mot de passe, chacune depuis un nouveau
    // navigateur (nouvel appareil, nouvelle IP), jusqu'au refus. Au plus 12
    // essais : au-delà, la limite ne fonctionnerait pas.
    let refusal: string | null = null;
    for (let attempt = 0; attempt < 12 && refusal === null; attempt += 1) {
      const other = await openOtherDevice(browser, baseURL);
      refusal = await attemptSignIn(other.page, email, TEST_PASSWORD);
      await other.context.close();
    }

    // Assert (témoin) : c'est bien la limite des appareils qui refuse, au
    // 11e appareil (10 créés en 24 h, confirmation comprise).
    expect(refusal).toContain(DEVICE_LIMIT_MESSAGE);
    expect(devicesCreatedInLastDay(email)).toBe(10);

    // Act : le titulaire se connecte par lien magique depuis un autre navigateur.
    const holder = await openOtherDevice(browser, baseURL);
    await signInWithMagicLink(holder.page, email);

    // Assert : connexion réussie (écran de restauration, coffre vide), et non
    // retour à la connexion avec `?erreur=appareils`.
    await expect(holder.page).toHaveURL(/\/bienvenue\/cles$/, { timeout: 15_000 });
    await expect(holder.page.getByLabel(RESTORE_PHRASE_LABEL, { exact: true })).toBeVisible();
    expect(devicesCreatedInLastDay(email)).toBe(11);

    // Assert : la levée ne vaut que pour la session prouvée par email ; le
    // mot de passe reste refusé.
    const later = await openOtherDevice(browser, baseURL);
    expect(await attemptSignIn(later.page, email, TEST_PASSWORD)).toContain(DEVICE_LIMIT_MESSAGE);
    expect(devicesCreatedInLastDay(email)).toBe(11);
    await later.context.close();
    await holder.context.close();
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
