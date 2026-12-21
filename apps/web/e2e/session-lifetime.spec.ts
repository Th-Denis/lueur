/**
 * Tests end-to-end de la durée de vie des sessions (ADR 0050, ASVS 7.3.1 et
 * 7.3.2 ; migration 20261221100000), contre la pile Supabase locale et le
 * build de production.
 *
 * Couvre :
 * - durée maximale (90 jours) : une session ouverte il y a 90 jours moins
 *   30 minutes est DANS la marge de la purge (2 heures) mais encore acceptée
 *   par la RLS (critère lu dans la même instruction que le vieillissement) ;
 *   après un passage de la route interne de maintenance, elle a disparu de
 *   `auth.sessions`, son appareil
 *   est détaché (ni révoqué ni supprimé), et la page réservée suivante
 *   renvoie vers « /connexion » (pas une page d'erreur) ; une nouvelle
 *   connexion par mot de passe dans le même navigateur revérifie l'appareil
 *   seule (coffre local) et ouvre l'espace ;
 * - inactivité (30 jours) : même parcours pour une session renouvelée pour la
 *   dernière fois il y a 30 jours moins 30 minutes (`refreshed_at` et
 *   `updated_at`) ;
 * - une session récente n'est pas touchée : une session témoin expirée du
 *   même compte, ajoutée en SQL, prouve qu'un passage de la purge a bien eu
 *   lieu ; la session du navigateur, elle, existe toujours et l'espace
 *   s'ouvre.
 *
 * Déterminisme vis-à-vis du renouvellement des jetons (proxy, 15 minutes) :
 * le proxy (`src/proxy.ts`) échange le refresh token quand le jeton d'accès
 * arrive à expiration, et GoTrue remet alors `refreshed_at` à maintenant.
 * Un tel renouvellement entre le vieillissement SQL et la purge rendrait la
 * session « inactive » de nouveau active : elle ne serait pas purgée (test
 * qui échoue au hasard). Deux précautions :
 *   1. avant le vieillissement, le navigateur quitte le site (`about:blank`,
 *      service worker bloqué par la configuration) : aucune requête ne
 *      traverse le proxy jusqu'au rechargement qui suit la purge ;
 *   2. le jeton d'accès doit encore vivre au moins 5 minutes : au
 *      rechargement, le proxy ne tente donc aucun renouvellement, et le
 *      renvoi vers la connexion vient bien de la garde des pages
 *      (`sessionWasRevoked` : GoTrue ne connaît plus la session), pas d'un
 *      jeton expiré.
 *
 * Prémisse « dans la marge » : le vieillissement renvoie, DANS LA MÊME
 * instruction SQL, si le critère de la RLS accepte encore la session
 * (`private.session_expires_at(...) > now()`). C'est donc bien la purge, et
 * non le contrôle d'accès, qui déconnecte. Pourquoi pas une lecture séparée
 * ni un rechargement de contrôle de la page : les tests tournent en
 * parallèle et un passage de la maintenance lancé par un autre test peut
 * purger la session vieillie à tout instant (constaté : la lecture séparée
 * ne trouvait plus la ligne) ; seule l'instruction atomique est
 * déterministe. Que la RLS et la page acceptent une session dans la marge
 * est vérifié en pgTAP (055 : 90 jours moins 2 heures).
 *
 * Purge : par la route interne `POST /api/internal/maintenance` (secret de
 * test, comme maintenance.spec.ts), relancée tant que la session attendue
 * n'a pas disparu : un passage simultané venu d'un autre fichier peut tenir
 * le verrou consultatif (rien purgé par ce passage-ci) ou avoir déjà fait le
 * travail. La route sert toute la base locale, mais ne purge que des
 * sessions à moins de 2 heures de leur fin de vie : jamais celle d'un autre
 * test en cours. Vieillissement : `psql` en superutilisateur de la pile
 * LOCALE, dates de `auth.sessions` seulement.
 *
 * Non couvert ici (pgTAP 055 et 056) : frontières exactes (90 j, 30 j, à la
 * microseconde), replis de dates NULL, lots de 1 000, cascades GoTrue,
 * refus de la livraison et des actions serveur pour une session échue mais
 * pas encore purgée, idempotence de la maintenance.
 */
