/**
 * Tests end-to-end des notifications web push sans contenu (étape 7b-2,
 * ADR 0021), contre la pile Supabase locale, le build de production et un
 * faux service de push local (e2e/support/push-stub.mjs).
 *
 * Pourquoi un faux service de push et un faux `PushManager` : Chromium sans
 * tête ne joint pas FCM, et un vrai abonnement donnerait une adresse
 * `https://fcm.googleapis.com/…` que le test ne pourrait pas observer.
 * `PushManager.prototype.subscribe` et `getSubscription` sont donc remplacés
 * (`addInitScript`) pour renvoyer une adresse `${PUSH_STUB_ORIGIN}/push/<aléa>`
 * (seule origine hors liste fermée que le serveur testé accepte,
 * `LUEUR_PUSH_TEST_ORIGIN`). Tout le reste est réel : permission des
 * notifications (`grantPermissions`), enregistrement du service worker
 * `/sw.js`, action serveur, base, route du planificateur, signature VAPID et
 * requête HTTP vers le service de push.
 *
 * Couvre :
 * - D4 : la page « Notifications » propose « Activer sur cet appareil » ;
 *   ni permission demandée ni abonnement avant le clic (le service worker,
 *   lui, est enregistré sur toutes les pages, ADR 0029) ; après le clic,
 *   message « activées »,
 *   service worker `/sw.js` de notre origine actif, abonnement demandé avec
 *   `userVisibleOnly` et la clé publique VAPID du serveur, adresse en base ;
 *   état conservé au rechargement ; « Désactiver » désabonne le navigateur et
 *   supprime l'adresse en base ;
 * - D3 : une adresse hors liste fermée (`https://exemple.test/…`) est refusée,
 *   jamais enregistrée ni appelée, et le navigateur est désabonné ;
 * - D2, D3 (parcours complet) : une case ouverte aujourd'hui pour trois
 *   destinataires abonnés ; appel de la route → le faux service reçoit UN
 *   POST par appareil, sans corps, avec `TTL`, `Urgency` et
 *   `Authorization: vapid t=…, k=…` (jeton ES256 : audience = origine du
 *   service, sujet de test, expiration dans les 24 h, clé `k` = clé publique
 *   de test) ; un second appel n'envoie rien de plus (une fois par jour) ;
 *   l'abonnement pour lequel le service répond 410 est supprimé en base ; le
 *   destinataire qui a désactivé ne reçoit rien et n'a aucune réservation
 *   push ; l'expéditrice n'est pas notifiée ;
 * - D2 (service worker) : `/sw.js` servi en JavaScript depuis notre origine ;
 *   un push délivré au service worker (CDP `ServiceWorker.deliverPushMessage`,
 *   AVEC un contenu piège) affiche la notification au texte fixe, sans ce
 *   contenu.
 *
 * Non vérifié ici : la validité cryptographique de la signature ES256 du
 * jeton. La vérifier exigerait `node:crypto` (ou l'API Web Crypto) dans ce
 * fichier, ce que la règle ESLint `no-restricted-imports` de la règle 2
 * interdit hors de packages/crypto, y compris dans les tests. Elle est
 * vérifiée par packages/crypto/src/server/vapid.test.ts ; ici, la forme du
 * jeton (en-tête ES256, signature de 64 octets) et sa clé `k` sont
 * vérifiées.
 *
 * Isolation : chaque test tire ses propres adresses d'abonnement et ne lit
 * que leurs chemins dans le faux service. La route sert TOUTES les
 * notifications dues de la base locale, et notifications.spec.ts l'appelle
 * aussi : l'attente relance donc la route tant que l'envoi n'est pas arrivé
 * (sans risque : au plus un envoi par jour et par compte, précisément ce qui
 * est vérifié).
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
  newTestPseudo,
  openOtherDevice,
  readAccessToken,
  sessionIdentity,
  setUpKeys,
  signUpAndConfirm,
  submitPseudo,
} from './support/auth-flows';
import { newTestEmail, NOTIFICATION_DISPATCH_SECRET, randomSuffix } from './support/local-stack';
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
import {
  E2E_VAPID_SUBJECT,
  e2eVapidKeys,
  PUSH_STUB_ORIGIN,
  recordedPushRequests,
  type RecordedPushRequest,
} from './support/push-service';

/** Page des préférences. */
const SETTINGS_PAGE = '/reglages/notifications';
/** Libellés et messages du bloc « Sur cet appareil ». */
const ACTIVATE = 'Activer sur cet appareil';
const DEACTIVATE = 'Désactiver sur cet appareil';
const ACTIVATED = 'Notifications activées sur cet appareil.';
const DEACTIVATED = 'Notifications désactivées sur cet appareil.';
const UNKNOWN_SERVICE =
  'Ce navigateur utilise un service de notifications que Lueur ne connaît pas.';
