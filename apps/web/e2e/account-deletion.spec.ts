/**
 * Tests end-to-end de la suppression du compte (ADR 0049), contre la pile
 * Supabase locale (Mailpit compris) et le build de production.
 *
 * Couvre :
 * - parcours complet : A (appareil vérifié) a envoyé un calendrier à B, son
 *   contact ; « Supprimer mon compte… », SUPPRIMER et le mot de passe →
 *   `/compte-supprime` (sans `?local=incomplet`) ; cookies de session et
 *   d'appareil disparus ; coffre local IndexedDB du compte vidé (tous les
 *   emplacements) et entrées localStorage préfixées du compte effacées, celles
 *   d'un autre compte gardées ; compte, calendrier et destinataires absents de
 *   la base ; la connexion de A échoue ensuite avec le message générique ;
 *   email « Lueur : compte supprimé » reçu, sans lien ni donnée du compte ;
 *   B ne voit plus le calendrier de A ;
 * - mot de passe faux : message de refus, compte intact (réglages toujours
 *   accessibles, ligne `auth.users` présente) ;
 * - confirmation en minuscules (« supprimer ») : refus côté client, AUCUNE
 *   requête ne transporte le mot de passe, compte intact ;
 * - compte avec MFA : sans code → « Saisissez aussi le code… », compte
 *   intact ; avec un code TOTP jamais présenté → suppression ;
 * - appareil non vérifié (second navigateur connecté par mot de passe, sans
 *   clés) : « Cet appareil n'a pas encore accès à vos clés », avec un mot de
 *   passe faux (contrôle de l'appareil avant la réauthentification) comme
 *   avec le bon ; compte intact, le premier appareil garde l'accès ;
 * - `/compte-supprime` : publique (200 sans session, aucune redirection),
 *   texte fixe ; ouverte avec une session, elle n'affiche ni pseudo ni email ;
 *   aucun paramètre de l'URL n'est reflété (seul `local=incomplet` affiche un
 *   message fixe).
 *
 * Chaque test a ses propres comptes et IP (198.19.0.0/16, voir auth-flows).
 *
 * Non couvert ici : l'authentification trop ancienne (`reauthentication_required`
 * de la base) et la double demande simultanée, qu'on ne peut pas provoquer en
 * e2e sans vieillir les jetons (pgTAP 054) ; la suppression des fichiers du
 * bucket par la tâche horaire (maintenance.spec.ts et pgTAP de
 * `list_orphan_media`) ; la limitation de débit de la réauthentification
 * (tests unitaires du cas d'usage et auth-security.spec.ts).
 */
import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';

import {
  assignUniqueIp,
  attemptSignIn,
  createSignedOutAccount,
  newTestPseudo,
  openOtherDevice,
  readAccessToken,
  REJECTED_MESSAGE,
  RESTORE_PHRASE_LABEL,
  SESSION_COOKIE_PATTERN,
  sessionIdentity,
  setUpKeys,
  signUpAndConfirm,
  submitPseudo,
} from './support/auth-flows';
import { newTestEmail, TEST_PASSWORD, waitForEmailWithSubject } from './support/local-stack';
import { expectAlertWithoutContent } from './support/passkey-flows';
import {
  addRecipient,
  becomeContacts,
  createCalendar,
  createVerifiedAccount,
  runSql,
  sqlUuid,
} from './support/photo-flows';
import { freshTotpCode } from './support/totp';

/** Page des réglages de sécurité (formulaire de suppression). */
const SECURITY_PAGE = '/reglages/securite';
/** Page publique d'arrivée. */
const DELETED_PAGE = '/compte-supprime';
/** Sujet de l'email de confirmation. */
const DELETED_SUBJECT = 'Lueur : compte supprimé';
/** Titre de la page d'arrivée. */
const DELETED_HEADING = 'Votre compte a été supprimé';
/** Cookie d'appareil (voir `DEVICE_COOKIE_NAME`). */
const DEVICE_COOKIE = '__Host-lueur-device';
/** Titre du calendrier envoyé par A. */
const CALENDAR_TITLE = 'Avent à effacer';
/**
 * Préfixes des traces locales d'un compte (copie de `ACCOUNT_TRACE_PREFIXES`
 * de local-account-wipe.ts : les e2e n'importent pas le code de l'app, et une
 * copie figée détecte aussi un préfixe retiré par erreur de la liste).
 */
