/**
 * Protection CSRF des actions serveur de Next.js (étape 8d-1, ADR 0043).
 *
 * Pourquoi ce test : le scan OWASP ZAP signale les formulaires des actions
 * serveur comme « sans jeton anti-CSRF » (règle 10202). Lueur s'appuie sur la
 * protection native de Next.js (l'en-tête `Origin` doit désigner l'hôte de la
 * requête) et sur des cookies de session `SameSite=Lax`, documentées dans
 * SECURITY.md. L'alerte n'est déclassée dans `zap/plan.yaml` que parce que ce
 * test prouve la protection, sur de vraies actions qui modifient des données.
 *
 * Deux chemins d'envoi, deux scénarios :
 * - avec JavaScript (`/reglages/notifications`) : l'action part en `fetch`
 *   avec l'en-tête `Next-Action` ;
 * - sans JavaScript (`/reglages/securite`, « Déconnecter tous mes
 *   appareils », le formulaire même que ZAP signale) : le navigateur envoie
 *   le formulaire multipart natif, sans `Next-Action`.
 * Dans les deux cas, la requête est capturée (non envoyée), puis rejouée avec
 * la session du compte :
 * - depuis une origine étrangère, puis avec `Origin: null` (iframe isolée,
 *   redirection, `data:`) : refusée, rien ne change ;
 * - depuis la bonne origine (témoin) : acceptée, ce qui prouve que le rejeu
 *   lui-même est valide et que les refus viennent bien du contrôle d'origine.
 *
 * Pourquoi pas de cas « sans en-tête Origin » : Next.js l'accepte (avec un
 * avertissement), mais un navigateur envoie toujours `Origin` sur un POST
 * d'une autre origine ; une requête sans `Origin` ne vient pas d'une page
 * tierce, et le cookie `SameSite=Lax` n'accompagnerait de toute façon pas un
 * POST intersite.
 */
import { expect, test, type APIResponse, type Page, type Request } from '@playwright/test';

import {
  assignUniqueIp,
  choosePseudo,
  newTestPseudo,
  readAccessToken,
  sessionIdentity,
  signUpAndConfirm,
} from './support/auth-flows';
import { newTestEmail } from './support/local-stack';
import { runSql, sqlUuid } from './support/photo-flows';

/** Page des préférences de notification. */
const NOTIFICATIONS_PAGE = '/reglages/notifications';

/** Page de sécurité (formulaires d'actions serveur à amélioration progressive). */
const SECURITY_PAGE = '/reglages/securite';

/** Case de la préférence d'email (cochée par défaut). */
const CHECKBOX_LABEL = 'Recevoir un email le jour où une case s’ouvre';

/** Origine d'un site tiers qui tenterait l'attaque. */
const FOREIGN_ORIGIN = 'https://attaquant.example';

/** Origine opaque envoyée par une iframe isolée ou une page `data:`. */
const OPAQUE_ORIGIN = 'null';

/** En-têtes conservés lors d'un rejeu (ni cookie ni origine). */
const REPLAYED_HEADERS = ['next-action', 'next-router-state-tree', 'content-type', 'accept'];

/**
 * Intercepte le prochain POST vers `pathname` sans le laisser partir.
 *
 * Pourquoi abandonner la requête : l'action ne doit s'exécuter qu'au rejeu,
 * pour que chaque cas parte du même état.
 *
 * @param page - Page qui va soumettre le formulaire.
 * @param pathname - Chemin de la page du formulaire.
 * @param submit - Gestes qui déclenchent l'envoi.
 * @returns La requête capturée.
 */
async function captureFormPost(
  page: Page,
  pathname: string,
  submit: () => Promise<void>,
): Promise<Request> {
  const captured: Request[] = [];
  await page.route(
    (url) => url.pathname === pathname,
    async (route) => {
      const request = route.request();
      if (request.method() === 'POST') {
        captured.push(request);
        await route.abort();
        return;
      }
      await route.continue();
    },
  );
  await submit();
  await expect.poll(() => captured.length, { timeout: 15_000 }).toBe(1);
  await page.unrouteAll({ behavior: 'wait' });
  const [request] = captured;
  if (request === undefined) {
    throw new Error('Aucun envoi capturé.');
  }
  return request;
}

/**
 * Prépare le rejeu d'une requête capturée, avec la session de la page.
 *
 * @param page - Page dont le contexte porte les cookies de session.
 * @param request - Requête capturée par `captureFormPost`.
 * @returns L'origine envoyée par le navigateur, les en-têtes rejoués et une
 *   fonction de rejeu.
 */
async function replayer(
  page: Page,
  request: Request,
): Promise<{
  readonly sameOrigin: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly replay: (origin: string) => Promise<APIResponse>;
}> {
  const original = await request.allHeaders();
  const headers = Object.fromEntries(
    Object.entries(original).filter(([name]) => REPLAYED_HEADERS.includes(name.toLowerCase())),
  );
  // Origine envoyée par le navigateur (absente : chaîne vide).
  const sameOrigin = original['origin'] ?? '';
  const replay = (origin: string): Promise<APIResponse> =>
    page.context().request.post(request.url(), {
      headers: { ...headers, origin },
      data: request.postDataBuffer() ?? Buffer.alloc(0),
      maxRedirects: 0,
    });
  return { sameOrigin, headers, replay };
}

