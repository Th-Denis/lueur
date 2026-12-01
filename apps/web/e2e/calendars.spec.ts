/**
 * Tests end-to-end des calendriers et de leurs destinataires (étape 5c-1,
 * ADR 0016), contre la pile Supabase locale et le build de production.
 *
 * Couvre :
 * - propriétaire seul : création depuis « /calendriers » (lien depuis
 *   « /espace »), redirection vers « /calendriers/<UUID v7> », titre
 *   déchiffré dans le navigateur sur la page et dans la liste ; renommage
 *   (révision 2 en base) ; suppression après confirmation, puis 404 ;
 * - règle 1 : aucune requête POST envoyée pendant la création et le
 *   renommage ne contient le titre en clair (UTF-8, échappement JSON,
 *   base64) ;
 * - saisie refusée dans le navigateur (81 caractères, forçage U+202E) :
 *   message affiché, aucune action serveur envoyée ;
 * - destinataires : un contact non vérifié est signalé, ajouté, présent en
 *   base, puis retiré ; une vérification enregistrée qui ne correspond plus
 *   (signature quelconque) donne « clé changée » et bloque l'ajout (D4) ;
 * - IDOR : un autre compte reçoit la MÊME 404 pour le calendrier du
 *   propriétaire, un identifiant inexistant et un identifiant mal formé ; il
 *   rejoue les actions « supprimer » et « retirer » avec les identifiants du
 *   propriétaire : refus neutre `not_found`, sans effet ; témoin : la même
 *   action rejouée par le propriétaire aboutit ;
 * - épinglage local des clés (relecture 5c-1, B1) : vérification effacée par
 *   le serveur → « clé changée » et ajout bloqué ; clé active d'un
 *   destinataire remplacée en silence → « clé changée », ajout et renommage
 *   bloqués ;
 * - gardes : sans session → connexion ; appareil non vérifié → page des clés.
 *
 * Serveur malveillant simulé : la clé service_role (clé de DÉVELOPPEMENT de
 * la pile locale, jamais utilisée par le site testé) n'a aucun droit sur
 * `contacts` ni `user_keys` (droits par défaut retirés, migration de base) et
 * aucune fonction n'efface une vérification ni ne remplace une clé. Les
 * scénarios B1 passent donc par `psql` dans le conteneur Postgres local
 * (superutilisateur), exactement le pouvoir d'un serveur compromis.
 *
 * Non couvert ici : le compteur `calendar_change` et les plafonds (unitaire
 * et pgTAP 032 à 035), la révision minimale retenue dans le navigateur
 * (unitaire, `title-copies.test.ts`), la vue destinataire (étape 7).
 */
import { execFileSync } from 'node:child_process';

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
import { openAddRecipients, openCalendarCreation } from './support/photo-flows';

/** Clés de développement de la pile locale. */
const LOCAL_KEYS = localSupabaseEnvironment({ siteUrl: 'http://127.0.0.1' });
const ANON_KEY = LOCAL_KEYS['SUPABASE_ANON_KEY'] ?? '';
const SERVICE_ROLE_KEY = LOCAL_KEYS['SUPABASE_SERVICE_ROLE_KEY'] ?? '';

/** Conteneur Postgres de la pile locale (`supabase_db_<project_id>`, config.jsonc). */
const DB_CONTAINER = 'supabase_db_lueur';

/** Pages. */
const CALENDARS_PAGE = '/calendriers';
const CONTACTS_PAGE = '/contacts';
/** Forme d'un UUID v7 canonique. */
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** UUID quelconque (identifiants de comptes). */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Message unique d'un titre refusé. */
const INVALID_TITLE =
  'Donnez un titre de 1 à 80 caractères, sans caractère invisible ni de contrôle.';
/** Notes d'état d'un contact sur la page d'un calendrier. */
const UNVERIFIED_NOTE = '(clés non vérifiées)';
const VERIFIED_NOTE = '(clés vérifiées)';
const CHANGED_NOTE = '(clé changée : à vérifier de nouveau avant tout partage)';
/** Message d'un renommage bloqué par la clé d'un destinataire. */
const RENAME_BLOCKED = 'La clé d’un destinataire a changé ou est illisible';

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
 * Rend deux comptes contacts : l'invitant invite par pseudo, l'invité accepte.
 *
 * @param inviter - Page de l'invitant.
 * @param invitee - Page de l'invité.
 * @param inviteePseudo - Pseudo de l'invité.
 * @param inviterPseudo - Pseudo de l'invitant (pour trouver l'invitation).
 */