import {
  expect,
  test,
  type APIRequestContext,
  type BrowserContext,
  type Page,
} from '@playwright/test';

import {
  assignUniqueIp,
  attemptSignIn,
  newTestPseudo,
  readAccessToken,
  sessionIdentity,
  setUpKeys,
  signUpAndConfirm,
  submitPseudo,
} from './support/auth-flows';
import {
  decodeJwtPayload,
  NOTIFICATION_DISPATCH_SECRET,
  newTestEmail,
  TEST_PASSWORD,
} from './support/local-stack';
import { runSql, sqlUuid } from './support/photo-flows';

/** Route interne de maintenance. */
const MAINTENANCE_PATH = '/api/internal/maintenance';
/** En-tête du bon secret (le même que celui des notifications, ADR 0022, D1). */
const AUTHORIZED = `Bearer ${NOTIFICATION_DISPATCH_SECRET}`;
/** Durée de vie minimale du jeton d'accès exigée avant le vieillissement. */
const MIN_TOKEN_LIFETIME_MS = 5 * 60_000;
/** Titre de l'espace (compte connecté, appareil vérifié). */
const HOME_HEADING = /^Bonjour /;

test.beforeEach(async ({ context }) => {
  await assignUniqueIp(context);
});

/** Compte de test connecté, appareil vérifié. */
interface SignedInAccount {
  readonly email: string;
  readonly userId: string;
  readonly sessionId: string;
}

/**
 * Inscrit un compte, choisit son pseudo et crée ses clés (appareil vérifié,
 * arrivée dans l'espace).
 *
 * @param page - Page Playwright.
 * @param context - Son contexte (lecture des cookies de session).
 * @param label - Préfixe lisible.
 * @returns L'email, le compte et la session du navigateur.
 */
async function createSignedInAccount(
  page: Page,
  context: BrowserContext,
  label: string,
): Promise<SignedInAccount> {
  const email = newTestEmail(label);
  await signUpAndConfirm(page, email);
  await submitPseudo(page, newTestPseudo(label));
  await setUpKeys(page);
  await expect(page.getByRole('heading', { level: 1, name: HOME_HEADING })).toBeVisible();
  const { userId, sessionId } = sessionIdentity(await readAccessToken(context));
  return { email, userId: sqlUuid(userId), sessionId: sqlUuid(sessionId) };
}

/**
 * Fait quitter le site au navigateur (voir l'en-tête : plus aucune requête
 * ne traverse le proxy) et vérifie que le jeton d'accès vivra encore assez
 * longtemps pour qu'aucun renouvellement n'ait lieu au rechargement.
 *
 * @param page - Page Playwright.
 * @param context - Son contexte.
 */
async function leaveSiteWithFreshToken(page: Page, context: BrowserContext): Promise<void> {
  await page.goto('about:blank');
  const exp = Number(decodeJwtPayload(await readAccessToken(context))['exp']);
  expect(exp * 1000 - Date.now()).toBeGreaterThan(MIN_TOKEN_LIFETIME_MS);
}

/**
 * Nombre de lignes de `auth.sessions` pour une session.
 *
 * @param sessionId - Session (UUID vérifié).
 * @returns 0 ou 1.
 */
function sessionRows(sessionId: string): number {
  return Number(runSql(`select count(*) from auth.sessions where id = '${sqlUuid(sessionId)}';`));
}

/**
 * Vieillit une session (dates de `auth.sessions`) et renvoie, dans la MÊME
 * instruction, si le critère de la RLS l'accepte encore (fin de vie de Lueur
 * non atteinte, sans la marge de la purge). Voir l'en-tête : une lecture
 * séparée pourrait arriver après une purge lancée par un autre test.
 *
 * @param sessionId - Session (UUID vérifié).
 * @param assignments - Clause `set` (dates seulement, texte fixe du test).
 * @returns `true` si la RLS accepte encore la session vieillie.
 */
