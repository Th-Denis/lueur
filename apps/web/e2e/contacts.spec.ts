/**
 * Tests end-to-end des contacts et invitations (étape 4b, ADR 0013), contre la
 * pile Supabase locale et le build de production.
 *
 * Couvre :
 * - non-énumération (règle 12) : la réponse de l'action d'invitation (statut,
 *   type de contenu, corps) et la confirmation affichée sont IDENTIQUES pour
 *   un pseudo inexistant, un email inexistant, son propre pseudo, son propre
 *   email, un compte existant et un compte déjà contact ; l'invitant ne voit
 *   jamais ses invitations envoyées ;
 * - invitation par pseudo (casse libre) puis acceptation : les deux comptes
 *   se voient en contact ; aucun email à l'invitant ;
 * - email de synthèse (règle 10 ; étape 8b-1, ADR 0023, D2) : AUCUN email à
 *   l'invitation ; envoyé par la route du planificateur
 *   (`POST /api/internal/notifications/dispatch`, avec le secret), à l'invité
 *   seulement, sans lien, sans pseudo ni email de l'invitant, sans chiffre ;
 *   deux invitations rapprochées de deux comptes → UN seul email ; un second
 *   passage du planificateur → aucun email de plus ;
 * - invitation par email (casse et espaces libres) ;
 * - refus silencieux : l'invitation disparaît, l'invitant n'en voit rien, et
 *   sa réinvitation (délai de 30 jours) reçoit la même confirmation sans rien
 *   créer ;
 * - retrait : le contact disparaît des deux côtés ;
 * - gardes de « /contacts » : sans session → connexion ; sans pseudo →
 *   « /bienvenue » ; appareil non vérifié → page des clés ;
 * - IDOR : un autre compte qui rejoue l'action « accepter » ou « refuser »
 *   avec l'identifiant de l'invitation d'une victime obtient un refus neutre
 *   (`not_found`), sans effet.
 *
 * Isolation : la route du planificateur sert toutes les invitations dues de
 * la base locale ; un appel venu d'un autre test (notifications.spec.ts) peut
 * donc envoyer l'email de l'invité avant le nôtre, ou tenir le verrou
 * consultatif (réponse vide). D'où : « aucun email immédiat » est vérifié
 * comme « aucun email sans réservation du planificateur » (état en base), et
 * l'attente de l'email relance la route tant qu'il n'est pas arrivé (sans
 * risque : au plus un email par invité et par 24 h, c'est ce qui est vérifié).
 *
 * Non couvert ici : la durée constante de la réponse (mesure trop bruitée en
 * e2e ; couverte par les tests unitaires avec horloge simulée), les plafonds
 * par compte, par IP et `contact_change` (couverts en unitaire et en pgTAP),
 * l'invitation réciproque et les délais (pgTAP).
 */
import {
  expect,
  test,
  type APIRequestContext,
  type BrowserContext,
  type Page,
  type Request,
  type Response,
} from '@playwright/test';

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
import {
  countEmailsWithSubject,
  newTestEmail,
  NOTIFICATION_DISPATCH_SECRET,
  SUPABASE_URL,
  waitForEmailWithSubject,
} from './support/local-stack';
import { runSql, sqlUuid } from './support/photo-flows';

/** Clé publique de la pile locale (développement). */
const ANON_KEY =
  localSupabaseEnvironment({ siteUrl: 'http://127.0.0.1' })['SUPABASE_ANON_KEY'] ?? '';

/** Page des contacts. */
const CONTACTS_PAGE = '/contacts';
/** Sujet de l'email de synthèse des invitations. */
const INVITATION_SUBJECT = 'Lueur : nouvelle invitation';
/** Confirmation d'un envoi, identique dans tous les cas. */
const INVITATION_PROCESSED =
  'C’est noté. Si un compte Lueur correspond et peut recevoir une invitation, votre proche la verra dans « Mes contacts ».';
/** Fragment du libellé d'une invitation reçue. */
const INVITES_YOU = 'vous invite à devenir son contact';
/** Route interne du planificateur des notifications (ADR 0020, ADR 0023). */
const DISPATCH_PATH = '/api/internal/notifications/dispatch';

