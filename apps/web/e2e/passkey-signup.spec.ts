/**
 * Tests end-to-end de la passkey proposée par défaut à l'inscription
 * (ADR 0045), contre la pile Supabase locale et le build de production, avec
 * l'authentificateur WebAuthn VIRTUEL de Chromium (voir
 * e2e/support/passkey-flows.ts : pourquoi `localhost`, comment
 * l'authentificateur est simulé).
 *
 * Couvre :
 * - passkey SYNCHRONISÉE (indicateurs BE et BS levés, comme un trousseau
 *   iCloud) : « Créer mes clés » → « Protégez vos clés avec une passkey » →
 *   « Activer la passkey » → arrivée dans l'espace sans afficher la phrase ;
 *   en base, une enveloppe v1 de 169 octets pour la passkey créée, qui n'est
 *   pas un clair ; la phrase reste gardée « à noter » dans le coffre
 *   (secours) ; rappel discret dans les réglages, aucun bandeau sur les
 *   rubriques ; la sortie PRF (sonde de test, gardée avant de quitter la
 *   page) n'apparaît dans AUCUNE requête POST ; le retrait de la dernière
 *   passkey est refusé tant que la phrase n'est pas notée, sans rien
 *   retirer en base ;
 * - passkey LIÉE À L'APPAREIL (ni BE ni BS) : passkey enregistrée, puis page
 *   de la phrase avec son explication ;
 * - refus : « Utiliser une phrase de récupération à la place » mène au
 *   parcours de la phrase, sans aucune passkey en base ;
 * - enregistrement coupé après la publication (relecture ADR 0045, N3) :
 *   page de la phrase avec son explication, aucune passkey en base, rappel
 *   insistant sur les rubriques.
 *
 * Non couvert ici : l'appareil sans PRF (aucun authentificateur : parcours
 * inchangé, couvert par e2e/keys.spec.ts et toutes les suites qui créent un
 * compte).
 */
import { expect, test, type BrowserContext, type Page } from '@playwright/test';

import {
  assignUniqueIp,
  hasPendingPhraseSlot,
  newTestPseudo,
  signUpAndConfirm,
  submitPseudo,
} from './support/auth-flows';
import { newTestEmail } from './support/local-stack';
import {
  addVirtualAuthenticator,
  leakForms,
  LOCAL_ORIGIN,
  moveSessionToLocalhost,
  PRF_PROBE,
  SECURITY_PAGE,
  storedPasskeys,
  userIdOf,
} from './support/passkey-flows';

/** Taille d'une enveloppe v1 (même taille que la sauvegarde par phrase). */
const ENVELOPE_BYTES = 169;

test.beforeEach(async ({ context }) => {
  await assignUniqueIp(context);
});

/**
 * Compte inscrit, confirmé et nommé, dont la session est déplacée sur
 * localhost, avec un authentificateur virtuel AVANT d'ouvrir « /bienvenue/cles »
 * (la page décide au chargement si elle propose la passkey).
 *
 * @param page - Page Playwright.
 * @param context - Contexte de la page.
 * @param baseURL - Adresse 127.0.0.1 du site testé.
 * @param label - Préfixe lisible de l'email et du pseudo.
 * @param backedUp - Passkeys synchronisées ou liées à l'appareil.
 * @returns L'identifiant du compte.
 */
async function openKeySetupWithAuthenticator(
  page: Page,
  context: BrowserContext,
  baseURL: string | undefined,
  label: string,
  backedUp: boolean,
): Promise<string> {
  const email = newTestEmail(label);
  await signUpAndConfirm(page, email);
  await submitPseudo(page, newTestPseudo(label));
  await expect(page).toHaveURL(/\/bienvenue\/cles$/);
  await moveSessionToLocalhost(context, baseURL);
  await addVirtualAuthenticator(page, true, backedUp);
  await page.goto(`${LOCAL_ORIGIN}/bienvenue/cles`);
  await page.getByRole('button', { name: 'Créer mes clés' }).click();
  // Argon2id (64 Mio) dans un Web Worker : quelques secondes.
  await expect(
    page.getByRole('heading', { name: 'Protégez vos clés avec une passkey' }),
  ).toBeVisible({ timeout: 30_000 });
  return userIdOf(email);
}

