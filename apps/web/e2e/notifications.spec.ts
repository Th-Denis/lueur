/**
 * Tests end-to-end des notifications par email du jour de révélation (étape
 * 7b-1, ADR 0020), contre la pile Supabase locale (Mailpit pour lire les
 * emails) et le build de production.
 *
 * Couvre :
 * - route interne `POST /api/internal/notifications/dispatch` (D1) : sans
 *   en-tête, mauvais secret, préfixe du bon secret, autre schéma → le MÊME
 *   404 vide (statut, corps, en-têtes) ; bon secret → 200 `{ sent, failed }`
 *   (compteurs seulement), `no-store`, `nosniff` ; autre méthode → le
 *   même 404 ;
 * - parcours complet (D2, D3) : une expéditrice, deux destinataires dont une
 *   case s'ouvre AUJOURD'HUI dans leur fuseau effectif ; deux appels
 *   SIMULTANÉS de la route, puis un troisième : la destinataire reçoit UN
 *   SEUL email « Lueur : une case s’est ouverte », sans titre, pseudo, lien
 *   ni identifiant ; pour seule image le logo, joint au message (partie
 *   intégrée `cid:`, PNG), aucune autre source d'image ; une seule
 *   réservation en base ; l'expéditrice n'est pas notifiée ;
 * - préférence (D4) : « Réglages > Notifications » atteinte depuis
 *   « /espace », case décochée puis enregistrée → `profiles.notify_by_email`
 *   faux en base, état conservé au rechargement, AUCUN email ni réservation
 *   pour cette destinataire ;
 * - garde : la page sans session renvoie vers la connexion.
 *
 * Date de la case : « aujourd'hui à 00:00 » dans le fuseau effectif des
 * destinataires, calculé PAR LA BASE (heure du serveur et
 * private.effective_timezone, comme claim_due_notifications), puis saisi par
 * l'expéditrice dans le formulaire : la case est signée normalement, et
 * l'horloge de l'appareil n'est jamais modifiée. Minuit local est toujours
 * passé et toujours « aujourd'hui ».
 *
 * Isolation : la route sert TOUTES les notifications dues de la base locale
 * (les autres specs n'ont que des cases de 2019, 2020 ou 2099, jamais du
 * jour). Un appel simultané venu d'un autre test peut tenir le verrou
 * consultatif et ne rien renvoyer : l'attente de l'email relance donc la
 * route tant qu'il n'est pas arrivé (sans risque : au plus un envoi par jour
 * et par compte, c'est précisément ce qui est vérifié). La route envoie les
 * emails AVANT de répondre : une fois la réponse reçue, un email en trop
 * serait déjà dans Mailpit.
 *
 * Non couvert ici (pgTAP 037) : fuseaux extrêmes, changement de fuseau,
 * case ouverte hier ou plus tard dans la journée, compte banni ou non
 * confirmé, purge à 7 jours. Non couvert (unitaire) : route désactivée sans
 * variable, 503 base en panne, échecs SMTP.
 */
import {
  expect,
  test,
  type APIRequestContext,
  type APIResponse,
  type Page,
} from '@playwright/test';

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
  visibleEmailText,
  waitForEmailWithSubject,
} from './support/local-stack';
import {
  addRecipient,
  becomeContacts,
  createCalendar,
  makeJpegWithExif,
  runSql,
  sqlRows,
  sqlUuid,
} from './support/photo-flows';
import { addPhotosToDay, closeDay } from './support/day-editor';

/** Route interne du planificateur. */
const DISPATCH_PATH = '/api/internal/notifications/dispatch';
/** Sujet fixe de l'email (security-mailer.ts). */
const SUBJECT = 'Lueur : une case s’est ouverte';
/**
 * Identifiant de contenu du logo joint aux emails du site (même valeur que
 * `EMAIL_LOGO_CID` ; les e2e n'importent pas le code du serveur).
 */