test.beforeEach(async ({ context }) => {
  await assignUniqueIp(context);
});

/** Compte de test vérifié. */
interface Account {
  readonly email: string;
  readonly pseudo: string;
}

/**
 * Inscrit un compte, choisit son pseudo et crée ses clés (appareil vérifié).
 *
 * @param page - Page Playwright.
 * @param label - Préfixe lisible (lettres minuscules, court).
 * @returns L'email et le pseudo du compte.
 */
async function createVerifiedAccount(page: Page, label: string): Promise<Account> {
  const email = newTestEmail(label);
  const pseudo = newTestPseudo(label);
  await signUpAndConfirm(page, email);
  await submitPseudo(page, pseudo);
  await setUpKeys(page);
  return { email, pseudo };
}

/** Réponse de l'action d'invitation, réduite à ce qui peut différer. */
interface ActionResponse {
  readonly status: number;
  readonly contentType: string;
  readonly body: string;
}

/**
 * Tient si la réponse est celle d'une action serveur de la page des contacts.
 *
 * @param response - Réponse observée.
 * @returns `true` pour un POST d'action sur « /contacts ».
 */
function isContactAction(response: Response): boolean {
  const request = response.request();
  return (
    request.method() === 'POST' &&
    new URL(response.url()).pathname === CONTACTS_PAGE &&
    request.headers()['next-action'] !== undefined
  );
}

/**
 * Invite depuis la page des contacts (déjà ouverte) et attend la
 * confirmation, identique dans tous les cas.
 *
 * @param page - Page Playwright (sur /contacts).
 * @param target - Email ou pseudo saisi.
 * @returns La réponse de l'action.
 */
async function invite(page: Page, target: string): Promise<ActionResponse> {
  await page.getByLabel('Email ou pseudo').fill(target);
  const responsePromise = page.waitForResponse(isContactAction);
  await page.getByRole('button', { name: 'Inviter', exact: true }).click();
  const response = await responsePromise;
  await expect(page.getByRole('main').getByRole('status')).toHaveText(INVITATION_PROCESSED);
  return {
    status: response.status(),
    contentType: (await response.allHeaders())['content-type'] ?? '',
    body: await response.text(),
  };
}

/**
 * Invitations reçues affichées.
 *
 * @param page - Page Playwright (sur /contacts).
 * @returns Le localisateur des invitations.
 */
function receivedInvitations(page: Page) {
  return page.locator('.contact-list__item').filter({ hasText: INVITES_YOU });
}

/**
 * Contacts affichés (éléments avec un bouton « Retirer »).
 *
 * @param page - Page Playwright (sur /contacts).
 * @returns Le localisateur des contacts.
 */
function contactItems(page: Page) {
  return page
    .locator('.contact-list__item')
    .filter({ has: page.getByRole('button', { name: 'Retirer', exact: true }) });
}

/**
 * Vérifie que la page des contacts est vide : aucune invitation reçue, aucun
 * contact, et aucune trace des pseudos donnés (invitations envoyées).
 *
 * @param page - Page Playwright.
 * @param hiddenPseudos - Pseudos qui ne doivent apparaître nulle part.
 */
async function expectEmptyContactsPage(
  page: Page,
  hiddenPseudos: readonly string[],
): Promise<void> {
  await page.goto(CONTACTS_PAGE);
  await expect(page.getByText('Aucune invitation en attente.')).toBeVisible();
  await expect(page.getByText('Vous n’avez pas encore de contact.')).toBeVisible();
  const text = await page.getByRole('main').innerText();
  for (const pseudo of hiddenPseudos) {
    expect(text).not.toContain(pseudo);
  }
}

/**
 * Appelle la route du planificateur avec le secret, et vérifie qu'elle répond.
 *
 * @param request - Client HTTP de Playwright.
 */
async function dispatchScheduledEmails(request: APIRequestContext): Promise<void> {
  const response = await request.post(DISPATCH_PATH, {
    headers: { authorization: `Bearer ${NOTIFICATION_DISPATCH_SECRET}` },
    maxRedirects: 0,
  });
  expect(response.status()).toBe(200);
}