async function becomeContacts(
  inviter: Page,
  invitee: Page,
  inviteePseudo: string,
  inviterPseudo: string,
): Promise<void> {
  await inviter.goto(CONTACTS_PAGE);
  await inviter.getByLabel('Email ou pseudo').fill(inviteePseudo);
  await inviter.getByRole('button', { name: 'Inviter', exact: true }).click();
  await expect(inviter.getByRole('main').getByRole('status')).not.toBeEmpty();
  await invitee.goto(CONTACTS_PAGE);
  await invitee
    .locator('.contact-list__item')
    .filter({ hasText: inviterPseudo })
    .getByRole('button', { name: 'Accepter' })
    .click();
  await expect(invitee.getByRole('main').getByRole('status')).toHaveText('Invitation acceptée.');
}

/**
 * Crée un calendrier depuis « /calendriers » et attend sa page.
 *
 * @param page - Page Playwright.
 * @param title - Titre saisi.
 * @returns L'identifiant du calendrier (tiré de l'URL).
 */
async function createCalendar(page: Page, title: string): Promise<string> {
  await page.goto(CALENDARS_PAGE);
  await openCalendarCreation(page);
  await page.getByLabel('Titre du nouveau calendrier').fill(title);
  await page.getByRole('button', { name: 'Créer le calendrier' }).click();
  await expect(page).toHaveURL(/\/calendriers\/[0-9a-f-]{36}$/, { timeout: 15_000 });
  const calendarId = new URL(page.url()).pathname.split('/').pop() ?? '';
  expect(calendarId).toMatch(UUID_V7);
  return calendarId;
}

/**
 * Titre affiché en tête de la page d'un calendrier (ouvert dans le navigateur).
 *
 * @param page - Page Playwright (sur la page du calendrier).
 * @returns Le localisateur du titre isolé.
 */
function calendarHeading(page: Page) {
  return page.getByRole('heading', { level: 1 }).locator('bdi.calendar-title');
}

/**
 * Élément d'une liste de contacts de la page d'un calendrier.
 *
 * @param page - Page Playwright.
 * @param list - « Destinataires » ou « Contacts à ajouter ».
 * @param pseudo - Pseudo du contact.
 * @returns Le localisateur.
 */
function contactIn(page: Page, list: 'Destinataires' | 'Contacts à ajouter', pseudo: string) {
  return page
    .getByRole('list', { name: list, exact: true })
    .locator('.contact-list__item')
    .filter({ hasText: pseudo });
}

/**
 * Lit, sous RLS, une ligne de `public.calendars` visible par un compte.
 *
 * @param context - Contexte Playwright du compte.
 * @param calendarId - Calendrier.
 * @returns Les lignes visibles.
 */
async function readCalendarRows(
  context: BrowserContext,
  calendarId: string,
): Promise<{ id: string; title_revision: number; deleted_at: string | null }[]> {
  const response = await fetch(
    `${SUPABASE_URL}/rest/v1/calendars?select=id,title_revision,deleted_at&id=eq.${calendarId}`,
    { headers: { apikey: ANON_KEY, Authorization: `Bearer ${await readAccessToken(context)}` } },
  );
  expect(response.ok).toBe(true);
  return (await response.json()) as Awaited<ReturnType<typeof readCalendarRows>>;
}

/**
 * Lit, sous RLS, les destinataires d'un calendrier visibles par un compte.
 *
 * @param context - Contexte Playwright du compte.
 * @param calendarId - Calendrier.
 * @returns Les identifiants des destinataires.
 */
