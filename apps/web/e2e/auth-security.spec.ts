/**
 * Tests end-to-end de sécurité de l'authentification web (étape 3b), contre
 * la pile Supabase locale et le build de production.
 *
 * Couvre :
 * - verrouillage progressif par identifiant (5 échecs), même réponse pour un
 *   email sans compte (règle 12) ;
 * - exemption du verrou par identifiant pour un appareil connu (cookie
 *   d'appareil) ;
 * - verrou par IP (30 tentatives en 15 minutes) ;
 * - pseudo pris et pseudo gelé : même message ; pseudo invalide refusé côté
 *   client ET côté serveur ;
 * - attributs des cookies d'appareil et de session ;
 * - CSP sans violation sur les pages d'authentification ;
 * - une ligne `devices` par session ; un appareil non vérifié ne voit que la
 *   sienne, un appareil vérifié voit celles de son compte (RLS) ;
 * - durées plancher des réponses (1 s pour un refus de connexion, 2,5 s pour
 *   une demande par email), identiques que le compte existe ou non ;
 * - `PUT /auth/v1/user` refusé sans le mot de passe actuel pour une session
 *   ordinaire (route de GoTrue détournable par une session volée).
 *
 * Les verrous durent jusqu'à 1 h et la base n'est pas remise à zéro : chaque
 * test utilise ses propres emails et ses propres IP (198.19.0.0/16).
 *
 * Les clés de la pile locale sont des clés de DÉVELOPPEMENT, publiques et
 * identiques sur tous les postes ; la clé service_role ne sert ici qu'à
 * supprimer un compte de test (gel du pseudo), jamais dans le site testé.
 */
import { expect, test, type Page } from '@playwright/test';

import { localSupabaseEnvironment } from '../scripts/local-supabase-config.mjs';
import {
  assignUniqueIp,
  attemptSignIn,
  choosePseudo,
  createSignedOutAccount,
  newTestPseudo,
  openOtherDevice,
  readAccessToken,
  REJECTED_MESSAGE,
  SESSION_COOKIE_PATTERN,
  sessionIdentity,
  signOut,
  signUpAndConfirm,
  submitPseudo,
  THROTTLED_MESSAGE,
} from './support/auth-flows';
import { newTestEmail, SUPABASE_URL, TEST_PASSWORD } from './support/local-stack';

/** Clés de développement de la pile locale. */
const LOCAL_KEYS = localSupabaseEnvironment({ siteUrl: 'http://127.0.0.1' });
const ANON_KEY = LOCAL_KEYS['SUPABASE_ANON_KEY'] ?? '';
const SERVICE_ROLE_KEY = LOCAL_KEYS['SUPABASE_SERVICE_ROLE_KEY'] ?? '';

/** Mot de passe faux, mais valide pour le formulaire. */
const WRONG_PASSWORD = 'mauvais mot de passe très long';

/** Seuil du verrou par identifiant (private.auth_attempt_policy). */
const IDENTIFIER_MAX_ATTEMPTS = 5;
/** Seuil du verrou par IP (private.auth_attempt_policy). */
const IP_MAX_ATTEMPTS = 30;

/**
 * Échoue `count` fois à se connecter et vérifie chaque refus générique.
 *
 * @param page - Page Playwright.
 * @param email - Adresse visée.
 * @param count - Nombre d'échecs.
 */
async function failSignIn(page: Page, email: string, count: number): Promise<void> {
  for (let attempt = 1; attempt <= count; attempt += 1) {
    expect(
      await attemptSignIn(page, email, WRONG_PASSWORD),
      `échec n° ${String(attempt)}`,
    ).toContain(REJECTED_MESSAGE);
  }
}

test.beforeEach(async ({ context }) => {
  await assignUniqueIp(context);
});