/**
 * Relance le planificateur jusqu'à l'arrivée de l'email de synthèse d'un
 * invité (verrou tenu par un appel concurrent d'un autre test : voir
 * l'en-tête).
 *
 * @param request - Client HTTP de Playwright.
 * @param email - Adresse de l'invité.
 */
async function dispatchUntilInvitationEmail(
  request: APIRequestContext,
  email: string,
): Promise<void> {
  await expect
    .poll(
      async () => {
        const count = await countEmailsWithSubject(email, INVITATION_SUBJECT);
        if (count === 0) {
          await dispatchScheduledEmails(request);
        }
        return count;
      },
      { timeout: 30_000 },
    )
    .toBeGreaterThan(0);
}

/**
 * Indique si le planificateur a déjà réservé l'email d'invitation d'un compte
 * (`private.contact_invitation_email_state`, lu par le propriétaire).
 *
 * @param userId - Compte de l'invité.
 * @returns `true` si une réservation existe.
 */
function invitationEmailReserved(userId: string): boolean {
  return (
    runSql(
      `select count(*) from private.contact_invitation_email_state
         where invitee_id = '${sqlUuid(userId)}';`,
    ) !== '0'
  );
}

/**
 * Vérifie qu'aucun email de synthèse n'est parti À L'INVITATION : un email
 * présent doit venir d'une réservation du planificateur (appel concurrent
 * d'un autre test), jamais de l'action d'invitation.
 *
 * @param email - Adresse de l'invité.
 * @param userId - Compte de l'invité.
 */
async function expectNoEmailWithoutScheduler(email: string, userId: string): Promise<void> {
  const count = await countEmailsWithSubject(email, INVITATION_SUBJECT);
  if (count > 0) {
    expect(invitationEmailReserved(userId)).toBe(true);
  }
}

/**
 * Vérifie le contenu de l'email de synthèse (règle 10).
 *
 * @param email - Email reçu.
 * @param inviter - Compte de l'invitant, qui ne doit pas y figurer.
 */
function expectContentFreeNotice(
  email: { subject: string; text: string; html: string },
  inviter: Account,
): void {
  for (const part of [email.subject, email.text, email.html]) {
    expect(part).not.toContain(inviter.pseudo);
    expect(part).not.toContain(inviter.email);
    expect(part).not.toMatch(/https?:/i);
  }
  expect(`${email.subject}\n${email.text}`).not.toMatch(/\d/);
}

/**
 * Lit, sous RLS, les invitations reçues en attente d'un compte.
 *
 * @param context - Contexte Playwright du compte.
 * @returns Les invitations visibles.
 */
async function readReceivedInvitations(
  context: BrowserContext,
): Promise<{ id: string; status: string }[]> {
  const response = await fetch(
    `${SUPABASE_URL}/rest/v1/contact_invitations?select=id,status&status=eq.pending`,
    { headers: { apikey: ANON_KEY, Authorization: `Bearer ${await readAccessToken(context)}` } },
  );
  expect(response.ok).toBe(true);
  return (await response.json()) as { id: string; status: string }[];
}

/**
 * Lit, sous RLS, les contacts d'un compte.
 *
 * @param context - Contexte Playwright du compte.
 * @returns Les identifiants des contacts.
 */
async function readContactIds(context: BrowserContext): Promise<string[]> {
  const response = await fetch(`${SUPABASE_URL}/rest/v1/contacts?select=contact_id`, {
    headers: { apikey: ANON_KEY, Authorization: `Bearer ${await readAccessToken(context)}` },
  });
  expect(response.ok).toBe(true);
  return ((await response.json()) as { contact_id: string }[]).map((row) => row.contact_id);
}

