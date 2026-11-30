/**
 * Tests end-to-end de la vérification signée des clés d'un contact (étape 4c,
 * ADR 0013), contre la pile Supabase locale et le build de production.
 *
 * Couvre, dans un seul parcours à deux comptes en contact (A et B) :
 * - numéro de sécurité : A et B voient le MÊME numéro (12 groupes de 5
 *   chiffres), chacun calculé dans son navigateur ;
 * - IDOR : l'action « vérifier » de A, rejouée avec l'identifiant et le jeu de
 *   clés ACTIF d'un compte qui n'est pas son contact (C), reçoit un refus
 *   neutre (`not_found`) sans rien écrire ; la même action, intacte, aboutit
 *   (témoin) ;
 * - persistance : « Vérifié » pour A après rechargement ; B, lui, voit
 *   toujours A « Non vérifié » et ne lit pas la vérification de A (RLS) ;
 * - serveur malveillant : la signature stockée, altérée d'un seul bit par un
 *   appel `service_role` (ce que pourrait faire quiconque contrôle la base),
 *   fait afficher l'alerte « clé changée » au lieu de « Vérifié » ; une
 *   nouvelle comparaison rétablit « Vérifié ».
 *
 * Les clés de la pile locale sont des clés de DÉVELOPPEMENT, publiques et
 * identiques sur tous les postes ; la clé service_role ne sert ici qu'à
 * simuler l'altération par le serveur, jamais dans le site testé.
 *
 * Non couvert ici : la rotation des clés d'un contact (aucune fonction de
 * rotation à ce stade ; la règle « jeu actif seulement » est couverte en
 * pgTAP 031 et l'état `changed` sur keyId différent en unitaire), le compteur
 * `contact_change` (unitaire et pgTAP).
 */
import { expect, test, type BrowserContext, type Page, type Request } from '@playwright/test';

import { localSupabaseEnvironment } from '../scripts/local-supabase-config.mjs';
import {
  assignUniqueIp,
  newTestPseudo,
  openOtherDevice,
  readAccessToken,
  sessionIdentity,
  setUpKeys,
  signUpAndConfirm,
  submitPseudo,
} from './support/auth-flows';
import { newTestEmail, SUPABASE_URL } from './support/local-stack';

/** Clés de développement de la pile locale. */
const LOCAL_KEYS = localSupabaseEnvironment({ siteUrl: 'http://127.0.0.1' });
const ANON_KEY = LOCAL_KEYS['SUPABASE_ANON_KEY'] ?? '';
const SERVICE_ROLE_KEY = LOCAL_KEYS['SUPABASE_SERVICE_ROLE_KEY'] ?? '';

/** Page des contacts. */
const CONTACTS_PAGE = '/contacts';
/** Libellés de l'état de vérification d'un contact. */
const VERIFIED = 'Vérifié';
const UNVERIFIED = 'Non vérifié';
const CHANGED = 'Clé changée : à vérifier de nouveau';

test.beforeEach(async ({ context }) => {
  await assignUniqueIp(context);
});

/**
 * Inscrit un compte, choisit son pseudo et crée ses clés (appareil vérifié).
 *
 * @param page - Page Playwright.
 * @param label - Préfixe lisible (lettres minuscules, court).
 * @returns Le pseudo du compte.
 */
async function createVerifiedAccount(page: Page, label: string): Promise<string> {
  const pseudo = newTestPseudo(label);
  await signUpAndConfirm(page, newTestEmail(label));
  await submitPseudo(page, pseudo);
  await setUpKeys(page);
  return pseudo;
}

/**
 * Élément de la liste des contacts pour un pseudo.
 *
 * @param page - Page Playwright (sur /contacts).
 * @param pseudo - Pseudo du contact.
 * @returns Le localisateur.
 */
function contactItem(page: Page, pseudo: string) {
  return page
    .locator('.contact-list__item')
    .filter({ has: page.getByRole('button', { name: 'Retirer', exact: true }) })
    .filter({ hasText: pseudo });
}

/**
 * Attend l'état de vérification affiché pour un contact (calculé dans le
 * navigateur, après chargement de libsodium et du coffre).
 *
 * @param page - Page Playwright (sur /contacts).
 * @param pseudo - Pseudo du contact.
 * @param label - Libellé attendu.
 */
async function expectStatus(page: Page, pseudo: string, label: string): Promise<void> {
  await expect(contactItem(page, pseudo).locator('.contact-list__status')).toHaveText(label);
}

/**
 * Ouvre la comparaison du numéro de sécurité et le lit.
 *
 * @param page - Page Playwright (sur /contacts).
 * @param pseudo - Pseudo du contact.
 * @param button - Libellé du bouton d'ouverture.
 * @returns Les 12 groupes de 5 chiffres.
 */