/** Texte fixe de la notification (apps/web/public/sw.js). */
const NOTIFICATION_BODY = 'Une case de l’un de vos calendriers s’est ouverte aujourd’hui.';
/** Route interne du planificateur. */
const DISPATCH_PATH = '/api/internal/notifications/dispatch';
/** Clé du faux abonnement dans le stockage local de la page. */
const FAKE_SUBSCRIPTION_KEY = 'lueur-e2e-push-subscription';
/** Clé des dernières options de `subscribe` (gardées après désabonnement). */
const FAKE_OPTIONS_KEY = 'lueur-e2e-push-options';

// Navigateur complet en mode sans tête (canal `chromium`) pour tout le
// fichier : le « headless shell » utilisé par défaut n'a pas de
// notifications (`Notification.permission` y reste `denied` malgré
// `grantPermissions`, et `showNotification` du service worker échoue).
// `playwright install chromium`, CI comprise, installe les deux. Pourquoi
// pour tout le fichier : Playwright refuse de changer de canal dans un
// groupe, et la permission est ainsi celle d'un vrai navigateur partout.
// Service workers autorisés ici (bloqués par défaut, playwright.config.ts).
test.use({ channel: 'chromium', serviceWorkers: 'allow' });

test.beforeEach(async ({ context }) => {
  await assignUniqueIp(context);
});

/**
 * Remplace `PushManager` dans la page (script injecté avant tout autre).
 *
 * Pourquoi le stockage local : l'abonnement doit survivre à un rechargement,
 * comme un vrai abonnement. Les options de `subscribe` sont gardées à part
 * pour que le test vérifie la clé publique VAPID reçue par le navigateur.
 *
 * @param arg - Adresse à renvoyer et clés du stockage local.
 */
function installFakePushManager(arg: {
  endpoint: string;
  subscriptionKey: string;
  optionsKey: string;
}): void {
  /**
   * Encode une clé reçue par `subscribe` en base64url.
   *
   * @param value - Clé (octets ou texte).
   * @returns La clé en base64url.
   */
  const toBase64Url = (value: BufferSource | string | null | undefined): string => {
    if (value === null || value === undefined) {
      return '';
    }
    if (typeof value === 'string') {
      return value;
    }
    const bytes =
      value instanceof ArrayBuffer
        ? new Uint8Array(value)
        : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    let binary = '';
    for (const byte of bytes) {
      binary += String.fromCharCode(byte);
    }
    return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  };
  /**
   * Faux abonnement.
   *
   * @param endpoint - Adresse.
   * @returns Un objet qui a la forme d'un `PushSubscription`.
   */
  const subscriptionOf = (endpoint: string): PushSubscription => ({
    endpoint,
    expirationTime: null,
    options: { userVisibleOnly: true, applicationServerKey: null },
    getKey: () => null,
    toJSON: () => ({ endpoint }),
    unsubscribe: () => {
      localStorage.removeItem(arg.subscriptionKey);
      return Promise.resolve(true);
    },
  });
  PushManager.prototype.subscribe = function subscribe(options?: PushSubscriptionOptionsInit) {
    localStorage.setItem(
      arg.optionsKey,
      JSON.stringify({
        userVisibleOnly: options?.userVisibleOnly === true,
        applicationServerKey: toBase64Url(options?.applicationServerKey),
      }),
    );
    localStorage.setItem(arg.subscriptionKey, arg.endpoint);
    return Promise.resolve(subscriptionOf(arg.endpoint));
  };
  // Espion des demandes de permission (ADR 0021, D4) : la permission est
  // accordée d'office par le contexte, il faut donc compter les appels.
  const requestPermission = Notification.requestPermission.bind(Notification);
  Notification.requestPermission = function countedRequestPermission() {
    const calls = Number(localStorage.getItem('lueur-e2e-permission-requests') ?? '0');
    localStorage.setItem('lueur-e2e-permission-requests', String(calls + 1));
    return requestPermission();
  };
  PushManager.prototype.getSubscription = function getSubscription() {
    const endpoint = localStorage.getItem(arg.subscriptionKey);
    return Promise.resolve(endpoint === null ? null : subscriptionOf(endpoint));
  };
}