const LOGO_CID = 'logo@lueur.photo';
/** Titre du calendrier : ne doit jamais apparaître dans l'email. */
const TITLE = 'Avent de Noémie';
/** Page des préférences. */
const SETTINGS_PAGE = '/reglages/notifications';
/** Libellé de la case à cocher. */
const CHECKBOX_LABEL = 'Recevoir un email le jour où une case s’ouvre';

test.beforeEach(async ({ context }) => {
  await assignUniqueIp(context);
});

/**
 * Appelle la route du planificateur.
 *
 * @param request - Client HTTP de Playwright.
 * @param options.authorization - En-tête `Authorization` (omis si absent).
 * @param options.method - Méthode HTTP (POST par défaut).
 * @returns La réponse.
 */
function callDispatch(
  request: APIRequestContext,
  options: { authorization?: string; method?: string } = {},
): Promise<APIResponse> {
  return request.fetch(DISPATCH_PATH, {
    method: options.method ?? 'POST',
    headers: options.authorization === undefined ? {} : { authorization: options.authorization },
    maxRedirects: 0,
  });
}

/** En-tête du bon secret. */
const AUTHORIZED = `Bearer ${NOTIFICATION_DISPATCH_SECRET}`;

/**
 * Forme comparable d'une réponse : statut, corps et en-têtes (sauf la date,
 * qui change d'une réponse à l'autre).
 *
 * @param response - Réponse.
 * @returns La forme.
 */