test.describe('verrouillage de la connexion', () => {
  test('requêtes parallèles : au plus 5 tentatives passent le verrou par identifiant (B2)', async ({
    context,
  }) => {
    // Arrange : 10 onglets du même navigateur (même IP), même email.
    const email = newTestEmail('parallele');
    const pages = await Promise.all(Array.from({ length: 10 }, () => context.newPage()));

    // Act : 10 connexions soumises en même temps.
    const messages = await Promise.all(
      pages.map((tab) => attemptSignIn(tab, email, 'mauvais mot de passe parallèle')),
    );

    // Assert : la réservation atomique ne laisse passer que 5 essais ; les
    // autres sont refusés par le verrou, jamais comptés comme des essais.
    const rejected = messages.filter((message) => message?.includes(REJECTED_MESSAGE));
    const throttled = messages.filter((message) => message?.includes(THROTTLED_MESSAGE));
    expect(rejected.length).toBeLessThanOrEqual(IDENTIFIER_MAX_ATTEMPTS);
    expect(rejected.length + throttled.length).toBe(pages.length);
  });

  test('5 échecs verrouillent l’email, même avec le bon mot de passe ; même réponse sans compte', async ({
    page,
  }) => {
    // Une inscription et 12 connexions, chacune tenue à une durée de réponse
    // constante (anti-énumération) : plus que les 30 s par défaut quand la
    // suite tourne en parallèle (échecs intermittents observés en CI locale).
    test.setTimeout(90_000);
    // Arrange : un compte existant et un email sans compte.
    const email = newTestEmail('verrou');
    const unknown = newTestEmail('verrou-inconnu');
    await createSignedOutAccount(page, email, newTestPseudo('verrou'));

    // Act : 5 échecs pour chacun, puis une sixième tentative.
    await failSignIn(page, email, IDENTIFIER_MAX_ATTEMPTS);
    const withRightPassword = await attemptSignIn(page, email, TEST_PASSWORD);
    await failSignIn(page, unknown, IDENTIFIER_MAX_ATTEMPTS);
    const withoutAccount = await attemptSignIn(page, unknown, TEST_PASSWORD);

    // Assert : verrouillé, et indistinct d'un email sans compte.
    expect(withRightPassword).toContain(THROTTLED_MESSAGE);
    expect(withoutAccount).toBe(withRightPassword);
    await page.goto('/espace');
    await expect(page).toHaveURL(/\/connexion$/);
  });

  test('un appareil connu (cookie d’appareil) se connecte encore quand l’email est verrouillé ailleurs', async ({
    page,
    context,
    browser,
    baseURL,
  }) => {
    // Inscription puis 8 connexions à durée constante : même raison que
    // ci-dessus pour le délai.
    test.setTimeout(90_000);
    // Arrange : compte, puis une connexion par mot de passe réussie qui pose le cookie.
    const email = newTestEmail('appareil-connu');
    await createSignedOutAccount(page, email, newTestPseudo('connu'));
    expect(await attemptSignIn(page, email, TEST_PASSWORD)).toBeNull();
    expect((await context.cookies()).some((c) => c.name === '__Host-lueur-device')).toBe(true);
    await signOut(page);

    // Arrange : un attaquant verrouille l'email depuis un autre appareil et une autre IP.
    const attacker = await openOtherDevice(browser, baseURL);
    await failSignIn(attacker.page, email, IDENTIFIER_MAX_ATTEMPTS);
    expect(await attemptSignIn(attacker.page, email, TEST_PASSWORD)).toContain(THROTTLED_MESSAGE);

    // Act : l'appareil connu se connecte avec le bon mot de passe.
    const result = await attemptSignIn(page, email, TEST_PASSWORD);

    // Assert
    expect(result).toBeNull();
    await expect(page).toHaveURL(/\/espace$/);
    await attacker.context.close();
  });

  test('30 tentatives verrouillent l’IP, quel que soit l’email ; une autre IP n’est pas touchée', async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(180_000);
    // Arrange : un email verrouillé au bout de 5 échecs ; les 25 tentatives
    // suivantes sont refusées sans contacter GoTrue, mais comptées pour l'IP.
    const email = newTestEmail('ip');
    await failSignIn(page, email, IDENTIFIER_MAX_ATTEMPTS);
    for (let attempt = IDENTIFIER_MAX_ATTEMPTS + 1; attempt <= IP_MAX_ATTEMPTS; attempt += 1) {
      expect(await attemptSignIn(page, email, WRONG_PASSWORD)).toContain(THROTTLED_MESSAGE);
    }

    // Act : un email jamais vu, depuis la même IP puis depuis une autre.
    const fresh = newTestEmail('ip-neuf');
    const sameIp = await attemptSignIn(page, fresh, WRONG_PASSWORD);
    const other = await openOtherDevice(browser, baseURL);
    const otherIp = await attemptSignIn(other.page, fresh, WRONG_PASSWORD);

    // Assert
    expect(sameIp).toContain(THROTTLED_MESSAGE);
    expect(otherIp).toContain(REJECTED_MESSAGE);
    await other.context.close();
  });
});