async function openSafetyNumber(page: Page, pseudo: string, button: string): Promise<string[]> {
  await contactItem(page, pseudo).getByRole('button', { name: button, exact: true }).click();
  const digits = page.getByLabel(`Numéro de sécurité avec ${pseudo}`);
  await expect(digits).toBeVisible();
  const groups = (await digits.innerText()).match(/\d{5}/g) ?? [];
  expect(groups).toHaveLength(12);
  return groups;
}

/**
 * Lit, sous RLS, les lignes de contacts visibles par un compte.
 *
 * @param context - Contexte Playwright du compte.
 * @param filter - Filtre PostgREST supplémentaire.
 * @returns Les lignes visibles.
 */
async function readContactRows(
  context: BrowserContext,
  filter = '',
): Promise<
  {
    owner_id: string;
    contact_id: string;
    verified_key_id: string | null;
    verification_signature: string | null;
  }[]
> {
  const response = await fetch(
    `${SUPABASE_URL}/rest/v1/contacts?select=owner_id,contact_id,verified_key_id,verification_signature${filter}`,
    { headers: { apikey: ANON_KEY, Authorization: `Bearer ${await readAccessToken(context)}` } },
  );
  expect(response.ok).toBe(true);
  return (await response.json()) as Awaited<ReturnType<typeof readContactRows>>;
}

/**
 * Lit, sous la session du compte lui-même, l'identifiant de son jeu actif.
 *
 * @param context - Contexte Playwright du compte.
 * @param userId - Identifiant du compte.
 * @returns L'identifiant du jeu actif.
 */
async function readOwnActiveKeyId(context: BrowserContext, userId: string): Promise<string> {
  const response = await fetch(
    `${SUPABASE_URL}/rest/v1/user_keys?select=id&user_id=eq.${userId}&superseded_at=is.null`,
    { headers: { apikey: ANON_KEY, Authorization: `Bearer ${await readAccessToken(context)}` } },
  );
  expect(response.ok).toBe(true);
  const rows = (await response.json()) as { id: string }[];
  expect(rows).toHaveLength(1);
  return rows[0]?.id ?? 'absent';
}