const TRACE_PREFIXES = [
  'lueur:contact-key-pins:v1',
  'lueur:calendar-title-revision:v1',
  'lueur:item-revision:v1',
  'lueur:item-seen:v1',
  'lueur:item-reaction-revision:v1',
];
/** Compte étranger (UUID v7 bien formé) dont les traces doivent rester. */
const OTHER_ACCOUNT_ID = '0190f0f0-0000-7000-8000-00000000beef';

/** Messages affichés par le formulaire (account-deletion-form.tsx). */
const MESSAGES = {
  invalidInput: 'Tapez SUPPRIMER et votre mot de passe.',
  rejected: 'Mot de passe ou code incorrect. Votre compte n’a pas été supprimé.',
  codeRequired: 'Saisissez aussi le code de votre application d’authentification.',
  deviceNotVerified: 'Cet appareil n’a pas encore accès à vos clés.',
};

test.beforeEach(async ({ context }) => {
  await assignUniqueIp(context);
});

/** Compte créé par un test. */
interface TestAccount {
  readonly email: string;
  readonly pseudo: string;
  readonly userId: string;
}

/**
 * Crée un compte confirmé avec pseudo et clés (appareil vérifié), connecté
 * dans le contexte de la page.
 *
 * @param page - Page Playwright.
 * @param context - Contexte de la page (lecture de la session).
 * @param label - Préfixe lisible.
 * @returns L'email, le pseudo et l'identifiant du compte.
 */
async function createVerifiedAccountWithEmail(
  page: Page,
  context: BrowserContext,
  label: string,
): Promise<TestAccount> {
  const email = newTestEmail(label);
  const pseudo = newTestPseudo(label);
  await signUpAndConfirm(page, email);
  await submitPseudo(page, pseudo);
  await setUpKeys(page);
  const { userId } = sessionIdentity(await readAccessToken(context));
  return { email, pseudo, userId: sqlUuid(userId) };
}

/**
 * Indique si le compte existe encore en base (lecture superutilisateur).
 *
 * @param userId - Compte.
 * @returns `true` si la ligne `auth.users` existe.
 */
function accountExists(userId: string): boolean {
  return runSql(`select count(*) from auth.users where id = '${sqlUuid(userId)}';`) === '1';
}

/**
 * Formulaire de suppression (rôle `form`, nommé par son avertissement).
 *
 * @param page - Page des réglages de sécurité.
 * @returns Le localisateur.
 */
function deletionForm(page: Page): Locator {
  return page.getByRole('form', { name: 'La suppression est définitive.' });
}

/**
 * Ouvre les réglages de sécurité et déplie le formulaire de suppression.
 *
 * @param page - Page Playwright (session active).
 * @returns Le formulaire.
 */
async function openDeletionForm(page: Page): Promise<Locator> {
  await page.goto(SECURITY_PAGE);
  await page.getByRole('button', { name: 'Supprimer mon compte…' }).click();
  const form = deletionForm(page);
  await expect(form).toBeVisible();
  return form;
}

/**
 * Remplit et envoie le formulaire de suppression.
 *
 * @param form - Formulaire déplié.
 * @param confirmation - Texte de confirmation tapé.
 * @param password - Mot de passe saisi.
 * @param code - Code TOTP (facultatif ; champ affiché si la MFA est active).
 */
async function submitDeletion(
  form: Locator,
  confirmation: string,
  password: string,
  code?: string,
): Promise<void> {
  await form.getByLabel('Tapez SUPPRIMER pour confirmer').fill(confirmation);
  await form.getByLabel('Mot de passe', { exact: true }).fill(password);
  if (code !== undefined) {
    await form.getByLabel('Code de l’application d’authentification').fill(code);
  }
  await form.getByRole('button', { name: 'Supprimer définitivement mon compte' }).click();
}