test.describe('pseudo', () => {
  test('pseudo pris et pseudo gelé (compte supprimé) : même message générique', async ({
    page,
    browser,
    baseURL,
  }) => {
    // Arrange : un pseudo pris par un compte actif.
    const taken = newTestPseudo('pris');
    await signUpAndConfirm(page, newTestEmail('pseudo-pris'));
    await choosePseudo(page, taken);

    // Arrange : un pseudo gelé, celui d'un compte supprimé.
    const frozen = newTestPseudo('gele');
    const owner = await openOtherDevice(browser, baseURL);
    await signUpAndConfirm(owner.page, newTestEmail('pseudo-gele'));
    await choosePseudo(owner.page, frozen);
    const { userId } = sessionIdentity(await readAccessToken(owner.context));
    const deletion = await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${userId}`, {
      method: 'DELETE',
      headers: { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}` },
    });
    expect(deletion.ok).toBe(true);
    await owner.context.close();

    // Act : un troisième compte essaie les deux.
    const candidate = await openOtherDevice(browser, baseURL);
    await signUpAndConfirm(candidate.page, newTestEmail('pseudo-candidat'));
    const alert = candidate.page.getByRole('main').getByRole('alert');
    await submitPseudo(candidate.page, taken);
    await expect(alert).toBeVisible();
    const takenMessage = await alert.textContent();
    await submitPseudo(candidate.page, frozen);
    await expect(alert).toHaveText(takenMessage ?? '');

    // Assert : message générique identique, aucun pseudo cité, toujours sans pseudo.
    expect(takenMessage).toContain('pas disponible');
    expect(takenMessage).not.toContain(taken);
    await expect(candidate.page).toHaveURL(/\/bienvenue$/);
    await candidate.context.close();
  });

  test('pseudo invalide refusé côté client, sans requête au serveur', async ({ page }) => {
    // Arrange
    await signUpAndConfirm(page, newTestEmail('pseudo-client'));
    const posts: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST') {
        posts.push(request.url());
      }
    });

    // Act
    await submitPseudo(page, 'Élodie');

    // Assert
    await expect(page.getByRole('main').getByRole('alert')).toContainText('3 à 30 caractères');
    expect(posts).toEqual([]);
  });

  test('pseudo invalide refusé côté serveur quand la validation du client est contournée', async ({
    page,
  }) => {
    // Arrange : la requête d'un pseudo valide est réécrite en vol avec un pseudo invalide.
    await signUpAndConfirm(page, newTestEmail('pseudo-serveur'));
    const valid = newTestPseudo('valide');
    const invalid = 'MAJUSCULES-INTERDITES';
    let rewritten = false;
    await page.route('**/bienvenue', async (route) => {
      const body = route.request().postData();
      if (route.request().method() === 'POST' && body?.includes(valid) === true) {
        rewritten = true;
        await route.continue({ postData: body.replaceAll(valid, invalid) });
        return;
      }
      await route.continue();
    });

    // Act
    await submitPseudo(page, valid);

    // Assert : refus du serveur (même message que le client), aucun pseudo enregistré.
    const alert = page.getByRole('main').getByRole('alert');
    await expect(alert).toContainText('3 à 30 caractères');
    expect(rewritten).toBe(true);
    expect(await alert.textContent()).not.toContain(invalid);
    await page.unrouteAll();
    await page.goto('/espace');
    await expect(page).toHaveURL(/\/bienvenue$/);
  });
});

