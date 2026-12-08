/**
 * Protection CSRF des actions serveur de Next.js (étape 8d-1, ADR 0043).
 *
 * Pourquoi ce test : le scan OWASP ZAP signale les formulaires des actions
 * serveur comme « sans jeton anti-CSRF » (règle 10202). Lueur s'appuie sur la
 * protection native de Next.js (l'en-tête `Origin` doit désigner l'hôte de la
 * requête) et sur des cookies de session `SameSite=Lax`, documentées dans
 * SECURITY.md. L'alerte n'est déclassée dans `zap/plan.yaml` que parce que ce
 * test prouve la protection, sur une vraie action qui modifie des données.
 *
 * Scénario : sur `/reglages/notifications`, l'action d'enregistrement est
 * capturée (non envoyée), puis rejouée avec la session du compte :
 * - depuis une origine étrangère : refusée, la préférence ne change pas ;
 * - depuis la bonne origine (témoin) : acceptée, ce qui prouve que le rejeu
 *   lui-même est valide et que les refus viennent bien du contrôle d'origine.
 *
 * Pourquoi pas de cas « sans en-tête Origin » : un navigateur envoie toujours
 * `Origin` sur un POST d'une autre origine ; une requête sans `Origin` ne
 * vient pas d'une page tierce (et le cookie `SameSite=Lax` n'accompagnerait
 * de toute façon pas un POST intersite).
 */
import { expect, test, type Request } from '@playwright/test';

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
const SETTINGS_PAGE = '/reglages/notifications';

/** Case de la préférence d'email (cochée par défaut). */
const CHECKBOX_LABEL = 'Recevoir un email le jour où une case s’ouvre';

/** Origine d'un site tiers qui tenterait l'attaque. */
const FOREIGN_ORIGIN = 'https://attaquant.example';

test('une action serveur rejouée depuis une autre origine est refusée (CSRF)', async ({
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

  // Arrange : capture de l'action « décocher puis enregistrer », sans l'envoyer.
  await page.goto(SETTINGS_PAGE);
  const captured: Request[] = [];
  await page.route(
    (url) => url.pathname === SETTINGS_PAGE,
    async (route) => {
      const request = route.request();
      if (request.method() === 'POST' && request.headers()['next-action'] !== undefined) {
        captured.push(request);
        await route.abort();
        return;
      }
      await route.continue();
    },
  );
  await page.getByRole('checkbox', { name: CHECKBOX_LABEL }).uncheck();
  await page.getByRole('button', { name: 'Enregistrer' }).click();
  await expect.poll(() => captured.length, { timeout: 15_000 }).toBe(1);
  await page.unrouteAll({ behavior: 'wait' });
  const [action] = captured;
  if (action === undefined) {
    throw new Error('Aucune action capturée.');
  }
  const original = await action.allHeaders();
  const baseHeaders = Object.fromEntries(
    Object.entries(original).filter(([name]) =>
      ['next-action', 'next-router-state-tree', 'content-type', 'accept'].includes(
        name.toLowerCase(),
      ),
    ),
  );
  expect(baseHeaders['next-action']).toBeTruthy();
  const sameOrigin = original['origin'] ?? '';
  expect(sameOrigin).not.toBe('');
  const replay = (origin: string) =>
    context.request.post(action.url(), {
      headers: { ...baseHeaders, origin },
      data: action.postDataBuffer() ?? Buffer.alloc(0),
      maxRedirects: 0,
    });

  // Act + Assert : origine étrangère → refus, rien ne change.
  const foreign = await replay(FOREIGN_ORIGIN);
  expect(foreign.ok()).toBe(false);
  expect(preference()).toBe('true');

  // Act + Assert (témoin) : même rejeu depuis la bonne origine → accepté.
  const legitimate = await replay(sameOrigin);
  expect(legitimate.ok()).toBe(true);
  await expect.poll(preference).toBe('false');
});