test('une action serveur (fetch) rejouée depuis une autre origine est refusée', async ({
  page,
  context,
}) => {
  // Création du compte (Argon2id) : délai triplé, la suite tournant en parallèle.
  test.slow();

  // Arrange : compte complet, préférence par défaut (vraie).
  await assignUniqueIp(context);
  await signUpAndConfirm(page, newTestEmail('csrf'));
  await choosePseudo(page, newTestPseudo('csrf'));
  const userId = sessionIdentity(await readAccessToken(context)).userId;
  const preference = (): string =>
    runSql(
      `select notify_by_email::text from public.profiles where user_id = '${sqlUuid(userId)}';`,
    );
  expect(preference()).toBe('true');

  // Arrange : capture de l'action « décocher puis enregistrer ».
  await page.goto(NOTIFICATIONS_PAGE);
  const action = await captureFormPost(page, NOTIFICATIONS_PAGE, async () => {
    await page.getByRole('checkbox', { name: CHECKBOX_LABEL }).uncheck();
    await page.getByRole('button', { name: 'Enregistrer' }).click();
  });
  const { sameOrigin, headers, replay } = await replayer(page, action);
  expect(headers['next-action']).toBeTruthy();
  expect(sameOrigin).toBe(new URL(action.url()).origin);

  // Act + Assert : origine étrangère puis opaque → refus, rien ne change.
  for (const origin of [FOREIGN_ORIGIN, OPAQUE_ORIGIN]) {
    const refused = await replay(origin);
    expect(refused.ok(), `origine ${origin}`).toBe(false);
    expect(preference()).toBe('true');
  }

  // Act + Assert (témoin) : même rejeu depuis la bonne origine → accepté.
  const legitimate = await replay(sameOrigin);
  expect(legitimate.ok()).toBe(true);
  await expect.poll(preference).toBe('false');
});

test('un formulaire d’action serveur envoyé sans JavaScript depuis une autre origine est refusé', async ({
  browser,
  page,
  context,
}) => {
  test.slow();

  // Arrange : compte complet, une session ouverte.
  await assignUniqueIp(context);
  await signUpAndConfirm(page, newTestEmail('csrf-nojs'));
  await choosePseudo(page, newTestPseudo('csrf-nojs'));
  const userId = sessionIdentity(await readAccessToken(context)).userId;
  const sessions = (): number =>
    Number(runSql(`select count(*) from auth.sessions where user_id = '${sqlUuid(userId)}';`));
  expect(sessions()).toBeGreaterThan(0);

  // Arrange : même session dans un navigateur sans JavaScript, où le bouton
  // envoie le formulaire multipart natif.
  const noJs = await browser.newContext({
    javaScriptEnabled: false,
    storageState: await context.storageState(),
  });
  await assignUniqueIp(noJs);
  const noJsPage = await noJs.newPage();
  // Pourquoi réécrire la réponse : `/reglages` a un `loading.tsx`, la page
  // arrive donc en flux dans un bloc `<div hidden id="S:…">` que seul un
  // script révèle. Sans JavaScript, le bouton resterait invisible. On retire
  // uniquement l'attribut `hidden` : le formulaire est celui produit par le
  // serveur, inchangé (un attaquant, lui, écrirait son propre formulaire).
  await noJsPage.route(
    (url) => url.pathname === SECURITY_PAGE,
    async (route) => {
      if (route.request().method() !== 'GET') {
        await route.fallback();
        return;
      }
      const response = await route.fetch();
      const body = (await response.text()).replaceAll('<div hidden id="S:', '<div id="S:');
      await route.fulfill({ response, body });
    },
  );
  await noJsPage.goto(SECURITY_PAGE);
  await noJsPage.unrouteAll({ behavior: 'wait' });
  const submission = await captureFormPost(noJsPage, SECURITY_PAGE, async () => {
    await noJsPage.getByRole('button', { name: 'Déconnecter tous mes appareils' }).click();
  });
  const { sameOrigin: sentOrigin, headers, replay } = await replayer(noJsPage, submission);
  // Constat : avec `Referrer-Policy: no-referrer` (security-headers.ts),
  // Chromium envoie `Origin: null` même pour un formulaire du même site ;
  // Next.js le refuse, donc sans JavaScript ces formulaires n'aboutissent pas.
  // Plus strict, sans risque ; le témoin rejoue donc avec l'origine réelle de
  // la page pour prouver que le rejeu est valide.
  expect(sentOrigin).toBe(OPAQUE_ORIGIN);
  const sameOrigin = new URL(submission.url()).origin;
  // Chemin « sans JavaScript » : aucun en-tête Next-Action, corps multipart.
  expect(headers['next-action']).toBeUndefined();
  expect(headers['content-type']).toMatch(/^multipart\/form-data/);

  // Act + Assert : origine étrangère puis opaque → refus, sessions intactes.
  for (const origin of [FOREIGN_ORIGIN, OPAQUE_ORIGIN]) {
    const refused = await replay(origin);
    expect(refused.ok(), `origine ${origin}`).toBe(false);
    expect(sessions()).toBeGreaterThan(0);
  }

  // Act + Assert (témoin) : bonne origine → action exécutée (redirection
  // vers la connexion), toutes les sessions sont fermées.
  const legitimate = await replay(sameOrigin);
  expect(legitimate.status()).toBeLessThan(400);
  await expect.poll(sessions).toBe(0);
  await noJs.close();
});