function ageSessionStillAcceptedByRls(sessionId: string, assignments: string): boolean {
  const [first = ''] = runSql(
    `update auth.sessions set ${assignments}
       where id = '${sqlUuid(sessionId)}'
       returning private.session_expires_at(created_at, updated_at, refreshed_at) > now();`,
  ).split(/\r?\n/);
  return first === 't';
}

/**
 * Lance la route de maintenance jusqu'à la disparition d'une session (voir
 * l'en-tête : un passage simultané peut tenir le verrou).
 *
 * @param request - Client HTTP de Playwright (sans cookies du navigateur).
 * @param sessionId - Session dont la purge est attendue.
 */
async function runMaintenanceUntilPurged(
  request: APIRequestContext,
  sessionId: string,
): Promise<void> {
  await expect
    .poll(
      async () => {
        const response = await request.post(MAINTENANCE_PATH, {
          headers: { authorization: AUTHORIZED },
          maxRedirects: 0,
          timeout: 60_000,
        });
        expect(response.status()).toBe(200);
        return sessionRows(sessionId);
      },
      { timeout: 60_000, intervals: [500, 1_000, 2_000] },
    )
    .toBe(0);
}

/**
 * Vérifie le parcours qui suit la purge : appareil détaché, renvoi vers la
 * connexion au rechargement, puis reconnexion qui revérifie l'appareil seule.
 *
 * @param page - Page Playwright.
 * @param context - Son contexte.
 * @param account - Compte et session purgée.
 * @param deviceId - Appareil de la session purgée.
 */
async function expectCleanSignOutThenSilentReverification(
  page: Page,
  context: BrowserContext,
  account: SignedInAccount,
  deviceId: string,
): Promise<void> {
  // Assert : appareil détaché (session_id NULL), ni révoqué ni supprimé.
  expect(
    runSql(
      `select session_id is null, revoked_at is null, verified_at is not null
         from public.devices where id = '${sqlUuid(deviceId)}';`,
    ),
  ).toBe('t|t|t');

  // Act : la page réservée est rechargée.
  await page.goto('/espace');

  // Assert : renvoi vers la connexion, formulaire affiché (pas d'erreur).
  await expect(page).toHaveURL(/\/connexion$/);
  await expect(page.getByLabel('Adresse email')).toBeVisible();
  await expect(page.getByRole('heading', { level: 1, name: HOME_HEADING })).toHaveCount(0);

  // Act : nouvelle connexion par mot de passe dans le même navigateur.
  expect(await attemptSignIn(page, account.email, TEST_PASSWORD)).toBeNull();

  // Assert : appareil revérifié par le coffre local (aucune phrase demandée),
  // espace ouvert, sur une NOUVELLE session liée à un appareil vérifié.
  await expect(page).toHaveURL(/\/espace$/, { timeout: 30_000 });
  await expect(page.getByRole('heading', { level: 1, name: HOME_HEADING })).toBeVisible();
  const renewed = sessionIdentity(await readAccessToken(context)).sessionId;
  expect(renewed).not.toBe(account.sessionId);
  expect(
    runSql(
      `select count(*) from public.devices
         where session_id = '${sqlUuid(renewed)}' and user_id = '${account.userId}'
           and verified_at is not null and revoked_at is null;`,
    ),
  ).toBe('1');
}

/**
 * Appareil lié à une session.
 *
 * @param sessionId - Session (UUID vérifié).
 * @returns L'identifiant de l'appareil.
 */
function deviceOf(sessionId: string): string {
  return sqlUuid(
    runSql(`select id from public.devices where session_id = '${sqlUuid(sessionId)}';`),
  );
}