/**
 * Vérifie qu'un compte est intact : ligne en base, et réglages de sécurité
 * toujours accessibles depuis cette page (session valide).
 *
 * @param page - Page du compte.
 * @param userId - Compte.
 */
async function expectAccountIntact(page: Page, userId: string): Promise<void> {
  expect(accountExists(userId)).toBe(true);
  await page.goto(SECURITY_PAGE);
  await expect(page).toHaveURL(new RegExp(`${SECURITY_PAGE}$`));
  await expect(page.getByRole('heading', { level: 1, name: 'Sécurité du compte' })).toBeVisible();
}

/**
 * Clés de l'enregistrement du coffre local (base `lueur`, magasin
 * `key-vault`) commençant par l'identifiant d'un compte, sans rien lire
 * d'autre. Base ou magasin absents : aucune clé.
 *
 * @param page - Page sur l'origine de l'application.
 * @param userId - Compte.
 * @returns Les clés trouvées (`<compte>`, `<compte>#pending`…).
 */
async function vaultKeysOf(page: Page, userId: string): Promise<string[]> {
  return page.evaluate(
    (owner) =>
      new Promise<string[]>((resolve, reject) => {
        const request = indexedDB.open('lueur');
        request.onerror = () => {
          reject(new Error('IndexedDB indisponible.'));
        };
        request.onsuccess = () => {
          const database = request.result;
          if (!database.objectStoreNames.contains('key-vault')) {
            database.close();
            resolve([]);
            return;
          }
          const lookup = database
            .transaction('key-vault', 'readonly')
            .objectStore('key-vault')
            .getAllKeys();
          lookup.onsuccess = () => {
            database.close();
            resolve(
              lookup.result
                .map(String)
                .filter((key) => key === owner || key.startsWith(`${owner}#`)),
            );
          };
          lookup.onerror = () => {
            database.close();
            reject(new Error('Lecture IndexedDB impossible.'));
          };
        };
      }),
    userId,
  );
}

/**
 * Entrées de localStorage commençant par un préfixe de trace suivi d'un
 * compte donné.
 *
 * @param page - Page sur l'origine de l'application.
 * @param userId - Compte.
 * @returns Les clés trouvées.
 */
async function localTracesOf(page: Page, userId: string): Promise<string[]> {
  return page.evaluate(
    ({ owner, prefixes }) =>
      Object.keys(window.localStorage).filter((key) =>
        prefixes.some(
          (prefix) => key === `${prefix}:${owner}` || key.startsWith(`${prefix}:${owner}:`),
        ),
      ),
    { owner: userId, prefixes: TRACE_PREFIXES },
  );
}

/**
 * Pose une trace factice par préfixe pour un compte (en plus des traces
 * réelles du parcours), pour vérifier que l'effacement couvre toute la liste.
 *
 * @param page - Page sur l'origine de l'application.
 * @param userId - Compte.
 */
async function seedLocalTraces(page: Page, userId: string): Promise<void> {
  await page.evaluate(
    ({ owner, prefixes }) => {
      for (const prefix of prefixes) {
        window.localStorage.setItem(`${prefix}:${owner}:e2e`, '1');
      }
    },
    { owner: userId, prefixes: TRACE_PREFIXES },
  );
}

/**
 * Noms des cookies du compte (session, éventuellement en morceaux, et
 * appareil) présents dans le contexte.
 *
 * @param context - Contexte Playwright.
 * @returns Les noms trouvés.
 */
async function accountCookieNames(context: BrowserContext): Promise<string[]> {
  return (await context.cookies())
    .map((cookie) => cookie.name)
    .filter((name) => SESSION_COOKIE_PATTERN.test(name) || name === DEVICE_COOKIE);
}

/**
 * Crée un compte vérifié, s'y connecte par mot de passe et active la MFA
 * depuis les réglages (même parcours que mfa.spec.ts, réduit).
 *
 * @param page - Page Playwright.
 * @param context - Contexte de la page.
 * @param label - Préfixe des identifiants.
 * @returns Le compte et son secret TOTP.
 */