test.describe('cookies et en-têtes', () => {
  test('cookie d’appareil et cookies de session : httpOnly, Secure, SameSite, hôte seul', async ({
    page,
    context,
  }) => {
    // Arrange
    const email = newTestEmail('cookies');
    await createSignedOutAccount(page, email, newTestPseudo('cookies'));
    const before = Date.now() / 1000;

    // Act
    expect(await attemptSignIn(page, email, TEST_PASSWORD)).toBeNull();
    const cookies = await context.cookies();

    // Assert : cookie d'appareil (__Host- : Secure, Path=/, sans Domain).
    const device = cookies.find((cookie) => cookie.name === '__Host-lueur-device');
    expect(device).toMatchObject({
      httpOnly: true,
      secure: true,
      sameSite: 'Strict',
      path: '/',
      domain: '127.0.0.1',
    });
    const ninetyDays = 90 * 24 * 3600;
    expect(device?.expires ?? 0).toBeGreaterThan(before + ninetyDays - 120);
    expect(device?.expires ?? 0).toBeLessThan(before + ninetyDays + 120);

    // Assert : cookies de session.
    const session = cookies.filter((cookie) => SESSION_COOKIE_PATTERN.test(cookie.name));
    expect(session.length).toBeGreaterThan(0);
    for (const cookie of session) {
      // __Host- : Secure, Path=/, sans Domain (aucun sous-domaine ne peut le lire ni l'écraser).
      expect(cookie).toMatchObject({
        httpOnly: true,
        secure: true,
        sameSite: 'Lax',
        path: '/',
        domain: '127.0.0.1',
      });
    }

    // Assert : aucun de ces cookies n'est lisible par le JavaScript de la page.
    const visible = await page.evaluate(() => document.cookie);
    expect(visible).not.toContain('lueur-device');
    expect(visible).not.toContain('lueur-session');
  });

  test('pages d’authentification : CSP présente et aucune violation', async ({ page }) => {
    // Arrange : violations relevées par la console et par l'événement DOM.
    const violations: string[] = [];
    page.on('console', (message) => {
      if (message.type() === 'error' && message.text().includes('Content Security Policy')) {
        violations.push(message.text());
      }
    });
    await page.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', (event) => {
        (window as unknown as { cspViolations?: string[] }).cspViolations ??= [];
        (window as unknown as { cspViolations: string[] }).cspViolations.push(
          `${event.violatedDirective} ${event.blockedURI}`,
        );
      });
    });
    const collect = async (): Promise<void> => {
      violations.push(
        ...(await page.evaluate(
          () => (window as unknown as { cspViolations?: string[] }).cspViolations ?? [],
        )),
      );
    };

    // Act : pages publiques, puis pages réservées après inscription.
    for (const path of ['/connexion', '/connexion/lien', '/inscription', '/mot-de-passe/oubli']) {
      const response = await page.goto(path);
      expect(response?.headers()['content-security-policy'], path).toContain("'strict-dynamic'");
      await expect(page.getByRole('button').first()).toBeVisible();
      await collect();
    }
    await signUpAndConfirm(page, newTestEmail('csp'));
    await collect();
    await choosePseudo(page, newTestPseudo('csp'));
    await collect();
    await page.goto('/mot-de-passe/nouveau');
    await collect();

    // Assert
    expect(violations).toEqual([]);
  });
});

