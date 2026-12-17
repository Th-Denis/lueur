/**
 * Tests end-to-end de la passkey proposée par défaut à l'inscription
 * (ADR 0045), suivie du kit de secours obligatoire (ADR 0046), contre la pile
 * Supabase locale et le build de production, avec l'authentificateur WebAuthn
 * VIRTUEL de Chromium (voir e2e/support/passkey-flows.ts : pourquoi
 * `localhost`, comment l'authentificateur est simulé).
 *
 * Couvre :
 * - « Créer mes clés » → « Protégez vos clés avec une passkey » → « Activer
 *   la passkey » → « Enregistrez votre kit de secours » (texte adapté : la
 *   passkey existe) → kit téléchargé → espace ; la phrase n'est jamais
 *   affichée à l'écran ; en base, une enveloppe v1 de 169 octets qui n'est
 *   pas un clair ; AUCUNE phrase gardée dans le coffre (plus de « Plus
 *   tard ») ; aucun bandeau de rappel ;
 * - la sortie PRF (sonde de test, gardée avant de quitter la page) et les
 *   12 mots du kit n'apparaissent dans AUCUNE requête POST ;
 * - refus : « Continuer sans passkey » mène au kit, sans aucune passkey en
 *   base ;
 * - enregistrement de la passkey coupé après la publication (relecture
 *   ADR 0045, N3) : l'espace est atteint quand même (le kit est déjà remis),
 *   aucune passkey en base.
 *
 * Non couvert ici : l'appareil sans PRF (aucun authentificateur : passage
 * direct au kit, couvert par e2e/recovery-kit.spec.ts).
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
import { KIT_HEADING, saveKitAndContinue } from './support/recovery-kit-flows';
import {
  addVirtualAuthenticator,
  leakForms,
  LOCAL_ORIGIN,
  moveSessionToLocalhost,
  PRF_PROBE,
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
 * @returns L'identifiant du compte.
 */
async function openKeySetupWithAuthenticator(
  page: Page,
  context: BrowserContext,
  baseURL: string | undefined,
  label: string,
): Promise<string> {
  const email = newTestEmail(label);
  await signUpAndConfirm(page, email);
  await submitPseudo(page, newTestPseudo(label));
  await expect(page).toHaveURL(/\/bienvenue\/cles$/);
  await moveSessionToLocalhost(context, baseURL);
  await addVirtualAuthenticator(page, true);
  await page.goto(`${LOCAL_ORIGIN}/bienvenue/cles`);
  await page.getByRole('button', { name: 'Créer mes clés' }).click();
  // Argon2id (64 Mio) dans un Web Worker : quelques secondes.
  await expect(
    page.getByRole('heading', { name: 'Protégez vos clés avec une passkey' }),
  ).toBeVisible({ timeout: 30_000 });
  return userIdOf(email);
}

test.describe('passkey proposée par défaut à l’inscription, puis kit de secours', () => {
  test('passkey puis kit : enveloppe en base, aucune phrase gardée ni affichée, aucun bandeau', async ({
    page,
    context,
    baseURL,
  }) => {
    test.slow();
    const userId = await openKeySetupWithAuthenticator(page, context, baseURL, 'pk-kit');

    // Act : passkey, puis kit.
    await page.getByRole('button', { name: 'Activer la passkey' }).click();
    await expect(page.getByRole('heading', { name: KIT_HEADING })).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByText('Si vous perdez à la fois vos appareils')).toBeVisible();
    await saveKitAndContinue(page);

    // Assert : la phrase n'a jamais été affichée ; une enveloppe v1 chiffrée
    // en base ; aucune phrase gardée sur l'appareil.
    await expect(page.locator('.recovery-phrase li')).toHaveCount(0);
    const stored = storedPasskeys(userId);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatch(new RegExp(`^${String(ENVELOPE_BYTES)}\\|1\\|[A-Za-z0-9_-]+\\|f$`));
    expect(await hasPendingPhraseSlot(page, userId)).toBe(false);

    // Assert : aucun rappel de phrase, ni dans l'espace ni sur les rubriques.
    await expect(page.getByText('Notez votre phrase de récupération')).toHaveCount(0);
    await page.goto(`${LOCAL_ORIGIN}/calendriers`);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByText('Notez votre phrase de récupération')).toHaveCount(0);
  });

  test('aucune requête de l’inscription ne transporte la sortie PRF ni un mot du kit', async ({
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
    await openKeySetupWithAuthenticator(page, context, baseURL, 'pk-leak');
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
    const words = await saveKitAndContinue(page);

    // Assert : au moins une sortie PRF de 32 octets lue, et dans aucun corps ;
    // aucun mot du kit non plus (tel quel ou en UTF-8 lu octet par octet).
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
    for (const word of words) {
      const utf8AsLatin1 = Buffer.from(word, 'utf8').toString('latin1');
      for (const body of bodies) {
        expect(body).not.toContain(word);
        expect(body).not.toContain(utf8AsLatin1);
      }
    }
  });

  test('enregistrement de la passkey impossible après la publication : espace atteint, aucune passkey en base', async ({
    page,
    context,
    baseURL,
  }) => {
    test.slow();
    const userId = await openKeySetupWithAuthenticator(page, context, baseURL, 'pk-echec');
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
    await saveKitAndContinue(page);

    // Assert : rien en base, aucune phrase gardée (le kit est le secours).
    expect(storedPasskeys(userId)).toEqual([]);
    expect(await hasPendingPhraseSlot(page, userId)).toBe(false);
    await page.unrouteAll({ behavior: 'wait' });
  });

  test('refus de la passkey : kit de secours, aucune passkey en base', async ({
    page,
    context,
    baseURL,
  }) => {
    test.slow();
    const userId = await openKeySetupWithAuthenticator(page, context, baseURL, 'pk-refus');

    // Act.
    await page.getByRole('button', { name: 'Continuer sans passkey' }).click();

    // Assert : l'étape du kit s'affiche (texte sans passkey), rien n'est
    // enregistré.
    await expect(page.getByRole('heading', { name: KIT_HEADING })).toBeVisible();
    await expect(page.getByText('Si vous perdez cet appareil, c’est le seul moyen')).toBeVisible();
    await saveKitAndContinue(page);
    expect(storedPasskeys(userId)).toEqual([]);
  });
});