test.describe('passkey proposée par défaut à l’inscription', () => {
  test('passkey synchronisée : espace sans phrase affichée, enveloppe en base, rappel discret, dernier retrait bloqué', async ({
    page,
    context,
    baseURL,
  }) => {
    test.slow();

    const userId = await openKeySetupWithAuthenticator(page, context, baseURL, 'pk-sync', true);

    // Act.
    await page.getByRole('button', { name: 'Activer la passkey' }).click();

    // Assert : espace atteint, la phrase n'a jamais été affichée.
    await expect(page).toHaveURL(/\/espace$/, { timeout: 30_000 });
    await expect(page.locator('.recovery-phrase li')).toHaveCount(0);

    // Assert : une enveloppe v1 chiffrée en base, la phrase gardée en secours.
    const stored = storedPasskeys(userId);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatch(new RegExp(`^${String(ENVELOPE_BYTES)}\\|1\\|[A-Za-z0-9_-]+\\|f$`));
    expect(await hasPendingPhraseSlot(page, userId)).toBe(true);

    // Assert : rappel discret dans les réglages, aucun bandeau ailleurs.
    await expect(
      page.getByRole('link', { name: 'noter votre phrase de récupération' }),
    ).toBeVisible();
    await expect(page.getByText('Notez votre phrase de récupération')).toHaveCount(0);
    await page.goto(`${LOCAL_ORIGIN}/calendriers`);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByText('Notez votre phrase de récupération')).toHaveCount(0);

    // Act : retrait de la dernière passkey alors que la phrase n'est pas notée.
    await page.goto(`${LOCAL_ORIGIN}${SECURITY_PAGE}`);
    const list = page.getByRole('list', { name: 'Passkeys enregistrées' });
    await expect(list.getByRole('listitem')).toHaveCount(1);
    await list.getByRole('button', { name: /^Retirer/ }).click();
    await expect(page.getByText('C’est votre dernière passkey : ensuite')).toBeVisible();
    await page.getByRole('button', { name: 'Confirmer le retrait' }).click();

    // Assert : refusé, lien vers la phrase, rien retiré en base.
    await expect(page.getByRole('link', { name: 'Noter ma phrase d’abord' })).toBeVisible();
    expect(storedPasskeys(userId)).toHaveLength(1);
  });

  test('aucune requête de l’inscription ne transporte la sortie PRF', async ({
    page,
    context,
    baseURL,
  }) => {
    test.slow();

    // Arrange : sonde PRF, corps des requêtes POST de la page d'inscription.
    await page.addInitScript(PRF_PROBE);
    const bodies: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST') {
        bodies.push(request.postDataBuffer()?.toString('latin1') ?? '');
      }
    });
    await openKeySetupWithAuthenticator(page, context, baseURL, 'pk-leak', true);
    // La navigation vers l'espace remet la sonde à zéro : on garde les
    // sorties lues sur la page d'inscription avant qu'elle ne la quitte.
    const captured: string[] = [];
    await page.exposeFunction('__lueurKeepPrf', (output: string) => {
      captured.push(output);
    });
    await page.evaluate(() => {
      const outputs = (window as unknown as { __lueurPrfOutputs: string[] }).__lueurPrfOutputs;
      const keep = (window as unknown as { __lueurKeepPrf: (value: string) => void })
        .__lueurKeepPrf;
      const originalPush = outputs.push.bind(outputs);
      outputs.push = (...items: string[]) => {
        for (const item of items) {
          keep(item);
        }
        return originalPush(...items);
      };
    });

    // Act.
    await page.getByRole('button', { name: 'Activer la passkey' }).click();
    await expect(page).toHaveURL(/\/espace$/, { timeout: 30_000 });

    // Assert : au moins une sortie PRF de 32 octets lue, et dans aucun corps.
    expect(captured.length).toBeGreaterThan(0);
    const registration = bodies.filter((body) => body.includes('"envelope"'));
    expect(registration).toHaveLength(1);
    for (const output of captured) {
      expect(Buffer.from(output, 'base64url')).toHaveLength(32);
      for (const form of leakForms(output)) {
        for (const body of bodies) {
          expect(body).not.toContain(form);
        }
      }
    }
  });

  test('passkey liée à l’appareil : passkey enregistrée, puis page de la phrase avec son explication', async ({
    page,
    context,
    baseURL,
  }) => {
    test.slow();
    const userId = await openKeySetupWithAuthenticator(page, context, baseURL, 'pk-local', false);

    // Act.
    await page.getByRole('button', { name: 'Activer la passkey' }).click();

    // Assert : page de la phrase, explication, 12 mots ; passkey en base.
    await expect(page).toHaveURL(/\/espace\/phrase\?raison=passkey-locale$/, { timeout: 30_000 });
    await expect(page.getByText('elle reste sur cet appareil')).toBeVisible();
    await expect(page.locator('.recovery-phrase li')).toHaveCount(12);
    expect(storedPasskeys(userId)).toHaveLength(1);
  });

  test('enregistrement de la passkey impossible après la publication : page de la phrase, aucune passkey en base', async ({
    page,
    context,
    baseURL,
  }) => {
    test.slow();
    const userId = await openKeySetupWithAuthenticator(page, context, baseURL, 'pk-echec', true);
    // L'action d'enregistrement (seul corps qui porte une enveloppe) est
    // coupée, comme un réseau perdu juste après la vérification.
    await page.route(
      (url) => url.pathname === '/bienvenue/cles',
      async (route) => {
        const request = route.request();
        if (request.method() === 'POST' && (request.postData() ?? '').includes('"envelope"')) {
          await route.abort();
          return;
        }
        await route.continue();
      },
    );

    // Act.
    await page.getByRole('button', { name: 'Activer la passkey' }).click();

    // Assert : page de la phrase avec son explication, rien en base, rappel
    // insistant (aucune préférence « synchronisée » posée).
    await expect(page).toHaveURL(/\/espace\/phrase\?raison=passkey-echec$/, { timeout: 30_000 });
    await expect(page.getByText('Votre passkey n’a pas pu être enregistrée')).toBeVisible();
    await expect(page.locator('.recovery-phrase li')).toHaveCount(12);
    expect(storedPasskeys(userId)).toEqual([]);
    await page.unrouteAll({ behavior: 'wait' });
    await page.goto(`${LOCAL_ORIGIN}/calendriers`);
    await expect(page.getByText('Notez votre phrase de récupération')).toBeVisible();
  });

  test('refus de la passkey : parcours de la phrase, aucune passkey en base', async ({
    page,
    context,
    baseURL,
  }) => {
    test.slow();
    const userId = await openKeySetupWithAuthenticator(page, context, baseURL, 'pk-refus', true);

    // Act.
    await page
      .getByRole('button', { name: 'Utiliser une phrase de récupération à la place' })
      .click();

    // Assert : la phrase s'affiche, rien n'est enregistré.
    await expect(page.getByRole('heading', { name: 'Votre phrase de récupération' })).toBeVisible();
    await expect(page.locator('.recovery-phrase li')).toHaveCount(12);
    expect(storedPasskeys(userId)).toEqual([]);
  });
});