test.describe('vérification signée des clés d’un contact', () => {
  test('même numéro des deux côtés ; IDOR refusé ; « Vérifié » persistant pour A seul ; altération par le serveur détectée', async ({
    page,
    context,
    browser,
    baseURL,
  }) => {
    // Trois comptes complets (Argon2id) : délai triplé, la suite complète
    // tournant en parallèle.
    test.slow();

    // Arrange : A et B en contact (B invite A par pseudo, A accepte), C seul.
    const alice = await createVerifiedAccount(page, 'cv-a');
    const other = await openOtherDevice(browser, baseURL);
    const bea = await createVerifiedAccount(other.page, 'cv-b');
    const third = await openOtherDevice(browser, baseURL);
    await createVerifiedAccount(third.page, 'cv-c');
    const aliceIdentity = sessionIdentity(await readAccessToken(context));
    const beaId = sessionIdentity(await readAccessToken(other.context)).userId;
    const claireId = sessionIdentity(await readAccessToken(third.context)).userId;
    const claireKeyId = await readOwnActiveKeyId(third.context, claireId);

    await other.page.goto(CONTACTS_PAGE);
    await other.page.getByLabel('Email ou pseudo').fill(alice);
    await other.page.getByRole('button', { name: 'Inviter', exact: true }).click();
    await expect(other.page.getByRole('main').getByRole('status')).not.toBeEmpty();
    await page.goto(CONTACTS_PAGE);
    await page
      .locator('.contact-list__item')
      .filter({ hasText: bea })
      .getByRole('button', { name: 'Accepter' })
      .click();
    await expect(page.getByRole('main').getByRole('status')).toHaveText('Invitation acceptée.');

    // Assert : jamais vérifiés, de part et d'autre.
    await expectStatus(page, bea, UNVERIFIED);
    await other.page.reload();
    await expectStatus(other.page, alice, UNVERIFIED);

    // Act + Assert : le MÊME numéro de sécurité sur les deux navigateurs.
    const aliceSees = await openSafetyNumber(page, bea, 'Vérifier');
    const beaSees = await openSafetyNumber(other.page, alice, 'Vérifier');
    expect(aliceSees).toEqual(beaSees);
    await other.page.getByRole('button', { name: 'Annuler', exact: true }).click();

    // Arrange : capture de l'action « vérifier » de A (bloquée, sans effet).
    const captured: Request[] = [];
    await page.route(
      (url) => url.pathname === CONTACTS_PAGE,
      async (route) => {
        const request = route.request();
        if (request.method() === 'POST' && (request.postData() ?? '').includes('"signature"')) {
          captured.push(request);
          await route.abort();
          return;
        }
        await route.continue();
      },
    );
    await page.getByRole('button', { name: 'Les numéros sont identiques' }).click();
    await expect.poll(() => captured.length, { timeout: 15_000 }).toBe(1);
    const [verifyCall] = captured as [Request];
    const body = verifyCall.postData() ?? '';
    expect(body).toContain(beaId);
    const beaKeyId = (JSON.parse(body) as [{ keyId: string }])[0].keyId;

    /**
     * Rejoue l'action capturée sous la session de A, avec un autre corps.
     *
     * @param data - Corps envoyé.
     * @returns Le corps de la réponse.
     */
    async function replay(data: string): Promise<string> {
      const headers = Object.fromEntries(
        Object.entries(await verifyCall.allHeaders()).filter(([name]) =>
          ['next-action', 'next-router-state-tree', 'content-type', 'accept', 'origin'].includes(
            name.toLowerCase(),
          ),
        ),
      );
      expect(headers['next-action']).toBeTruthy();
      const response = await context.request.post(`${baseURL ?? ''}${CONTACTS_PAGE}`, {
        headers,
        data,
      });
      return response.text();
    }

    // Act : IDOR, même action avec le compte et le jeu ACTIF de C (non-contact).
    const forged = await replay(body.replace(beaId, claireId).replace(beaKeyId, claireKeyId));

    // Assert : refus neutre, aucune relation ni vérification créée pour C.
    expect(forged).toContain('"reason":"not_found"');
    expect(forged).not.toContain('"status":"ok"');
    expect(await readContactRows(context, `&contact_id=eq.${claireId}`)).toEqual([]);
    expect((await readContactRows(context))[0]?.verified_key_id).toBeNull();

    // Act : témoin, l'action intacte aboutit.
    expect(await replay(body)).toContain('"status":"ok"');

    // Assert : « Vérifié » pour A après rechargement (revérifié par son navigateur).
    await page.unrouteAll();
    await page.reload();
    await expectStatus(page, bea, VERIFIED);
    await expect(contactItem(page, bea).getByRole('button', { name: 'Vérifier' })).toHaveCount(0);

    // Assert : B ne voit pas la vérification de A (affichage et RLS).
    await other.page.reload();
    await expectStatus(other.page, alice, UNVERIFIED);
    const beaRows = await readContactRows(other.context);
    expect(beaRows).toEqual([
      {
        owner_id: beaId,
        contact_id: aliceIdentity.userId,
        verified_key_id: null,
        verification_signature: null,
      },
    ]);
    expect(await readContactRows(other.context, `&owner_id=eq.${aliceIdentity.userId}`)).toEqual(
      [],
    );

    // Act : le serveur altère d'un bit la signature stockée de A.
    const [stored] = await readContactRows(context);
    const hex = stored?.verification_signature ?? '';
    expect(hex).toMatch(/^\\x[0-9a-f]{128}$/);
    const firstByte = Number.parseInt(hex.slice(2, 4), 16) ^ 0x01;
    const tampered = `\\x${firstByte.toString(16).padStart(2, '0')}${hex.slice(4)}`;
    const rewrite = await fetch(`${SUPABASE_URL}/rest/v1/rpc/set_contact_verification`, {
      method: 'POST',
      headers: {
        apikey: SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        p_user_id: aliceIdentity.userId,
        p_session_id: aliceIdentity.sessionId,
        p_contact_id: beaId,
        p_key_id: beaKeyId,
        p_signature: tampered,
      }),
    });
    expect(rewrite.ok).toBe(true);
    expect(await rewrite.json()).toBe(true);

    // Assert : alerte « clé changée », jamais « Vérifié ».
    await page.reload();
    await expectStatus(page, bea, CHANGED);
    await expect(page.getByRole('main').getByRole('alert')).toContainText(bea);
    await expect(page.getByRole('main').getByRole('alert')).toContainText('ont changé');

    // Act : nouvelle comparaison, nouvelle signature.
    expect(await openSafetyNumber(page, bea, 'Vérifier de nouveau')).toEqual(aliceSees);
    await page.getByRole('button', { name: 'Les numéros sont identiques' }).click();
    await expect(page.getByRole('main').getByRole('status')).toHaveText(`${bea} est vérifié.`);

    // Assert : « Vérifié » rétabli après rechargement, plus d'alerte.
    await page.reload();
    await expectStatus(page, bea, VERIFIED);
    await expect(page.getByRole('main').getByRole('alert')).toHaveCount(0);
    await other.context.close();
    await third.context.close();
  });
});