/**
 * Prépare un navigateur : notifications permises, faux `PushManager`.
 *
 * @param context - Contexte Playwright (un « appareil »).
 * @param endpoint - Adresse d'abonnement que le navigateur donnera.
 */
async function preparePushDevice(context: BrowserContext, endpoint: string): Promise<void> {
  await context.grantPermissions(['notifications']);
  await context.addInitScript(installFakePushManager, {
    endpoint,
    subscriptionKey: FAKE_SUBSCRIPTION_KEY,
    optionsKey: FAKE_OPTIONS_KEY,
  });
}

/**
 * Adresse d'abonnement unique sous le faux service.
 *
 * @param prefix - Préfixe du chemin (`gone-` : le service répondra 410).
 * @returns L'adresse complète.
 */
function stubEndpoint(prefix = ''): string {
  return `${PUSH_STUB_ORIGIN}/push/${prefix}${randomSuffix()}${randomSuffix()}`;
}

/**
 * Chemin d'une adresse du faux service.
 *
 * @param endpoint - Adresse.
 * @returns Le chemin.
 */
function pathOf(endpoint: string): string {
  return new URL(endpoint).pathname;
}

/**
 * Inscrit un compte, choisit son pseudo et crée ses clés (appareil vérifié).
 *
 * @param page - Page Playwright.
 * @param label - Préfixe lisible (lettres minuscules, court).
 * @returns Pseudo du compte et identifiant.
 */
async function createAccount(page: Page, label: string): Promise<{ pseudo: string; id: string }> {
  const pseudo = newTestPseudo(label);
  await signUpAndConfirm(page, newTestEmail(label));
  await submitPseudo(page, pseudo);
  await setUpKeys(page);
  return { pseudo, id: sessionIdentity(await readAccessToken(page.context())).userId };
}

/**
 * Active les notifications sur cet appareil depuis la page des préférences.
 *
 * @param page - Page Playwright.
 */
async function activatePush(page: Page): Promise<void> {
  await page.goto(SETTINGS_PAGE);
  await page.getByRole('button', { name: ACTIVATE }).click();
  await expect(page.getByRole('status').filter({ hasText: ACTIVATED })).toBeVisible();
}

/**
 * Adresses d'abonnement d'un compte en base.
 *
 * @param userId - Compte.
 * @returns Les adresses, triées.
 */
function subscriptionsOf(userId: string): string[] {
  return sqlRows(
    `select endpoint from private.push_subscriptions where user_id = '${sqlUuid(userId)}'
       order by endpoint;`,
  );
}

/**
 * Nombre de réservations push d'un compte.
 *
 * @param userId - Compte.
 * @returns Le nombre de lignes de private.notification_claims (canal push).
 */
function pushClaimCount(userId: string): number {
  return Number(
    runSql(
      `select count(*) from private.notification_claims
        where recipient_id = '${sqlUuid(userId)}' and channel = 'push';`,
    ),
  );
}