test.describe('appareils', () => {
  test('une ligne devices par session, visible seulement depuis sa session (RLS)', async ({
    page,
    context,
    browser,
    baseURL,
  }) => {
    // Arrange : un compte connecté sur deux appareils, et un autre compte.
    const email = newTestEmail('appareils');
    await createSignedOutAccount(page, email, newTestPseudo('appareils'));
    expect(await attemptSignIn(page, email, TEST_PASSWORD)).toBeNull();
    const second = await openOtherDevice(browser, baseURL);
    expect(await attemptSignIn(second.page, email, TEST_PASSWORD)).toBeNull();
    const stranger = await openOtherDevice(browser, baseURL);
    await signUpAndConfirm(stranger.page, newTestEmail('appareils-autre'));

    // Act : plusieurs pages dans la même session, puis lecture par l'API REST.
    await page.goto('/espace');
    await page.reload();
    const listDevices = async (token: string, query = '') => {
      const response = await fetch(
        `${SUPABASE_URL}/rest/v1/devices?select=user_id,session_id,platform,name${query}`,
        { headers: { apikey: ANON_KEY, Authorization: `Bearer ${token}` } },
      );
      expect(response.ok).toBe(true);
      return (await response.json()) as {
        user_id: string;
        session_id: string | null;
        platform: string;
        name: string;
      }[];
    };
    const firstToken = await readAccessToken(context);
    const secondToken = await readAccessToken(second.context);
    const firstIdentity = sessionIdentity(firstToken);
    const secondIdentity = sessionIdentity(secondToken);
    const fromFirst = await listDevices(firstToken);
    const fromSecond = await listDevices(secondToken);
    const fromStranger = await listDevices(
      await readAccessToken(stranger.context),
      `&user_id=eq.${firstIdentity.userId}`,
    );
    // Anonyme : aucun droit sur la table (refus, pas une liste vide).
    const anonymous = await fetch(`${SUPABASE_URL}/rest/v1/devices?select=id`, {
      headers: { apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}` },
    });

    // Assert : le premier appareil est VÉRIFIÉ (clés créées, étape 3c-1) : il
    // voit les appareils de son compte, y compris celui de la seconde session
    // et l'historique détaché (ADR 0008). Le second, non vérifié, ne voit que
    // la ligne de sa propre session.
    expect(firstIdentity.sessionId).not.toBe(secondIdentity.sessionId);
    expect(fromFirst.every((device) => device.user_id === firstIdentity.userId)).toBe(true);
    expect(fromFirst.map((device) => device.session_id)).toEqual(
      expect.arrayContaining([firstIdentity.sessionId, secondIdentity.sessionId]),
    );
    expect(fromFirst.find((device) => device.session_id === firstIdentity.sessionId)).toEqual({
      user_id: firstIdentity.userId,
      session_id: firstIdentity.sessionId,
      platform: 'web',
      name: expect.stringMatching(/^Chrome/) as unknown as string,
    });
    expect(fromSecond).toHaveLength(1);
    expect(fromSecond[0]?.session_id).toBe(secondIdentity.sessionId);
    // Assert : ni un autre compte ni un anonyme ne voient ces appareils.
    expect(fromStranger).toEqual([]);
    expect([401, 403]).toContain(anonymous.status);

    await second.context.close();
    await stranger.context.close();
  });
});

test.describe('durées plancher (énumération par le temps de réponse)', () => {
  /**
   * Mesure la durée de l'action serveur déclenchée par un clic.
   *
   * @param page - Page Playwright.
   * @param path - Page du formulaire (l'action serveur y répond en POST).
   * @param submit - Envoi du formulaire.
   * @returns La durée, en millisecondes, entre l'envoi et la réponse.
   */
  async function timeServerAction(
    page: Page,
    path: string,
    submit: () => Promise<void>,
  ): Promise<number> {
    const response = page.waitForResponse(
      (candidate) =>
        candidate.request().method() === 'POST' && new URL(candidate.url()).pathname === path,
    );
    const startedAt = Date.now();
    await submit();
    await response;
    return Date.now() - startedAt;
  }

  test('un refus de connexion dure au moins 1 s, compte existant ou non', async ({ page }) => {
    // Arrange
    const email = newTestEmail('duree-connexion');
    await createSignedOutAccount(page, email, newTestPseudo('duree'));

    // Act
    const durations: number[] = [];
    for (const target of [email, newTestEmail('duree-connexion-inconnu')]) {
      await page.goto('/connexion');
      await page.getByLabel('Adresse email').fill(target);
      await page.getByLabel('Mot de passe').fill(WRONG_PASSWORD);
      durations.push(
        await timeServerAction(page, '/connexion', () =>
          page.getByRole('button', { name: 'Se connecter' }).click(),
        ),
      );
      await expect(page.getByRole('main').getByRole('alert')).toContainText(REJECTED_MESSAGE);
    }

    // Assert
    for (const duration of durations) {
      expect(duration).toBeGreaterThanOrEqual(1000);
    }
  });

  test('une demande de lien dure au moins 2,5 s, compte existant ou non', async ({ page }) => {
    // Arrange
    const email = newTestEmail('duree-lien');
    await createSignedOutAccount(page, email, newTestPseudo('duree-lien'));

    // Act
    const durations: number[] = [];
    const messages: (string | null)[] = [];
    for (const target of [email, newTestEmail('duree-lien-inconnu')]) {
      await page.goto('/mot-de-passe/oubli');
      await page.getByLabel('Adresse email').fill(target);
      durations.push(
        await timeServerAction(page, '/mot-de-passe/oubli', () =>
          page.getByRole('button', { name: 'Envoyer le lien' }).click(),
        ),
      );
      const status = page.getByRole('main').getByRole('status');
      await expect(status).toBeVisible();
      messages.push(await status.textContent());
    }

    // Assert
    for (const duration of durations) {
      expect(duration).toBeGreaterThanOrEqual(2500);
    }
    expect(messages[0]).toBe(messages[1]);
  });
});

test.describe('routes de GoTrue détournables', () => {
  test('une session ordinaire ne change pas le mot de passe sans le mot de passe actuel', async ({
    page,
    context,
  }) => {
    // Arrange : session ouverte par mot de passe (cas d'un cookie volé).
    const email = newTestEmail('put-user');
    await createSignedOutAccount(page, email, newTestPseudo('put-user'));
    expect(await attemptSignIn(page, email, TEST_PASSWORD)).toBeNull();
    const accessToken = await readAccessToken(context);
    const updateUser = (body: Record<string, string>) =>
      fetch(`${SUPABASE_URL}/auth/v1/user`, {
        method: 'PUT',
        headers: {
          apikey: ANON_KEY,
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });

    // Act
    const withoutCurrent = await updateUser({ password: 'mot de passe du voleur 2026' });
    const withWrongCurrent = await updateUser({
      password: 'mot de passe du voleur 2026',
      current_password: 'pas le bon mot de passe',
    });

    // Assert : refusés, et l'ancien mot de passe ouvre toujours le compte.
    expect(withoutCurrent.ok).toBe(false);
    expect(withWrongCurrent.ok).toBe(false);
    await signOut(page);
    expect(await attemptSignIn(page, email, TEST_PASSWORD)).toBeNull();
  });
});