test.describe('invitations et contacts', () => {
  test('réponse identique quel que soit le compte visé ; pseudo puis acceptation ; email de synthèse par le planificateur, sans contenu ; retrait des deux côtés', async ({
    page,
    browser,
    baseURL,
    request,
  }) => {
    // Plusieurs comptes complets (Argon2id, emails) : délai triplé, la suite
    // complète tournant en parallèle.
    test.slow();

    // Arrange : A (invitant) et B (invité), deux navigateurs.
    const alice = await createVerifiedAccount(page, 'ct-a');
    const other = await openOtherDevice(browser, baseURL);
    const bea = await createVerifiedAccount(other.page, 'ct-b');
    await page.goto(CONTACTS_PAGE);

    // Act : cas où rien n'est créé (inexistants, soi-même).
    const silent = [
      await invite(page, newTestPseudo('inconnu')),
      await invite(page, newTestEmail('inconnu')),
      await invite(page, alice.pseudo),
      await invite(page, ` ${alice.email.toUpperCase()} `),
    ];

    // Act : compte existant, pseudo saisi en majuscules (« Bea » → bea).
    const invitedAt = new Date(Date.now() - 1000);
    const existing = await invite(page, bea.pseudo.toUpperCase());

    // Assert : réponses strictement identiques (règle 12).
    expect(existing.status).toBe(200);
    for (const response of silent) {
      expect(response).toEqual(existing);
    }
    expect(existing.body).toContain('"status":"ok"');
    expect(existing.body).not.toContain(bea.pseudo);

    // Assert : l'invitant ne voit pas son invitation envoyée.
    await expectEmptyContactsPage(page, [bea.pseudo]);

    // Assert (8b-1, D2) : B voit l'invitation, mais aucun email n'est parti
    // à l'invitation (plusieurs secondes après la réponse à A).
    const beaId = sessionIdentity(await readAccessToken(other.context)).userId;
    await other.page.goto(CONTACTS_PAGE);
    const invitation = receivedInvitations(other.page);
    await expect(invitation).toHaveCount(1);
    await expectNoEmailWithoutScheduler(bea.email, beaId);

    // Act : passage du planificateur.
    await dispatchUntilInvitationEmail(request, bea.email);

    // Assert (règle 10) : un seul email de synthèse à B, sans rien de A.
    const notice = await waitForEmailWithSubject(bea.email, INVITATION_SUBJECT, {
      after: invitedAt,
    });
    expectContentFreeNotice(notice, alice);
    expect(await countEmailsWithSubject(bea.email, INVITATION_SUBJECT)).toBe(1);

    // Act : B accepte.
    await expect(invitation).toContainText(alice.pseudo);
    await invitation.getByRole('button', { name: 'Accepter' }).click();

    // Assert : B voit A en contact, plus d'invitation.
    await expect(other.page.getByRole('main').getByRole('status')).toHaveText(
      'Invitation acceptée.',
    );
    await expect(contactItems(other.page)).toHaveCount(1);
    await expect(contactItems(other.page)).toContainText(alice.pseudo);
    await expect(receivedInvitations(other.page)).toHaveCount(0);

    // Assert : A voit B en contact ; aucun email à l'invitant.
    await page.goto(CONTACTS_PAGE);
    await expect(contactItems(page)).toHaveCount(1);
    await expect(contactItems(page)).toContainText(bea.pseudo);
    expect(await countEmailsWithSubject(alice.email, INVITATION_SUBJECT)).toBe(0);

    // Act + Assert : inviter un compte déjà contact donne la même réponse.
    expect(await invite(page, bea.pseudo)).toEqual(existing);

    // Act : A retire B, après confirmation.
    await contactItems(page).getByRole('button', { name: 'Retirer', exact: true }).click();
    await page.getByRole('button', { name: 'Confirmer le retrait' }).click();

    // Assert : disparu des deux côtés.
    await expect(page.getByRole('main').getByRole('status')).toHaveText('Contact retiré.');
    await expect(contactItems(page)).toHaveCount(0);
    await expectEmptyContactsPage(other.page, [alice.pseudo]);
    await other.context.close();
  });

  test('invitation par email, deux invitations rapprochées → un seul email du planificateur, second passage sans email, refus silencieux pour l’invitant', async ({
    page,
    browser,
    baseURL,
    request,
  }) => {
    // Plusieurs comptes complets (Argon2id, emails) : délai triplé, la suite
    // complète tournant en parallèle.
    test.slow();

    // Arrange : A et C invitent B.
    const alice = await createVerifiedAccount(page, 'ce-a');
    const invitee = await openOtherDevice(browser, baseURL);
    const bea = await createVerifiedAccount(invitee.page, 'ce-b');
    const third = await openOtherDevice(browser, baseURL);
    const claire = await createVerifiedAccount(third.page, 'ce-c');

    // Act : A invite B par email (casse et espaces libres), puis C invite B
    // par pseudo, avant tout passage du planificateur.
    const invitedAt = new Date(Date.now() - 1000);
    await page.goto(CONTACTS_PAGE);
    await invite(page, `  ${bea.email.toUpperCase()} `);
    await third.page.goto(CONTACTS_PAGE);
    await invite(third.page, bea.pseudo);

    // Assert : B voit les deux invitations, sans email parti à l'invitation.
    const beaId = sessionIdentity(await readAccessToken(invitee.context)).userId;
    await invitee.page.goto(CONTACTS_PAGE);
    await expect(receivedInvitations(invitee.page)).toHaveCount(2);
    await expectNoEmailWithoutScheduler(bea.email, beaId);

    // Act : passage du planificateur.
    await dispatchUntilInvitationEmail(request, bea.email);

    // Assert : UN seul email de synthèse pour les deux invitations, sans rien
    // de A ni de C.
    const notice = await waitForEmailWithSubject(bea.email, INVITATION_SUBJECT, {
      after: invitedAt,
    });
    expectContentFreeNotice(notice, alice);
    expectContentFreeNotice(notice, claire);
    expect(await countEmailsWithSubject(bea.email, INVITATION_SUBJECT)).toBe(1);

    // Act : second passage du planificateur (la route envoie avant de
    // répondre : un email en trop serait déjà dans Mailpit).
    await dispatchScheduledEmails(request);

    // Assert : aucun email de plus ; jamais d'email aux invitants.
    expect(await countEmailsWithSubject(bea.email, INVITATION_SUBJECT)).toBe(1);
    expect(await countEmailsWithSubject(alice.email, INVITATION_SUBJECT)).toBe(0);
    expect(await countEmailsWithSubject(claire.email, INVITATION_SUBJECT)).toBe(0);

    // Act : B refuse l'invitation de A.
    await receivedInvitations(invitee.page)
      .filter({ hasText: alice.pseudo })
      .getByRole('button', { name: 'Refuser' })
      .click();

    // Assert : elle disparaît, celle de C reste.
    await expect(invitee.page.getByRole('main').getByRole('status')).toHaveText(
      'Invitation refusée.',
    );
    await expect(receivedInvitations(invitee.page)).toHaveCount(1);
    await expect(receivedInvitations(invitee.page)).toContainText(claire.pseudo);

    // Assert : A n'en voit rien.
    await expectEmptyContactsPage(page, [bea.pseudo]);

    // Act : A réinvite B (délai de 30 jours en cours).
    await invite(page, bea.email);

    // Assert : même confirmation, mais rien de créé pour B.
    await invitee.page.reload();
    await expect(receivedInvitations(invitee.page)).toHaveCount(1);
    await expect(receivedInvitations(invitee.page)).not.toContainText(alice.pseudo);
    await invitee.context.close();
    await third.context.close();
  });
});