/**
 * Appelle la route du planificateur avec le bon secret.
 *
 * @param request - Client HTTP de Playwright.
 * @returns Le statut HTTP.
 */
async function callDispatch(request: APIRequestContext): Promise<number> {
  const response = await request.post(DISPATCH_PATH, {
    headers: { authorization: `Bearer ${NOTIFICATION_DISPATCH_SECRET}` },
    maxRedirects: 0,
  });
  return response.status();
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
 * Envoie une photo depuis la page du calendrier et attend qu'elle soit prête.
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
      buffer: await makeJpegWithExif(page, 200),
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

/**
 * Décode un segment de JWT.
 *
 * @param segment - Segment base64url.
 * @returns L'objet JSON.
 */
function decodeSegment(segment: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as Record<string, unknown>;
}

/**
 * Vérifie une requête d'envoi reçue par le faux service : POST vide, TTL,
 * Urgency, jeton VAPID de la configuration de test.
 *
 * @param recorded - Requête enregistrée.
 */
function expectEmptyVapidPush(recorded: RecordedPushRequest | undefined): void {
  expect(recorded).toBeDefined();
  const missing: RecordedPushRequest = {
    method: '',
    path: '',
    headers: {},
    bodyLength: -1,
    receivedAt: '',
  };
  const { method, headers, bodyLength } = recorded ?? missing;
  // Aucun contenu (règle 10).
  expect(method).toBe('POST');
  expect(bodyLength).toBe(0);
  expect(headers['content-length']).toBe('0');
  expect(headers['content-type']).toBeUndefined();
  expect(headers['content-encoding']).toBeUndefined();
  expect(headers['ttl']).toBe('86400');
  expect(headers['urgency']).toBe('normal');
  // `Authorization: vapid t=<en-tête>.<charge>.<signature>, k=<clé publique>`.
  const match = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(
    headers['authorization'] ?? '',
  );
  expect(match).not.toBeNull();
  const [, head = '', payload = '', signature = '', key = ''] = match ?? [];
  expect(key).toBe(e2eVapidKeys().publicKey);
  expect(decodeSegment(head)).toEqual({ typ: 'JWT', alg: 'ES256' });
  const claims = decodeSegment(payload);
  expect(Object.keys(claims).sort()).toEqual(['aud', 'exp', 'sub']);
  // Audience : l'origine du service, jamais l'adresse (identifiant d'appareil).
  expect(claims['aud']).toBe(PUSH_STUB_ORIGIN);
  expect(claims['sub']).toBe(E2E_VAPID_SUBJECT);
  // Expiration future, à 24 h au plus (RFC 8292) ; marge d'une minute pour
  // l'écart d'horloge entre le test et le serveur (même machine).
  const nowSeconds = Date.now() / 1000;
  expect(Number(claims['exp'])).toBeGreaterThan(nowSeconds);
  expect(Number(claims['exp'])).toBeLessThanOrEqual(nowSeconds + 24 * 3600 + 60);
  // Signature ES256 brute (r ‖ s) : 64 octets.
  expect(Buffer.from(signature, 'base64url')).toHaveLength(64);
}

test.describe('activation sur cet appareil', () => {
  test('« Activer » enregistre le service worker et l’adresse ; « Désactiver » désabonne et la supprime', async ({
    page,
    context,
    baseURL,
  }) => {
    // Une inscription (Argon2id) : délai élargi.
    test.setTimeout(180_000);

    // Arrange
    const endpoint = stubEndpoint();
    await preparePushDevice(context, endpoint);
    const account = await createAccount(page, 'pu-a');

    // Act : la page, avant tout clic.
    await page.goto('/espace');
    await page.getByRole('link', { name: 'Notifications', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`${SETTINGS_PAGE}$`));
    const activate = page.getByRole('button', { name: ACTIVATE });
    await expect(activate).toBeVisible();

    // Assert : rien n'est demandé au navigateur sans clic (D4) : aucune
    // demande de permission, aucun abonnement push. Le service worker, lui,
    // est enregistré sur toutes les pages depuis l'ADR 0029 (navigation et
    // hors ligne), sans permission.
    expect(
      await page.evaluate(() => localStorage.getItem('lueur-e2e-permission-requests')),
    ).toBeNull();
    expect(
      await page.evaluate(async () => {
        const registration = await navigator.serviceWorker.getRegistration('/');
        return (await registration?.pushManager.getSubscription()) ?? null;
      }),
    ).toBeNull();
    expect(subscriptionsOf(account.id)).toEqual([]);

    // Act : activation.
    await activate.click();
    await expect
      .poll(() => page.evaluate(() => localStorage.getItem('lueur-e2e-permission-requests')))
      .toBe('1');

    // Assert : message, adresse en base pour ce compte seulement.
    await expect(page.getByRole('status').filter({ hasText: ACTIVATED })).toBeVisible();
    expect(subscriptionsOf(account.id)).toEqual([endpoint]);

    // Assert : vrai service worker de notre origine, actif, portée « / ».
    const registration = await page.evaluate(async () => {
      const found = await navigator.serviceWorker.getRegistration('/');
      return found === undefined
        ? null
        : { scope: found.scope, script: found.active?.scriptURL ?? null };
    });
    expect(registration).toEqual({
      scope: `${String(baseURL)}/`,
      script: `${String(baseURL)}/sw.js`,
    });

    // Assert : abonnement demandé avec userVisibleOnly et la clé publique
    // VAPID de la configuration de test.
    const options = await page.evaluate(
      (key) => JSON.parse(localStorage.getItem(key) ?? 'null') as unknown,
      FAKE_OPTIONS_KEY,
    );
    expect(options).toEqual({
      userVisibleOnly: true,
      applicationServerKey: e2eVapidKeys().publicKey,
    });

    // Act + Assert : état conservé au rechargement.
    await page.reload();
    const deactivate = page.getByRole('button', { name: DEACTIVATE });
    await expect(deactivate).toBeVisible();

    // Act : désactivation.
    await deactivate.click();

    // Assert : adresse supprimée, navigateur désabonné, bouton d'activation.
    await expect(page.getByRole('status').filter({ hasText: DEACTIVATED })).toBeVisible();
    expect(subscriptionsOf(account.id)).toEqual([]);
    expect(
      await page.evaluate((key) => localStorage.getItem(key), FAKE_SUBSCRIPTION_KEY),
    ).toBeNull();
    await expect(page.getByRole('button', { name: ACTIVATE })).toBeVisible();
  });

  test('une adresse hors de la liste fermée est refusée, jamais enregistrée ni appelée', async ({
    page,
    context,
  }) => {
    test.setTimeout(180_000);

    // Arrange : le navigateur donnerait une adresse d'un service inconnu.
    const endpoint = `https://exemple.test/push/${randomSuffix()}`;
    await preparePushDevice(context, endpoint);
    const contacted: string[] = [];
    await context.route('https://exemple.test/**', async (route) => {
      contacted.push(route.request().url());
      await route.abort();
    });
    const account = await createAccount(page, 'pu-x');

    // Act
    await page.goto(SETTINGS_PAGE);
    await page.getByRole('button', { name: ACTIVATE }).click();

    // Assert : refus affiché, rien en base, navigateur désabonné, adresse
    // jamais contactée.
    await expect(page.getByRole('alert').filter({ hasText: UNKNOWN_SERVICE })).toBeVisible();
    expect(subscriptionsOf(account.id)).toEqual([]);
    expect(
      runSql(
        `select count(*) from private.push_subscriptions where endpoint like 'https://exemple.test/%';`,
      ),
    ).toBe('0');
    expect(
      await page.evaluate((key) => localStorage.getItem(key), FAKE_SUBSCRIPTION_KEY),
    ).toBeNull();
    expect(contacted).toEqual([]);
    await expect(page.getByRole('button', { name: ACTIVATE })).toBeVisible();
  });
});

test.describe('notification du jour de révélation', () => {
  test('une case ouverte aujourd’hui : un POST vide signé VAPID par appareil, une seule fois ; 410 → abonnement supprimé ; désactivé → rien', async ({
    page,
    browser,
    baseURL,
    request,
  }) => {
    // Quatre comptes (Argon2id) et un envoi de photo : délai élargi.
    test.setTimeout(540_000);

    // Arrange : A expéditrice ; B abonnée (201), C abonnée (410), D abonnée
    // puis désabonnée.
    const beaEndpoint = stubEndpoint();
    const chloeEndpoint = stubEndpoint('gone-');
    const danEndpoint = stubEndpoint();
    const alice = await createAccount(page, 'pu-s');
    const devices = await Promise.all(
      [beaEndpoint, chloeEndpoint, danEndpoint].map(async (endpoint) => {
        const device = await openOtherDevice(browser, baseURL);
        await preparePushDevice(device.context, endpoint);
        return device;
      }),
    );
    const [beaDevice, chloeDevice, danDevice] = devices as [
      (typeof devices)[number],
      (typeof devices)[number],
      (typeof devices)[number],
    ];
    const bea = await createAccount(beaDevice.page, 'pu-b');
    const chloe = await createAccount(chloeDevice.page, 'pu-c');
    const dan = await createAccount(danDevice.page, 'pu-d');
    for (const [device, person] of [
      [beaDevice, bea],
      [chloeDevice, chloe],
      [danDevice, dan],
    ] as const) {
      await becomeContacts(page, device.page, person.pseudo, alice.pseudo);
    }

    // Arrange : abonnements (D se désabonne aussitôt).
    await activatePush(beaDevice.page);
    await activatePush(chloeDevice.page);
    await activatePush(danDevice.page);
    await danDevice.page.getByRole('button', { name: DEACTIVATE }).click();
    await expect(danDevice.page.getByRole('status').filter({ hasText: DEACTIVATED })).toBeVisible();
    expect(subscriptionsOf(bea.id)).toEqual([beaEndpoint]);
    expect(subscriptionsOf(chloe.id)).toEqual([chloeEndpoint]);
    expect(subscriptionsOf(dan.id)).toEqual([]);

    // Arrange : calendrier de A pour B, C et D, une case datée d'aujourd'hui
    // 00:00 dans leur fuseau effectif (le même pour tous).
    const calendarId = await createCalendar(page, 'Avent push');
    for (const person of [bea, chloe, dan]) {
      await addRecipient(page, person.pseudo);
    }
    const today = localToday(bea.id);
    expect(localToday(chloe.id)).toBe(today);
    expect(localToday(dan.id)).toBe(today);
    await sendPhoto(page, calendarId, `${today}T00:00`);

    // Act : la route, relancée tant que les envois ne sont pas arrivés (voir
    // l'en-tête : un appel concurrent d'un autre test peut tenir le verrou).
    await expect
      .poll(
        async () => {
          const received =
            (await recordedPushRequests(pathOf(beaEndpoint))).length > 0 &&
            (await recordedPushRequests(pathOf(chloeEndpoint))).length > 0;
          if (!received) {
            expect(await callDispatch(request)).toBe(200);
          }
          return received;
        },
        { timeout: 30_000 },
      )
      .toBe(true);

    // Assert : B a reçu UN push vide, signé VAPID.
    const beaRequests = await recordedPushRequests(pathOf(beaEndpoint));
    expect(beaRequests).toHaveLength(1);
    expectEmptyVapidPush(beaRequests[0]);
    expect(subscriptionsOf(bea.id)).toEqual([beaEndpoint]);
    expect(pushClaimCount(bea.id)).toBe(1);

    // Assert : C a reçu un push, le service a répondu 410, l'abonnement est
    // supprimé en base.
    expectEmptyVapidPush((await recordedPushRequests(pathOf(chloeEndpoint)))[0]);
    await expect.poll(() => subscriptionsOf(chloe.id), { timeout: 10_000 }).toEqual([]);

    // Act : nouvel appel le même jour.
    expect(await callDispatch(request)).toBe(200);

    // Assert : rien de plus pour B et C (une fois par jour) ; rien pour D
    // (désactivé : aucune réservation push) ni pour A (expéditrice).
    expect(await recordedPushRequests(pathOf(beaEndpoint))).toHaveLength(1);
    expect(await recordedPushRequests(pathOf(chloeEndpoint))).toHaveLength(1);
    expect(await recordedPushRequests(pathOf(danEndpoint))).toEqual([]);
    expect(pushClaimCount(bea.id)).toBe(1);
    expect(pushClaimCount(dan.id)).toBe(0);
    expect(pushClaimCount(alice.id)).toBe(0);

    for (const device of devices) {
      await device.context.close();
    }
  });
});

test.describe('service worker', () => {
  test('/sw.js est servi en JavaScript depuis notre origine', async ({ request, baseURL }) => {
    // Act
    const response = await request.get('/sw.js', { maxRedirects: 0 });

    // Assert
    expect(response.status()).toBe(200);
    expect(response.url()).toBe(`${String(baseURL)}/sw.js`);
    expect(response.headers()['content-type']).toMatch(/^(application|text)\/javascript/);
    const source = await response.text();
    expect(source).toContain(NOTIFICATION_BODY);
    // Aucune ressource tierce ni mise en cache ; seules les navigations sont
    // interceptées (ADR 0029, D2).
    expect(source).not.toMatch(/importScripts|caches\.|indexedDB|https?:\/\//);
    expect(source).toContain("event.request.mode !== 'navigate'");
    // Pastille sans chiffre (ADR 0030, règle 10) : jamais de nombre passé.
    expect(source).toContain('setAppBadge()');
    expect(source).not.toMatch(/setAppBadge\([^)]/);
    // Un clic mène aux calendriers reçus (adresse fixe de notre origine).
    expect(source).toContain("const TARGET_PATH = '/recus';");
  });

  test('un push délivré affiche le texte fixe, sans le contenu reçu', async ({
    page,
    context,
    baseURL,
  }) => {
    // Arrange : permission, puis le vrai service worker, enregistré depuis
    // une page de notre origine (aucun compte nécessaire).
    await context.grantPermissions(['notifications'], { origin: String(baseURL) });
    await page.goto('/');
    const cdp = await context.newCDPSession(page);
    const registrations: { registrationId: string; scopeURL: string; isDeleted: boolean }[] = [];
    cdp.on('ServiceWorker.workerRegistrationUpdated', (event) => {
      registrations.push(...event.registrations);
    });
    await cdp.send('ServiceWorker.enable');
    await page.evaluate(async () => {
      await navigator.serviceWorker.register('/sw.js', { scope: '/' });
      await navigator.serviceWorker.ready;
    });
    const scope = `${String(baseURL)}/`;
    await expect
      .poll(() => registrations.some((entry) => entry.scopeURL === scope && !entry.isDeleted))
      .toBe(true);
    const registrationId =
      registrations.find((entry) => entry.scopeURL === scope && !entry.isDeleted)?.registrationId ??
      '';

    // Act : push avec un contenu piège (le serveur n'en envoie jamais).
    await cdp.send('ServiceWorker.deliverPushMessage', {
      origin: String(baseURL),
      registrationId,
      data: 'contenu-piege-titre-du-calendrier',
    });

    // Assert : une notification au texte fixe, sans le contenu reçu.
    await expect
      .poll(
        () =>
          page.evaluate(async () => {
            const registration = await navigator.serviceWorker.ready;
            const shown = await registration.getNotifications();
            return shown.map((notification) => ({
              title: notification.title,
              body: notification.body,
              tag: notification.tag,
            }));
          }),
        { timeout: 10_000 },
      )
      .toEqual([{ title: 'Lueur', body: NOTIFICATION_BODY, tag: 'lueur-case-ouverte' }]);
    await cdp.detach();
  });
});