test.describe('durée de vie des sessions (ADR 0050)', () => {
  test('session ouverte il y a presque 90 jours : purgée par la maintenance, renvoi propre vers la connexion, appareil revérifié à la reconnexion', async ({
    page,
    context,
    request,
  }) => {
    test.setTimeout(150_000);

    // Arrange : compte connecté, appareil vérifié.
    const account = await createSignedInAccount(page, context, 'duree-max');
    const deviceId = deviceOf(account.sessionId);

    // Arrange : le navigateur quitte le site (voir l'en-tête), puis
    // l'ouverture est reculée à 90 jours moins 30 minutes, dans la marge
    // de 2 heures de la purge ; prémisse : la RLS accepte encore la session.
    // C'est donc bien la purge, et non le contrôle d'accès, qui déconnectera.
    await leaveSiteWithFreshToken(page, context);
    expect(
      ageSessionStillAcceptedByRls(
        account.sessionId,
        `created_at = now() - interval '2160 hours' + interval '30 minutes'`,
      ),
    ).toBe(true);

    // Act : passage de la maintenance.
    await runMaintenanceUntilPurged(request, account.sessionId);

    // Assert
    await expectCleanSignOutThenSilentReverification(page, context, account, deviceId);
  });

  test('session sans renouvellement depuis presque 30 jours : purgée par la maintenance, renvoi propre vers la connexion, appareil revérifié à la reconnexion', async ({
    page,
    context,
    request,
  }) => {
    test.setTimeout(150_000);

    // Arrange : compte connecté, appareil vérifié ; le navigateur quitte le
    // site AVANT le vieillissement (voir l'en-tête : aucun renouvellement ne
    // doit remettre refreshed_at à maintenant).
    const account = await createSignedInAccount(page, context, 'inactivite');
    const deviceId = deviceOf(account.sessionId);
    await leaveSiteWithFreshToken(page, context);

    // Arrange : dernier renouvellement et dernière modification reculés à
    // 30 jours moins 30 minutes (refreshed_at : heure UTC sans fuseau, comme
    // GoTrue) ; prémisse : la RLS l'accepte encore (fin de vie dans 30 min).
    expect(
      ageSessionStillAcceptedByRls(
        account.sessionId,
        `refreshed_at = (now() - interval '720 hours' + interval '30 minutes') at time zone 'UTC',
         updated_at = now() - interval '720 hours' + interval '30 minutes'`,
      ),
    ).toBe(true);

    // Act
    await runMaintenanceUntilPurged(request, account.sessionId);

    // Assert
    await expectCleanSignOutThenSilentReverification(page, context, account, deviceId);
  });

  test('une session récente n’est pas touchée par la maintenance : l’utilisateur reste connecté', async ({
    page,
    context,
    request,
  }) => {
    test.setTimeout(120_000);

    // Arrange : compte connecté ; session témoin du même compte, expirée
    // (ouverte il y a 91 jours), ajoutée en SQL pour prouver qu'un passage
    // de la purge a bien eu lieu.
    const account = await createSignedInAccount(page, context, 'recente');
    const witness = sqlUuid(
      runSql(
        `insert into auth.sessions (id, user_id, created_at, updated_at)
           values (gen_random_uuid(), '${account.userId}', now() - interval '91 days',
                   now() - interval '91 days')
           returning id;`,
      ).split(/\r?\n/)[0] ?? '',
    );
    await leaveSiteWithFreshToken(page, context);

    // Act : passages jusqu'à la purge du témoin.
    await runMaintenanceUntilPurged(request, witness);

    // Assert : la session du navigateur existe toujours, son appareil reste
    // lié, et l'espace s'ouvre sans nouvelle connexion.
    expect(sessionRows(account.sessionId)).toBe(1);
    expect(
      runSql(
        `select count(*) from public.devices
           where session_id = '${account.sessionId}' and revoked_at is null;`,
      ),
    ).toBe('1');
    await page.goto('/espace');
    await expect(page).toHaveURL(/\/espace$/);
    await expect(page.getByRole('heading', { level: 1, name: HOME_HEADING })).toBeVisible();
    expect(sessionIdentity(await readAccessToken(context)).sessionId).toBe(account.sessionId);
  });
});