test.describe('gardes de la page des contacts', () => {
  test('sans session : renvoie vers la connexion', async ({ page }) => {
    await page.goto(CONTACTS_PAGE);
    await expect(page).toHaveURL(/\/connexion$/);
  });

  test('sans pseudo : renvoie vers le choix du pseudo', async ({ page }) => {
    // Arrange
    await signUpAndConfirm(page, newTestEmail('ct-sans-pseudo'));

    // Act
    await page.goto(CONTACTS_PAGE);

    // Assert
    await expect(page).toHaveURL(/\/bienvenue$/);
  });

  test('appareil non vérifié : renvoie vers la page des clés', async ({ page }) => {
    // Arrange : pseudo choisi, clés jamais créées.
    await signUpAndConfirm(page, newTestEmail('ct-sans-cles'));
    await submitPseudo(page, newTestPseudo('ct-sans-cles'));
    await expect(page).toHaveURL(/\/bienvenue\/cles$/);

    // Act
    await page.goto(CONTACTS_PAGE);

    // Assert
    await expect(page).toHaveURL(/\/bienvenue\/cles$/);
  });
});

test.describe('protection IDOR des réponses aux invitations', () => {
  test('accepter ou refuser l’invitation d’un autre compte, par l’action rejouée, n’a aucun effet', async ({
    page,
    context,
    browser,
    baseURL,
  }) => {
    // Plusieurs comptes complets (Argon2id, emails) : délai triplé, la suite
    // complète tournant en parallèle.
    test.slow();

    // Arrange : A invite la victime B et l'attaquant C.
    await createVerifiedAccount(page, 'ci-a');
    const victim = await openOtherDevice(browser, baseURL);
    const bea = await createVerifiedAccount(victim.page, 'ci-b');
    const attacker = await openOtherDevice(browser, baseURL);
    const mallory = await createVerifiedAccount(attacker.page, 'ci-c');
    const malloryId = sessionIdentity(await readAccessToken(attacker.context)).userId;
    await page.goto(CONTACTS_PAGE);
    await invite(page, bea.pseudo);
    await invite(page, mallory.pseudo);
    const [victimInvitation] = await readReceivedInvitations(victim.context);
    expect(victimInvitation).toBeDefined();
    const [ownInvitation] = await readReceivedInvitations(attacker.context);
    expect(ownInvitation).toBeDefined();

    // Arrange : capture des appels « accepter » et « refuser » de C (bloqués, sans effet).
    const captured: Request[] = [];
    await attacker.page.route(
      (url) => url.pathname === CONTACTS_PAGE,
      async (route) => {
        const request = route.request();
        if (request.method() === 'POST' && (request.postData() ?? '').includes('"invitationId"')) {
          captured.push(request);
          await route.abort();
          return;
        }
        await route.continue();
      },
    );
    await attacker.page.goto(CONTACTS_PAGE);
    const own = receivedInvitations(attacker.page);
    await own.getByRole('button', { name: 'Accepter' }).click();
    await expect.poll(() => captured.length, { timeout: 15_000 }).toBe(1);
    await expect(own.getByRole('button', { name: 'Refuser' })).toBeEnabled();
    await own.getByRole('button', { name: 'Refuser' }).click();
    await expect.poll(() => captured.length, { timeout: 15_000 }).toBe(2);

    /**
     * Rejoue une action capturée, éventuellement avec une autre invitation.
     *
     * @param request - Appel capturé.
     * @param invitationId - Invitation à substituer à celle de C.
     * @returns Le corps de la réponse.
     */
    async function replay(request: Request, invitationId: string): Promise<string> {
      const headers = Object.fromEntries(
        Object.entries(await request.allHeaders()).filter(([name]) =>
          ['next-action', 'next-router-state-tree', 'content-type', 'accept', 'origin'].includes(
            name.toLowerCase(),
          ),
        ),
      );
      expect(headers['next-action']).toBeTruthy();
      const body = request.postData() ?? '';
      expect(body).toContain(ownInvitation?.id ?? 'absent');
      const response = await attacker.context.request.post(`${baseURL ?? ''}${CONTACTS_PAGE}`, {
        headers,
        data: body.replace(ownInvitation?.id ?? 'absent', invitationId),
      });
      return response.text();
    }
    const [acceptCall, declineCall] = captured as [Request, Request];

    // Act : accepter puis refuser l'invitation de B, sous la session de C.
    const forgedAccept = await replay(acceptCall, victimInvitation?.id ?? 'absent');
    const forgedDecline = await replay(declineCall, victimInvitation?.id ?? 'absent');

    // Assert : refus neutre, invitation de B intacte, aucun contact créé.
    for (const forged of [forgedAccept, forgedDecline]) {
      expect(forged).toContain('"reason":"not_found"');
      expect(forged).not.toContain('"status":"ok"');
    }
    expect(await readReceivedInvitations(victim.context)).toEqual([victimInvitation]);
    expect(await readContactIds(context)).toEqual([]);
    expect(await readContactIds(attacker.context)).toEqual([]);

    // Témoin : la même action, avec l'invitation de C, aboutit.
    expect(await replay(acceptCall, ownInvitation?.id ?? 'absent')).toContain('"status":"ok"');
    expect(await readContactIds(context)).toEqual([malloryId]);
    expect(await readReceivedInvitations(victim.context)).toEqual([victimInvitation]);
    await victim.context.close();
    await attacker.context.close();
  });
});