async function createAccountWithMfa(
  page: Page,
  context: BrowserContext,
  label: string,
): Promise<TestAccount & { secret: string }> {
  const email = newTestEmail(label);
  const pseudo = newTestPseudo(label);
  await createSignedOutAccount(page, email, pseudo);
  expect(await attemptSignIn(page, email, TEST_PASSWORD)).toBeNull();
  await page.goto(SECURITY_PAGE);
  await page.getByRole('button', { name: 'Activer la validation en deux étapes' }).click();
  const secret = (await page.locator('.totp-secret').textContent()) ?? '';
  expect(secret).toMatch(/^[A-Z2-7]{16,}$/);
  await page
    .getByLabel('Code à 6 chiffres affiché par l’application')
    .fill(await freshTotpCode(secret));
  await page.getByRole('button', { name: 'Activer', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Vos codes de secours' })).toBeVisible();
  const { userId } = sessionIdentity(await readAccessToken(context));
  return { email, pseudo, userId: sqlUuid(userId), secret };
}

test.describe('suppression du compte', () => {
  test('parcours complet : compte, cookies, coffre local et traces effacés, connexion refusée, email sans lien, calendrier disparu pour le destinataire', async ({
    page,
    context,
    browser,
    baseURL,
  }) => {
    // Deux comptes (Argon2id) : délai élargi.
    test.setTimeout(240_000);

    // Arrange : A (expéditrice, appareil vérifié) et B (destinataire) en
    // contact ; A crée un calendrier et l'envoie à B.
    const alice = await createVerifiedAccountWithEmail(page, context, 'del-a');
    const second = await openOtherDevice(browser, baseURL);
    const bea = await createVerifiedAccount(second.page, 'del-b');
    await becomeContacts(second.page, page, alice.pseudo, bea);
    const calendarId = await createCalendar(page, CALENDAR_TITLE);
    await addRecipient(page, bea);

    // Arrange : B voit bien le calendrier reçu de A (témoin).
    const receivedFromAlice = second.page
      .locator('.calendar-list__item')
      .filter({ hasText: `de ${alice.pseudo}` });
    await second.page.goto('/calendriers');
    await expect(receivedFromAlice.getByRole('link', { name: CALENDAR_TITLE })).toBeVisible({
      timeout: 30_000,
    });

    // Arrange : état local de A avant suppression (témoins non vides), plus
    // une trace factice par préfixe et une trace d'un autre compte.
    await seedLocalTraces(page, alice.userId);
    await seedLocalTraces(page, OTHER_ACCOUNT_ID);
    expect(await vaultKeysOf(page, alice.userId)).toContain(alice.userId);
    const tracesBefore = await localTracesOf(page, alice.userId);
    // Traces factices, plus au moins une trace réelle du parcours (épingle de
    // la clé de B, révision du titre…).
    expect(tracesBefore).toEqual(
      expect.arrayContaining(TRACE_PREFIXES.map((prefix) => `${prefix}:${alice.userId}:e2e`)),
    );
    expect(tracesBefore.length).toBeGreaterThan(TRACE_PREFIXES.length);
    // Session présente (le cookie d'appareil n'est posé qu'à une connexion
    // par mot de passe : absent après l'inscription, il est seulement exigé
    // absent après la suppression).
    expect(
      (await accountCookieNames(context)).some((name) => SESSION_COOKIE_PATTERN.test(name)),
    ).toBe(true);
    const requestedAt = new Date(Date.now() - 1000);

    // Act : suppression depuis les réglages.
    const form = await openDeletionForm(page);
    await submitDeletion(form, 'SUPPRIMER', TEST_PASSWORD);

    // Assert : page publique d'arrivée, effacement local complet.
    await expect(page).toHaveURL(new RegExp(`${DELETED_PAGE}$`), { timeout: 30_000 });
    await expect(page.getByRole('heading', { level: 1, name: DELETED_HEADING })).toBeVisible();
    await expect(page.getByRole('main').getByRole('alert')).toHaveCount(0);
    expect(await accountCookieNames(context)).toEqual([]);
    expect(await vaultKeysOf(page, alice.userId)).toEqual([]);
    expect(await localTracesOf(page, alice.userId)).toEqual([]);
    expect(await localTracesOf(page, OTHER_ACCOUNT_ID)).toHaveLength(TRACE_PREFIXES.length);

    // Assert : plus rien en base (cascades).
    expect(accountExists(alice.userId)).toBe(false);
    expect(
      runSql(`select count(*) from public.calendars where id = '${sqlUuid(calendarId)}';`),
    ).toBe('0');

    // Assert : la connexion échoue avec le message générique (aucune
    // énumération : même message qu'un mot de passe faux).
    expect(await attemptSignIn(page, alice.email, TEST_PASSWORD)).toContain(REJECTED_MESSAGE);

    // Assert : email de confirmation, sans lien ni donnée du compte.
    const notice = await waitForEmailWithSubject(alice.email, DELETED_SUBJECT, {
      after: requestedAt,
    });
    expectAlertWithoutContent(notice, [alice.email, alice.pseudo, alice.userId]);
    expect(notice.html).not.toMatch(/<a\s/i);

    // Assert : B ne voit plus le calendrier de A.
    await second.page.goto('/calendriers');
    await expect(second.page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(receivedFromAlice).toHaveCount(0);
    await expect(second.page.getByRole('main')).not.toContainText(CALENDAR_TITLE);
    await second.context.close();
  });

  test('mot de passe faux : refus, compte intact', async ({ page, context }) => {
    // Arrange
    const alice = await createVerifiedAccountWithEmail(page, context, 'del-mdp');

    // Act
    const form = await openDeletionForm(page);
    await submitDeletion(form, 'SUPPRIMER', `${TEST_PASSWORD} faux`);

    // Assert : message de refus, mot de passe vidé, compte intact.
    await expect(form.getByRole('alert')).toHaveText(MESSAGES.rejected);
    await expect(form.getByLabel('Mot de passe', { exact: true })).toHaveValue('');
    await expect(page).toHaveURL(new RegExp(`${SECURITY_PAGE}$`));
    await expectAccountIntact(page, alice.userId);
  });

  test('confirmation en minuscules : refus côté client, aucun envoi du mot de passe, compte intact', async ({
    page,
    context,
  }) => {
    // Arrange : relevé de toute requête dont le corps porte le mot de passe.
    const alice = await createVerifiedAccountWithEmail(page, context, 'del-conf');
    const form = await openDeletionForm(page);
    const leakingRequests: string[] = [];
    page.on('request', (request) => {
      if ((request.postData() ?? '').includes(TEST_PASSWORD)) {
        leakingRequests.push(new URL(request.url()).pathname);
      }
    });

    // Act
    await submitDeletion(form, 'supprimer', TEST_PASSWORD);

    // Assert : message de saisie, aucun appel serveur portant le mot de
    // passe, compte intact.
    await expect(form.getByRole('alert')).toHaveText(MESSAGES.invalidInput);
    await expect(
      form.getByRole('button', { name: 'Supprimer définitivement mon compte' }),
    ).toBeEnabled();
    expect(leakingRequests).toEqual([]);
    await expectAccountIntact(page, alice.userId);
  });

  test('compte avec MFA : code exigé, puis suppression avec un bon code', async ({
    page,
    context,
  }) => {
    test.setTimeout(180_000);

    // Arrange : compte avec la validation en deux étapes (session aal2).
    const alice = await createAccountWithMfa(page, context, 'del-mfa');
    const form = await openDeletionForm(page);
    // Le champ du code est proposé d'emblée (MFA connue de la page).
    await expect(form.getByLabel('Code de l’application d’authentification')).toBeVisible();

    // Act 1 : sans code.
    await submitDeletion(form, 'SUPPRIMER', TEST_PASSWORD);

    // Assert 1 : code exigé, compte intact.
    await expect(form.getByRole('alert')).toHaveText(MESSAGES.codeRequired);
    expect(accountExists(alice.userId)).toBe(true);

    // Act 2 : avec un code jamais présenté.
    const requestedAt = new Date(Date.now() - 1000);
    await submitDeletion(form, 'SUPPRIMER', TEST_PASSWORD, await freshTotpCode(alice.secret));

    // Assert 2 : suppression faite, email reçu.
    await expect(page).toHaveURL(new RegExp(`${DELETED_PAGE}$`), { timeout: 30_000 });
    expect(accountExists(alice.userId)).toBe(false);
    expect(await accountCookieNames(context)).toEqual([]);
    await waitForEmailWithSubject(alice.email, DELETED_SUBJECT, { after: requestedAt });
  });

  test('appareil non vérifié : refus, compte intact, le premier appareil garde l’accès', async ({
    page,
    context,
    browser,
    baseURL,
  }) => {
    test.setTimeout(180_000);

    // Arrange : A vérifié sur un premier navigateur ; second navigateur
    // connecté par mot de passe, sans clés (écran de restauration).
    const alice = await createVerifiedAccountWithEmail(page, context, 'del-nv');
    const other = await openOtherDevice(browser, baseURL);
    expect(await attemptSignIn(other.page, alice.email, TEST_PASSWORD)).toBeNull();
    await expect(other.page.getByLabel(RESTORE_PHRASE_LABEL, { exact: true })).toBeVisible();

    // Act 1 : mot de passe faux. L'appareil est contrôlé AVANT la
    // réauthentification : même refus « appareil », aucun essai de mot de
    // passe consommé.
    const form = await openDeletionForm(other.page);
    await submitDeletion(form, 'SUPPRIMER', `${TEST_PASSWORD} faux`);
    await expect(form.getByRole('alert')).toContainText(MESSAGES.deviceNotVerified);

    // Act 2 : le bon mot de passe ne suffit pas davantage.
    await submitDeletion(form, 'SUPPRIMER', TEST_PASSWORD);

    // Assert : refus explicite, compte intact, premier appareil inchangé.
    await expect(form.getByRole('alert')).toContainText(MESSAGES.deviceNotVerified);
    await expect(other.page).toHaveURL(new RegExp(`${SECURITY_PAGE}$`));
    await expectAccountIntact(page, alice.userId);
    await other.context.close();
  });

  test('/compte-supprime est publique, fixe, et n’affiche aucune donnée du compte', async ({
    page,
    context,
    browser,
    baseURL,
  }) => {
    // Arrange : un visiteur sans session.
    const visitor = await openOtherDevice(browser, baseURL);

    // Act + Assert : sans session, 200 et aucune redirection vers la connexion.
    const response = await visitor.page.goto(DELETED_PAGE);
    expect(response?.status()).toBe(200);
    await expect(visitor.page).toHaveURL(new RegExp(`${DELETED_PAGE}$`));
    await expect(
      visitor.page.getByRole('heading', { level: 1, name: DELETED_HEADING }),
    ).toBeVisible();
    await expect(visitor.page.getByRole('main').getByRole('alert')).toHaveCount(0);

    // Act + Assert : seul le marqueur fixe affiche un message ; une autre
    // valeur n'est jamais reflétée.
    await visitor.page.goto(`${DELETED_PAGE}?local=incomplet`);
    await expect(visitor.page.getByRole('main').getByRole('alert')).toContainText(
      'n’ont pas toutes pu être effacées',
    );
    const injected = 'e2e-reflet-<b>marqueur</b>';
    await visitor.page.goto(`${DELETED_PAGE}?local=${encodeURIComponent(injected)}`);
    await expect(visitor.page.getByRole('main').getByRole('alert')).toHaveCount(0);
    await expect(visitor.page.getByRole('main')).not.toContainText('e2e-reflet');
    await visitor.context.close();

    // Arrange : un compte connecté.
    const alice = await createVerifiedAccountWithEmail(page, context, 'del-pub');

    // Act : il ouvre la page d'arrivée (lien partagé, retour arrière…).
    await page.goto(DELETED_PAGE);

    // Assert : texte fixe, ni pseudo, ni email, ni identifiant ; compte intact.
    await expect(page.getByRole('heading', { level: 1, name: DELETED_HEADING })).toBeVisible();
    const html = await page.content();
    for (const value of [alice.pseudo, alice.email, alice.userId]) {
      expect(html).not.toContain(value);
    }
    expect(accountExists(alice.userId)).toBe(true);
  });
});