async function readRecipientIds(context: BrowserContext, calendarId: string): Promise<string[]> {
  const response = await fetch(
    `${SUPABASE_URL}/rest/v1/calendar_recipients?select=recipient_id&calendar_id=eq.${calendarId}`,
    { headers: { apikey: ANON_KEY, Authorization: `Bearer ${await readAccessToken(context)}` } },
  );
  expect(response.ok).toBe(true);
  return ((await response.json()) as { recipient_id: string }[]).map((row) => row.recipient_id);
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

/**
 * Exécute du SQL dans la base locale en superutilisateur : simule un serveur
 * compromis. Les valeurs interpolées sont des UUID vérifiés juste avant.
 *
 * @param sql - Instructions SQL.
 * @returns La sortie de `psql` (mode non aligné, sans en-tête).
 */
function runAsCompromisedServer(sql: string): string {
  return execFileSync(
    'docker',
    ['exec', DB_CONTAINER, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-tAc', sql],
    { encoding: 'utf8' },
  );
}

/**
 * Garde contre toute valeur inattendue avant de l'interpoler dans du SQL.
 *
 * @param value - Identifiant.
 * @returns L'identifiant, s'il a la forme d'un UUID.
 */
function sqlUuid(value: string): string {
  expect(value).toMatch(UUID);
  return value;
}

/**
 * Capture, sans l'envoyer, la prochaine action serveur de la page dont le
 * corps contient un fragment donné.
 *
 * @param page - Page Playwright.
 * @param fragment - Fragment du corps JSON (nom d'un champ).
 * @param trigger - Geste qui déclenche l'action.
 * @returns La requête capturée.
 */
async function captureAction(
  page: Page,
  fragment: string,
  trigger: () => Promise<void>,
): Promise<Request> {
  const captured: Request[] = [];
  await page.route(
    (url) => url.pathname.startsWith(CALENDARS_PAGE),
    async (route) => {
      const request = route.request();
      if (
        request.method() === 'POST' &&
        request.headers()['next-action'] !== undefined &&
        (request.postData() ?? '').includes(fragment)
      ) {
        captured.push(request);
        await route.abort();
        return;
      }
      await route.continue();
    },
  );
  await trigger();
  await expect.poll(() => captured.length, { timeout: 15_000 }).toBe(1);
  await page.unrouteAll({ behavior: 'wait' });
  const [request] = captured;
  if (request === undefined) {
    throw new Error('Aucune action capturée.');
  }
  return request;
}

/**
 * Rejoue une action capturée sous la session d'un contexte donné.
 *
 * @param request - Action capturée.
 * @param context - Contexte dont les cookies (session) sont utilisés.
 * @returns Le corps de la réponse.
 */
async function replayAction(request: Request, context: BrowserContext): Promise<string> {
  const headers = Object.fromEntries(
    Object.entries(await request.allHeaders()).filter(([name]) =>
      ['next-action', 'next-router-state-tree', 'content-type', 'accept', 'origin'].includes(
        name.toLowerCase(),
      ),
    ),
  );
  expect(headers['next-action']).toBeTruthy();
  const response = await context.request.post(request.url(), {
    headers,
    data: request.postData() ?? '',
  });
  return response.text();
}

/**
 * Formes sous lesquelles un titre pourrait fuir dans un corps de requête.
 *
 * @param title - Titre en clair.
 * @param fragment - Fragment distinctif du titre.
 * @returns Les chaînes à rechercher.
 */
function leakForms(title: string, fragment: string): string[] {
  const utf8 = Buffer.from(title, 'utf8');
  return [
    title,
    fragment,
    JSON.stringify(title).slice(1, -1),
    // Échappement JSON ASCII (« é » en é).
    JSON.stringify(title)
      .slice(1, -1)
      .replace(
        /[^\u{0020}-\u{007E}]/gu,
        (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
      ),
    encodeURIComponent(title),
    utf8.toString('base64'),
    utf8.toString('base64url'),
  ];
}

test.describe('calendriers du propriétaire', () => {
  test('création, titre déchiffré dans le navigateur, renommage, suppression ; le serveur ne reçoit jamais le titre ; saisie trompeuse refusée', async ({
    page,
    context,
  }) => {
    // Création du compte (Argon2id) : délai triplé, la suite tournant en parallèle.
    test.slow();

    // Arrange : compte vérifié, journal de toutes les requêtes POST.
    await createVerifiedAccount(page, 'cal-a');
    const posts: { url: string; actionId: string | undefined; body: Buffer }[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST') {
        posts.push({
          url: request.url(),
          actionId: request.headers()['next-action'],
          body: request.postDataBuffer() ?? Buffer.alloc(0),
        });
      }
    });
    const title = 'Avent de Zéphyrine QX7-lueur';
    const renamed = 'Noël chez Ophélie KW9-lueur';

    // Act : lien depuis l'espace.
    await page.goto('/espace');
    await page.getByRole('link', { name: 'Mes calendriers' }).click();
    await expect(page).toHaveURL(/\/calendriers$/);
    await expect(page.getByText('Vous n’avez encore aucun calendrier.')).toBeVisible();

    // Act + Assert : saisies refusées dans le navigateur, aucune action envoyée.
    const titleField = page.getByLabel('Titre du nouveau calendrier');
    const create = page.getByRole('button', { name: 'Créer le calendrier' });
    await titleField.fill('a'.repeat(81));
    await create.click();
    await expect(page.getByRole('main').getByRole('alert')).toHaveText(INVALID_TITLE);
    // Forçage droite-à-gauche (U+202E), construit sans caractère invisible dans le source.
    await titleField.fill(`Facture ${String.fromCodePoint(0x202e)}gpj.exe`);
    await create.click();
    await expect(page.getByRole('main').getByRole('alert')).toHaveText(INVALID_TITLE);
    expect(posts.filter((post) => post.actionId !== undefined)).toEqual([]);

    // Act : création.
    await titleField.fill(`  ${title}  `);
    await create.click();

    // Assert : page du calendrier (UUID v7), titre ouvert par le navigateur.
    await expect(page).toHaveURL(/\/calendriers\/[0-9a-f-]{36}$/, { timeout: 15_000 });
    const calendarId = new URL(page.url()).pathname.split('/').pop() ?? '';
    expect(calendarId).toMatch(UUID_V7);
    await expect(calendarHeading(page)).toHaveText(title);
    await expect(page.getByText('Aucun destinataire pour l’instant.')).toBeVisible();
    expect(await readCalendarRows(context, calendarId)).toEqual([
      { id: calendarId, title_revision: 1, deleted_at: null },
    ]);

    // Assert : la liste affiche le titre, déchiffré dans le navigateur.
    await page.getByRole('link', { name: 'Retour à mes calendriers' }).click();
    await expect(page).toHaveURL(/\/calendriers$/);
    const listed = page.locator('.calendar-list__item');
    await expect(listed).toHaveCount(1);
    await expect(listed.locator('bdi.calendar-title')).toHaveText(title);
    // Le titre n'est pas dans le HTML servi : seul le navigateur l'a ouvert.
    const served = await (await page.request.get(CALENDARS_PAGE)).text();
    expect(served).not.toContain('Zéphyrine');
    expect(served).toContain(calendarId);

    // Act : renommage.
    await listed.getByRole('link').click();
    await expect(calendarHeading(page)).toHaveText(title);
    // Renommage derrière le crayon (ADR 0028, D2).
    await page.getByRole('button', { name: 'Modifier le titre' }).click();
    await page.getByLabel('Nouveau titre').fill(renamed);
    await page.getByRole('button', { name: 'Renommer' }).click();

    // Assert : nouveau titre affiché, révision 2 en base.
    await expect(calendarHeading(page)).toHaveText(renamed);
    await expect
      .poll(async () => (await readCalendarRows(context, calendarId))[0]?.title_revision)
      .toBe(2);

    // Assert (règle 1) : des actions sont parties, aucune ne contient un titre.
    const actions = posts.filter((post) => post.actionId !== undefined);
    expect(actions.length).toBeGreaterThanOrEqual(2);
    expect(actions.some((post) => post.body.toString('utf8').includes('"sealedTitle"'))).toBe(true);
    for (const post of posts) {
      const bodies = [post.body.toString('utf8'), post.body.toString('latin1')];
      for (const leak of [...leakForms(title, 'Zéphyrine'), ...leakForms(renamed, 'Ophélie')]) {
        for (const body of bodies) {
          expect(body, `fuite du titre vers ${post.url}`).not.toContain(leak);
        }
      }
      expect(post.body.toString('utf8')).not.toContain('QX7-lueur');
      expect(post.body.toString('utf8')).not.toContain('KW9-lueur');
    }

    // Act : suppression, après confirmation.
    // Suppression derrière le menu « ⋮ » (ADR 0028, D4).
    await page.getByRole('button', { name: 'Plus d’actions' }).click();
    await page.getByRole('button', { name: 'Supprimer ce calendrier' }).click();
    await expect(page.getByText('La suppression est définitive')).toBeVisible();
    await page.getByRole('button', { name: 'Supprimer définitivement' }).click();

    // Assert : retour à la liste, vide ; suppression logique en base ; 404.
    await expect(page).toHaveURL(/\/calendriers$/);
    await expect(page.getByText('Vous n’avez encore aucun calendrier.')).toBeVisible();
    expect((await readCalendarRows(context, calendarId))[0]?.deleted_at).not.toBeNull();
    const gone = await page.goto(`${CALENDARS_PAGE}/${calendarId}`);
    expect(gone?.status()).toBe(404);
  });
});

test.describe('destinataires et protection IDOR', () => {
  test('ajout d’un contact non vérifié, retrait ; même 404 pour un autre compte ; actions rejouées par un autre compte sans effet ; clé changée → ajout bloqué', async ({
    page,
    context,
    browser,
    baseURL,
  }) => {
    // Trois comptes complets (Argon2id) : délai triplé.
    test.slow();

    // Arrange : A (propriétaire) et B en contact ; C (attaquant) sans lien.
    const alice = await createVerifiedAccount(page, 'cr-a');
    const other = await openOtherDevice(browser, baseURL);
    const bea = await createVerifiedAccount(other.page, 'cr-b');
    const attacker = await openOtherDevice(browser, baseURL);
    await createVerifiedAccount(attacker.page, 'cr-c');
    const aliceIdentity = sessionIdentity(await readAccessToken(context));
    const beaId = sessionIdentity(await readAccessToken(other.context)).userId;
    await becomeContacts(other.page, page, alice, bea);
    const calendarId = await createCalendar(page, 'Calendrier partagé');

    // Act : A ajoute B, signalé « non vérifié ».
    const candidate = contactIn(page, 'Contacts à ajouter', bea);
    await expect(candidate.locator('.contact-list__status')).toHaveText(UNVERIFIED_NOTE);
    await candidate.getByRole('button', { name: `Ajouter ${bea}` }).click();

    // Assert : B parmi les destinataires, à l'écran et en base.
    await expect(contactIn(page, 'Destinataires', bea)).toBeVisible();
    await expect(contactIn(page, 'Destinataires', bea).locator('.contact-list__status')).toHaveText(
      UNVERIFIED_NOTE,
    );
    expect(await readRecipientIds(context, calendarId)).toEqual([beaId]);

    // Act + Assert : C obtient la même 404 pour le calendrier de A, un
    // identifiant inexistant et un identifiant mal formé.
    const pages = [
      `${CALENDARS_PAGE}/${calendarId}`,
      `${CALENDARS_PAGE}/0190f0f0-0000-7000-8000-000000000000`,
      `${CALENDARS_PAGE}/pas-un-identifiant`,
    ];
    const seen: { status: number | undefined; text: string }[] = [];
    for (const path of pages) {
      const response = await attacker.page.goto(path);
      seen.push({
        status: response?.status(),
        text: await attacker.page.locator('body').innerText(),
      });
    }
    expect(seen[0]?.status).toBe(404);
    expect(seen[1]).toEqual(seen[0]);
    expect(seen[2]).toEqual(seen[0]);
    expect(seen[0]?.text).not.toContain(bea);

    // Arrange : capture (sans envoi) des actions « retirer » et « supprimer » de A.
    const removeCall = await captureAction(page, '"recipientId"', async () => {
      await contactIn(page, 'Destinataires', bea)
        .getByRole('button', { name: `Retirer ${bea}` })
        .click();
      // Retrait en deux temps (ADR 0028, D3).
      await contactIn(page, 'Destinataires', bea)
        .getByRole('button', { name: 'Confirmer le retrait' })
        .click();
    });
    const deleteCall = await captureAction(page, '"calendarId"', async () => {
      // Suppression derrière le menu « ⋮ » (ADR 0028, D4).
      await page.getByRole('button', { name: 'Plus d’actions' }).click();
      await page.getByRole('button', { name: 'Supprimer ce calendrier' }).click();
      await page.getByRole('button', { name: 'Supprimer définitivement' }).click();
    });
    await page.getByRole('button', { name: 'Annuler', exact: true }).click();
    expect(removeCall.postData()).toContain(calendarId);
    expect(removeCall.postData()).toContain(beaId);
    expect(deleteCall.postData()).toContain(calendarId);

    // Act : C rejoue les deux actions, avec les identifiants de A, sous sa session.
    const forgedRemove = await replayAction(removeCall, attacker.context);
    const forgedDelete = await replayAction(deleteCall, attacker.context);

    // Assert : refus neutre, rien n'a changé.
    for (const forged of [forgedRemove, forgedDelete]) {
      expect(forged).toContain('"reason":"not_found"');
      expect(forged).not.toContain('"status":"ok"');
    }
    expect(await readCalendarRows(context, calendarId)).toEqual([
      { id: calendarId, title_revision: 1, deleted_at: null },
    ]);
    expect(await readRecipientIds(context, calendarId)).toEqual([beaId]);

    // Témoin : la même action « retirer », rejouée par A, aboutit.
    expect(await replayAction(removeCall, context)).toContain('"status":"ok"');
    expect(await readRecipientIds(context, calendarId)).toEqual([]);

    // Act : de nouveau ajouté, puis retiré par l'interface.
    await page.reload();
    await contactIn(page, 'Contacts à ajouter', bea)
      .getByRole('button', { name: `Ajouter ${bea}` })
      .click();
    await expect(contactIn(page, 'Destinataires', bea)).toBeVisible();
    await contactIn(page, 'Destinataires', bea)
      .getByRole('button', { name: `Retirer ${bea}` })
      .click();
    // Retrait en deux temps (ADR 0028, D3).
    await contactIn(page, 'Destinataires', bea)
      .getByRole('button', { name: 'Confirmer le retrait' })
      .click();

    // Assert : disparu des destinataires, à l'écran et en base.
    await expect(page.getByText('Aucun destinataire pour l’instant.')).toBeVisible();
    await expect(contactIn(page, 'Contacts à ajouter', bea)).toBeVisible();
    expect(await readRecipientIds(context, calendarId)).toEqual([]);

    // Act : le serveur enregistre pour B une vérification qui ne correspond
    // pas à ses clés actives (signature quelconque de 64 octets).
    const beaKeyId = await readOwnActiveKeyId(other.context, beaId);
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
        p_signature: `\\x${'ab'.repeat(64)}`,
      }),
    });
    expect(rewrite.ok).toBe(true);
    expect(await rewrite.json()).toBe(true);

    // Assert : « clé changée », ajout impossible.
    await page.reload();
    const changed = contactIn(page, 'Contacts à ajouter', bea);
    await expect(changed.locator('.contact-list__status')).toHaveText(CHANGED_NOTE);
    await expect(changed.getByRole('button', { name: `Ajouter ${bea}` })).toBeDisabled();
    expect(await readRecipientIds(context, calendarId)).toEqual([]);
    await other.context.close();
    await attacker.context.close();
  });
});