async function snapshot(response: APIResponse) {
  const headers = Object.entries(response.headers())
    .filter(([name]) => name !== 'date')
    // Le nonce de la CSP est tiré à chaque réponse : seule sa présence compte.
    .map(([name, value]) => [name, value.replace(/'nonce-[^']+'/g, "'nonce-…'")] as const)
    .sort(([left], [right]) => left.localeCompare(right));
  return { status: response.status(), body: await response.text(), headers };
}

/**
 * Inscrit un compte, choisit son pseudo et crée ses clés (appareil vérifié).
 *
 * @param page - Page Playwright.
 * @param label - Préfixe lisible (lettres minuscules, court).
 * @returns Pseudo et adresse du compte.
 */
async function createAccount(
  page: Page,
  label: string,
): Promise<{ pseudo: string; email: string }> {
  const pseudo = newTestPseudo(label);
  const email = newTestEmail(label);
  await signUpAndConfirm(page, email);
  await submitPseudo(page, pseudo);
  await setUpKeys(page);
  return { pseudo, email };
}

/**
 * Jour local d'un compte, calculé par la base (heure du serveur, fuseau
 * effectif), comme public.claim_due_notifications.
 *
 * @param userId - Compte.
 * @returns La date AAAA-MM-JJ.
 */
function localToday(userId: string): string {
  const day = runSql(
    `select to_char((now() at time zone private.effective_timezone(timezone, timezone_pending,
              timezone_effective_at))::date, 'YYYY-MM-DD')
       from public.profiles where user_id = '${sqlUuid(userId)}';`,
  );
  expect(day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  return day;
}

/**
 * Réservations d'envoi d'un compte, tous canaux confondus.
 *
 * @param userId - Compte.
 * @returns Le nombre de lignes de private.notification_claims.
 */
function claimCount(userId: string): number {
  return Number(
    runSql(
      `select count(*) from private.notification_claims where recipient_id = '${sqlUuid(userId)}';`,
    ),
  );
}

/**
 * Envoie une photo depuis la page du calendrier et attend qu'elle soit prête
 * en base.
 *
 * @param page - Page du calendrier (expéditrice).
 * @param calendarId - Calendrier.
 * @param when - Date et heure (AAAA-MM-JJTHH:MM).
 */
async function sendPhoto(page: Page, calendarId: string, when: string): Promise<void> {
  // Édition du jour de la grille (ADR 0026) : heure, puis la photo.
  await addPhotosToDay(page, when, [
    {
      name: 'photo-du-jour.jpg',
      mimeType: 'image/jpeg',
      buffer: await makeJpegWithExif(page, 45),
    },
  ]);
  await expect
    .poll(
      () =>
        runSql(
          `select string_agg(status::text || ' ' || reveal_local::text, ',')
             from public.items where calendar_id = '${sqlUuid(calendarId)}';`,
        ),
      { timeout: 30_000 },
    )
    .toBe(`ready ${when.replace('T', ' ')}:00`);
  await closeDay(page);
}

test.describe('route interne du planificateur', () => {
  test('sans en-tête ou mauvais secret : le même 404 vide ; bon secret : 200 avec les seuls compteurs', async ({
    request,
  }) => {
    // Arrange + Act : refus.
    const missing = await snapshot(await callDispatch(request));
    const wrong = await snapshot(
      await callDispatch(request, { authorization: `Bearer ${'x'.repeat(40)}` }),
    );
    const prefix = await snapshot(
      await callDispatch(request, { authorization: AUTHORIZED.slice(0, -1) }),
    );
    const otherScheme = await snapshot(
      await callDispatch(request, { authorization: `Basic ${NOTIFICATION_DISPATCH_SECRET}` }),
    );

    // Assert : refus vides et identiques (statut, corps, en-têtes), jamais
    // mis en cache.
    expect(missing.status).toBe(404);
    expect(missing.body).toBe('');
    expect(Object.fromEntries(missing.headers)).toMatchObject({
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    expect(wrong).toEqual(missing);
    expect(prefix).toEqual(missing);
    expect(otherScheme).toEqual(missing);

    // Act : bon secret.
    const authorized = await callDispatch(request, { authorization: AUTHORIZED });

    // Assert : compteurs seulement, jamais mis en cache ni interprétés.
    expect(authorized.status()).toBe(200);
    expect(authorized.headers()['cache-control']).toBe('no-store');
    expect(authorized.headers()['x-content-type-options']).toBe('nosniff');
    expect(authorized.headers()['content-type']).toMatch(/^application\/json/);
    const body = (await authorized.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['failed', 'sent']);
    expect(Number.isInteger(body['sent'])).toBe(true);
    expect(Number.isInteger(body['failed'])).toBe(true);
    expect(JSON.stringify(body)).not.toMatch(/@|[0-9a-f]{8}-[0-9a-f]{4}/);
  });

  test('autre méthode que POST, même avec le bon secret : le même 404 vide', async ({
    request,
  }) => {
    // Régression (relecture des tests 7b-1, bug 1) : toute autre méthode
    // répond le même 404 vide que la route désactivée (ADR 0020, D1), et non
    // le 405 de Next.js, qui trahirait l'existence de la route.

    // Arrange : réponse de référence (POST sans en-tête).
    const reference = await snapshot(await callDispatch(request));

    // Act + Assert
    for (const method of ['GET', 'PUT', 'PATCH', 'DELETE']) {
      const refused = await snapshot(
        await callDispatch(request, { authorization: AUTHORIZED, method }),
      );
      expect(refused, method).toEqual(reference);
    }
  });
});

test.describe('page des préférences', () => {
  test('sans session : renvoie vers la connexion', async ({ page }) => {
    await page.goto(SETTINGS_PAGE);
    await expect(page).toHaveURL(/\/connexion$/);
  });
});

test.describe('email du jour de révélation', () => {
  test('une case ouverte aujourd’hui : un seul email sans contenu malgré des appels simultanés et répétés ; préférence coupée : aucun email', async ({
    page,
    context,
    browser,
    baseURL,
    request,
  }) => {
    // Trois comptes (Argon2id) et un envoi de photo : délai élargi.
    test.setTimeout(420_000);

    // Arrange : A (expéditrice), B (destinataire notifiée), C (destinataire
    // qui coupe les emails), B et C contacts de A.
    const alice = await createAccount(page, 'nt-a');
    const second = await openOtherDevice(browser, baseURL);
    const bea = await createAccount(second.page, 'nt-b');
    const third = await openOtherDevice(browser, baseURL);
    const chloe = await createAccount(third.page, 'nt-c');
    const aliceId = sessionIdentity(await readAccessToken(context)).userId;
    const beaId = sessionIdentity(await readAccessToken(second.context)).userId;
    const chloeId = sessionIdentity(await readAccessToken(third.context)).userId;
    await becomeContacts(page, second.page, bea.pseudo, alice.pseudo);
    await becomeContacts(page, third.page, chloe.pseudo, alice.pseudo);

    // Act (préférence) : C atteint la page depuis son espace, décoche, enregistre.
    const chloePage = third.page;
    await chloePage.goto('/espace');
    await chloePage.getByRole('link', { name: 'Notifications', exact: true }).click();
    await expect(chloePage).toHaveURL(new RegExp(`${SETTINGS_PAGE}$`));
    const checkbox = chloePage.getByRole('checkbox', { name: CHECKBOX_LABEL });
    await expect(checkbox).toBeChecked();
    const save = chloePage.getByRole('button', { name: 'Enregistrer' });
    await expect(save).toBeDisabled();
    await checkbox.uncheck();
    await save.click();

    // Assert (préférence) : enregistrée en base, conservée au rechargement ;
    // B garde la valeur par défaut.
    await expect(chloePage.getByRole('main').getByRole('status')).toHaveText('Réglage enregistré.');
    expect(
      runSql(
        `select notify_by_email::text from public.profiles where user_id = '${sqlUuid(chloeId)}';`,
      ),
    ).toBe('false');
    expect(
      runSql(
        `select notify_by_email::text from public.profiles where user_id = '${sqlUuid(beaId)}';`,
      ),
    ).toBe('true');
    await chloePage.reload();
    await expect(chloePage.getByRole('checkbox', { name: CHECKBOX_LABEL })).not.toBeChecked();

    // Arrange : calendrier de A pour B et C, une case datée d'aujourd'hui
    // 00:00 dans leur fuseau effectif (même fuseau pour les deux comptes).
    const calendarId = await createCalendar(page, TITLE);
    await addRecipient(page, bea.pseudo);
    await addRecipient(page, chloe.pseudo);
    const today = localToday(beaId);
    expect(localToday(chloeId)).toBe(today);
    await sendPhoto(page, calendarId, `${today}T00:00`);
    const [itemId = ''] = sqlRows(
      `select id from public.items where calendar_id = '${sqlUuid(calendarId)}';`,
    ).map(sqlUuid);
    const startedAt = new Date(Date.now() - 1000);
    expect(await countEmailsWithSubject(bea.email, SUBJECT)).toBe(0);

    // Act (concurrence) : deux appels simultanés de la route.
    const simultaneous = await Promise.all([
      callDispatch(request, { authorization: AUTHORIZED }),
      callDispatch(request, { authorization: AUTHORIZED }),
    ]);
    expect(simultaneous.map((response) => response.status())).toEqual([200, 200]);

    // Act : relance tant que l'email n'est pas arrivé (verrou tenu par un
    // appel concurrent d'un autre test, voir l'en-tête).
    await expect
      .poll(
        async () => {
          const count = await countEmailsWithSubject(bea.email, SUBJECT);
          if (count === 0) {
            expect((await callDispatch(request, { authorization: AUTHORIZED })).status()).toBe(200);
          }
          return count;
        },
        { timeout: 30_000 },
      )
      .toBeGreaterThan(0);

    // Assert : un seul email pour B, une seule réservation.
    const email = await waitForEmailWithSubject(bea.email, SUBJECT, { after: startedAt });
    expect(email.subject).toBe(SUBJECT);
    expect(await countEmailsWithSubject(bea.email, SUBJECT)).toBe(1);
    expect(claimCount(beaId)).toBe(1);

    // Assert : aucun contenu (règle 10) : ni titre, ni pseudo, ni lien, ni
    // identifiant, ni date.
    // Le HTML est lu tel que le destinataire le voit (son CSS contient des
    // tailles en pixels) ; sa structure brute est vérifiée juste après.
    for (const part of [email.subject, email.text, visibleEmailText(email.html)]) {
      for (const forbidden of [
        TITLE,
        'Noémie',
        alice.pseudo,
        bea.pseudo,
        chloe.pseudo,
        alice.email,
        calendarId,
        itemId,
        aliceId,
        beaId,
        today,
      ]) {
        expect(part).not.toContain(forbidden);
      }
      expect(part).not.toMatch(/https?:|www\.|href|<a\b|src=/i);
      expect(part).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/i);
      expect(part).not.toMatch(/\d/);
    }
    // Seule image : le logo joint au message (ADR 0041). Une seule balise, dont
    // la source est exactement `cid:logo@lueur.photo` ; hors de cette balise,
    // ni lien, ni adresse, ni autre source d'image.
    const images = email.html.match(/<img\b[^>]*>/gi) ?? [];
    expect(images).toHaveLength(1);
    expect(email.html.match(/src="[^"]*"/gi)).toEqual([`src="cid:${LOGO_CID}"`]);
    const htmlWithoutLogo = email.html.replace(images[0] ?? '', '');
    expect(htmlWithoutLogo).not.toMatch(
      /https?:|www\.|href|<a\b|src=|srcset|cid:|<img\b|url\(|background=|background-image/i,
    );
    expect(email.html).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/i);
    // La partie intégrée correspondante voyage dans le message : PNG, nom
    // neutre, même cid ; aucune autre pièce jointe.
    expect(email.inline).toEqual([
      { fileName: 'lueur.png', contentType: 'image/png', contentId: LOGO_CID },
    ]);
    expect(email.attachments).toEqual([]);
    // Toutes les valeurs interdites restent cherchées dans le HTML brut (un
    // attribut pourrait en porter une, invisible dans le texte affiché) ; seuls
    // les chiffres, présents dans le CSS, sont limités au texte visible.
    for (const forbidden of [
      TITLE,
      'Noémie',
      alice.pseudo,
      bea.pseudo,
      chloe.pseudo,
      alice.email,
      calendarId,
      itemId,
      aliceId,
      beaId,
      today,
    ]) {
      expect(email.html).not.toContain(forbidden);
    }
    expect(email.text).toContain('Une case de l’un de vos calendriers vient de s’ouvrir.');
    expect(email.text).not.toMatch(/tapant vous-même|son adresse dans votre navigateur/i);
    // Gabarit commun (ADR 0041) : HTML mis en forme et version texte dans le même message.
    expect(email.html).toContain('<meta name="color-scheme" content="light dark">');
    expect(visibleEmailText(email.html)).toContain('Une case s’est ouverte aujourd’hui');

    // Act (un seul envoi par jour) : nouvel appel le même jour.
    expect((await callDispatch(request, { authorization: AUTHORIZED })).status()).toBe(200);

    // Assert : toujours un seul email et une seule réservation pour B ;
    // aucun pour C (option coupée) ni pour A (expéditrice).
    expect(await countEmailsWithSubject(bea.email, SUBJECT)).toBe(1);
    expect(claimCount(beaId)).toBe(1);
    expect(await countEmailsWithSubject(chloe.email, SUBJECT)).toBe(0);
    expect(claimCount(chloeId)).toBe(0);
    expect(await countEmailsWithSubject(alice.email, SUBJECT)).toBe(0);
    expect(claimCount(aliceId)).toBe(0);

    await second.context.close();
    await third.context.close();
  });
});