test.describe('épinglage local des clés (relecture 5c-1, B1)', () => {
  test('vérification effacée par le serveur → clé changée ; clé d’un destinataire remplacée en silence → clé changée, ajout et renommage bloqués', async ({
    page,
    context,
    browser,
    baseURL,
  }) => {
    // Trois comptes complets (Argon2id) : délai triplé.
    test.slow();

    // Arrange : A en contact avec B et avec D.
    const alice = await createVerifiedAccount(page, 'kp-a');
    const second = await openOtherDevice(browser, baseURL);
    const bea = await createVerifiedAccount(second.page, 'kp-b');
    const third = await openOtherDevice(browser, baseURL);
    const dan = await createVerifiedAccount(third.page, 'kp-d');
    const aliceId = sessionIdentity(await readAccessToken(context)).userId;
    const beaId = sessionIdentity(await readAccessToken(second.context)).userId;
    const danId = sessionIdentity(await readAccessToken(third.context)).userId;
    await becomeContacts(second.page, page, alice, bea);
    await becomeContacts(third.page, page, alice, dan);

    // Arrange : A vérifie B en personne (numéro de sécurité).
    await page.goto(CONTACTS_PAGE);
    const beaItem = page
      .locator('.contact-list__item')
      .filter({ has: page.getByRole('button', { name: 'Retirer', exact: true }) })
      .filter({ hasText: bea });
    await beaItem.getByRole('button', { name: 'Vérifier', exact: true }).click();
    await page.getByRole('button', { name: 'Les numéros sont identiques' }).click();
    await expect(page.getByRole('main').getByRole('status')).toHaveText(`${bea} est vérifié.`);

    // Arrange : calendrier avec D pour destinataire ; B vu « vérifié » (épingle
    // vérifiée), D vu « non vérifié » (épingle de ses clés actuelles).
    const calendarId = await createCalendar(page, 'Calendrier épinglé');
    await expect(
      contactIn(page, 'Contacts à ajouter', bea).locator('.contact-list__status'),
    ).toHaveText(VERIFIED_NOTE);
    await expect(
      contactIn(page, 'Contacts à ajouter', dan).locator('.contact-list__status'),
    ).toHaveText(UNVERIFIED_NOTE);
    await contactIn(page, 'Contacts à ajouter', dan)
      .getByRole('button', { name: `Ajouter ${dan}` })
      .click();
    await expect(contactIn(page, 'Destinataires', dan)).toBeVisible();

    // Act : le serveur efface la vérification de B et remplace en silence le
    // jeu actif de D par des clés qu'il contrôle.
    runAsCompromisedServer(
      `update public.contacts set verified_key_id = null, verification_signature = null, verified_at = null
         where owner_id = '${sqlUuid(aliceId)}' and contact_id = '${sqlUuid(beaId)}';`,
    );
    runAsCompromisedServer(
      `begin;
       update public.user_keys set superseded_at = now()
         where user_id = '${sqlUuid(danId)}' and superseded_at is null;
       insert into public.user_keys (user_id, enc_public_key, sign_public_key) values (
         '${sqlUuid(danId)}',
         decode(md5(random()::text) || md5(random()::text), 'hex'),
         decode(md5(random()::text) || md5(random()::text), 'hex'));
       commit;`,
    );

    // Assert : B « clé changée » (et non « non vérifié »), ajout impossible.
    await page.reload();
    await openAddRecipients(page);
    const beaCandidate = contactIn(page, 'Contacts à ajouter', bea);
    await expect(beaCandidate.locator('.contact-list__status')).toHaveText(CHANGED_NOTE);
    await expect(beaCandidate.getByRole('button', { name: `Ajouter ${bea}` })).toBeDisabled();

    // Assert : D « clé changée » ; le renommage est bloqué dans le navigateur.
    await expect(contactIn(page, 'Destinataires', dan).locator('.contact-list__status')).toHaveText(
      CHANGED_NOTE,
    );
    const actionsSent: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.headers()['next-action'] !== undefined) {
        actionsSent.push(request.url());
      }
    });
    // Renommage derrière le crayon (ADR 0028, D2).
    await page.getByRole('button', { name: 'Modifier le titre' }).click();
    await page.getByLabel('Nouveau titre').fill('Nouveau titre pour la clé substituée');
    await page.getByRole('button', { name: 'Renommer' }).click();
    await expect(
      page.getByRole('main').getByRole('alert').filter({ hasText: RENAME_BLOCKED }),
    ).toBeVisible();
    expect(actionsSent).toEqual([]);
    expect((await readCalendarRows(context, calendarId))[0]?.title_revision).toBe(1);

    // Assert : la page des contacts montre aussi l'alerte pour B et D.
    await page.goto(CONTACTS_PAGE);
    for (const pseudo of [bea, dan]) {
      await expect(
        page
          .locator('.contact-list__item')
          .filter({ has: page.getByRole('button', { name: 'Retirer', exact: true }) })
          .filter({ hasText: pseudo })
          .locator('.contact-list__status'),
      ).toHaveText('Clé changée : à vérifier de nouveau');
    }
    await second.context.close();
    await third.context.close();
  });
});

test.describe('gardes des pages des calendriers', () => {
  test('sans session : renvoie vers la connexion', async ({ page }) => {
    for (const path of [CALENDARS_PAGE, `${CALENDARS_PAGE}/0190f0f0-0000-7000-8000-000000000000`]) {
      await page.goto(path);
      await expect(page).toHaveURL(/\/connexion$/);
    }
  });

  test('appareil non vérifié : renvoie vers la page des clés', async ({ page }) => {
    // Arrange : pseudo choisi, clés jamais créées.
    await signUpAndConfirm(page, newTestEmail('cal-sans-cles'));
    await submitPseudo(page, newTestPseudo('cal-sans-cles'));
    await expect(page).toHaveURL(/\/bienvenue\/cles$/);

    // Act + Assert
    for (const path of [CALENDARS_PAGE, `${CALENDARS_PAGE}/0190f0f0-0000-7000-8000-000000000000`]) {
      await page.goto(path);
      await expect(page).toHaveURL(/\/bienvenue\/cles$/);
    }
  });
});
