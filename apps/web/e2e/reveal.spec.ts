/**
 * Tests end-to-end de la révélation des fichiers chiffrés (étape 6, ADR 0018),
 * contre la pile Supabase locale (Edge Function `reveal-item` servie par
 * `edge-runtime`) et le build de production.
 *
 * Couvre :
 * - route web `GET /api/item-reveal/{item}/{part}` :
 *   - destinataire AVANT la date → 404 ; APRÈS la date → 200, octets
 *     identiques au fichier déposé, empreinte BLAKE2b-256 égale à
 *     `photo_hash` / `thumbnail_hash` (règle 1 : le serveur relaie un fichier
 *     opaque, sans le modifier) ;
 *   - autre compte → 404, réponses identiques pour un item existant, futur ou
 *     inexistant (aucun oracle) ; sans session → 401 ; adresse mal formée →
 *     400 ; `Sec-Fetch-Site` autre que `same-origin` → 403, sans gel posé ;
 *   - expéditeur → 200 sans gel ni événement (aperçu, D1) ;
 *   - règle 11 : aucune réponse (en-têtes et corps) ne contient `token=` ni
 *     `/object/sign/` ;
 * - gel définitif (N1, D1) : après une livraison au destinataire, retrait du
 *   destinataire, puis remplacement et retrait de la photo refusés par la
 *   base (« déjà ouverte »), depuis un onglet ouvert AVANT le gel dont la vue
 *   proposait encore ces gestes (grille du mois, ADR 0026) ; la vue à jour
 *   la montre « figée » ; contrôle : une photo du même calendrier ouverte mais jamais
 *   livrée (seul l'expéditeur l'a téléchargée) redevient retirable ; le
 *   destinataire retiré reçoit 404 ;
 * - Edge Function réservée au serveur du site (ADR 0052, relecture du lot C,
 *   N1) : la destinataire AUTORISÉE, avec son vrai jeton, qui appelle la
 *   fonction sans l'en-tête `X-Lueur-Reveal-Secret`, avec un mauvais secret
 *   ou avec son propre jeton à la place → 403 sans corps ni chemin signé,
 *   aucun gel posé, alors que la même photo s'ouvre par le site ;
 * - Edge Function appelée avec le secret du site (comme le serveur Next.js) :
 *   401 sans jeton (passerelle), 405 en GET avec un jeton valide, 404 pour
 *   l'item d'un autre, 200 avec un chemin relatif qui, préfixé par l'adresse
 *   de Supabase, livre le même fichier ;
 * - droits par colonne : `select=first_delivered_at` et `select=*` sur
 *   `items` refusés à l'expéditeur comme au destinataire ; les sélections
 *   nommées passent ;
 * - concurrence : livraisons simultanées d'un même item (route web et Edge
 *   Function mêlées) → toutes 200, un seul événement `item_first_delivered`.
 *
 * Dates : les photos sont envoyées avec une date passée pour tout fuseau
 * (2020) ou future pour tout fuseau (2099), comme dans photos.spec.ts ;
 * l'horloge de l'appareil n'est jamais modifiée. Les bornes exactes (une
 * seconde avant `reveal_local`, fuseaux UTC+14 et UTC−12, heure d'été) sont
 * couvertes en base (pgTAP 036, avec `now()` de la transaction).
 *
 * Non couvert ici : l'épuisement des compteurs `item_download` (2000 par
 * compte : pgTAP 036 ; 3000 par IP : unitaire `item-reveal.test.ts`), le
 * déchiffrement dans le navigateur (étape 7).
 */
import { blake2b } from '@noble/hashes/blake2.js';
import {
  expect,
  request as playwrightRequest,
  test,
  type APIRequestContext,
  type BrowserContext,
  type Page,
} from '@playwright/test';

import {
  LOCAL_REVEAL_CALLER_SECRET,
  localSupabaseEnvironment,
} from '../scripts/local-supabase-config.mjs';
import { assignUniqueIp, nextTestIp, openOtherDevice, readAccessToken } from './support/auth-flows';
import { SUPABASE_URL } from './support/local-stack';
import {
  addRecipient,
  becomeContacts,
  bucketNames,
  contactIn,
  createCalendar,
  createVerifiedAccount,
  downloadObject,
  makeJpegWithExif,
  sqlRows,
  sqlUuid,
} from './support/photo-flows';
import {
  closeDay,
  confirmPendingPhotos,
  dayPhotoRow,
  FROZEN,
  openDay,
  sendPhotoForDay,
} from './support/day-editor';

/** Clé publique de développement de la pile locale (exigée par la passerelle). */
const ANON_KEY =
  localSupabaseEnvironment({ siteUrl: 'http://127.0.0.1' })['SUPABASE_ANON_KEY'] ?? '';
/** Adresse de l'Edge Function de révélation. */
const FUNCTION_URL = `${SUPABASE_URL}/functions/v1/reveal-item`;
/** Préfixe d'un chemin signé du bucket des fichiers chiffrés. */
const SIGNED_PREFIX = '/storage/v1/object/sign/item-media/';
/** Message affiché pour une case figée. */
const FROZEN_MESSAGE = 'Cette case est déjà ouverte pour au moins un destinataire';
/** Item jamais créé (UUID v7 bien formé). */
const UNKNOWN_ITEM_ID = '0190f0f0-0000-7000-8000-00000000dead';

test.beforeEach(async ({ context }) => {
  await assignUniqueIp(context);
});

/** Réponse de la route relevée pour les contrôles transverses. */
interface SeenResponse {
  readonly label: string;
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: Buffer;
}

/** Toutes les réponses de la route relevées pendant le test. */
let seen: SeenResponse[] = [];

test.beforeEach(() => {
  seen = [];
});

/**
 * Demande un fichier à la route web de révélation et relève la réponse.
 *
 * @param api - Contexte de requêtes (cookies de la session compris).
 * @param itemId - Item.
 * @param part - Fichier voulu.
 * @param headers - En-têtes supplémentaires.
 * @returns La réponse relevée.
 */
async function reveal(
  api: APIRequestContext,
  itemId: string,
  part: string,
  headers: Record<string, string> = {},
): Promise<SeenResponse> {
  const response = await api.get(`/api/item-reveal/${itemId}/${part}`, {
    // Posé par tout navigateur ; un contexte de requêtes ne l'envoie pas.
    headers: { 'sec-fetch-site': 'same-origin', ...headers },
    failOnStatusCode: false,
    maxRedirects: 0,
  });
  const observed = {
    label: `${itemId}/${part}`,
    status: response.status(),
    headers: response.headers(),
    body: await response.body(),
  };
  seen.push(observed);
  return observed;
}

/**
 * En-têtes d'un refus, sans ce qui varie d'une réponse à l'autre.
 *
 * @param response - Réponse relevée.
 * @returns Les en-têtes comparables.
 */
function stableHeaders(response: SeenResponse): Record<string, string> {
  // `date` change à chaque réponse, le nonce de la CSP aussi (par requête).
  return Object.fromEntries(
    Object.entries(response.headers)
      .filter(([name]) => name !== 'date')
      .map(([name, value]) => [name, value.replace(/'nonce-[^']+'/g, "'nonce-…'")]),
  );
}

/**
 * Vérifie un refus de la route : statut, corps vide, en-têtes sans cache.
 *
 * @param response - Réponse relevée.
 * @param status - Statut attendu.
 */
function expectRouteRefusal(response: SeenResponse, status: number): void {
  expect(response.status, response.label).toBe(status);
  expect(response.body).toHaveLength(0);
  expect(response.headers['cache-control']).toBe('no-store, private');
  expect(response.headers['x-content-type-options']).toBe('nosniff');
}

/**
 * Empreinte BLAKE2b-256 en hexadécimal (celle de `hashMediaEnvelope`).
 *
 * @param bytes - Octets.
 * @returns L'empreinte.
 */
function blake2bHex(bytes: Uint8Array): string {
  return Buffer.from(blake2b(bytes, { dkLen: 32 })).toString('hex');
}

/**
 * Empreintes enregistrées en base pour un item.
 *
 * @param itemId - Item.
 * @returns `{ photo, thumbnail }` en hexadécimal.
 */
function storedHashes(itemId: string): { photo: string; thumbnail: string } {
  const [row = ''] = sqlRows(
    `select encode(photo_hash, 'hex') || '|' || encode(thumbnail_hash, 'hex')
       from public.items where id = '${sqlUuid(itemId)}';`,
  );
  const [photo = '', thumbnail = ''] = row.split('|');
  return { photo, thumbnail };
}

/**
 * État de livraison d'un item, lu en superutilisateur.
 *
 * @param itemId - Item.
 * @returns `delivered` (gel posé ou non) et le nombre d'événements
 *   `item_first_delivered`.
 */
function deliveryState(itemId: string): { delivered: boolean; events: number } {
  const id = sqlUuid(itemId);
  const [row = ''] = sqlRows(
    `select (i.first_delivered_at is not null)::text || '|' ||
            (select count(*) from audit.audit_log as l
              where l.action = 'item_first_delivered' and l.target_id = i.id)
       from public.items as i where i.id = '${id}';`,
  );
  const [delivered, events] = row.split('|');
  return { delivered: delivered === 'true', events: Number(events) };
}

/**
 * Items d'un calendrier par date d'ouverture.
 *
 * @param calendarId - Calendrier.
 * @returns Les identifiants, par date d'ouverture.
 */
function itemIds(calendarId: string): string[] {
  return sqlRows(
    `select id from public.items where calendar_id = '${sqlUuid(calendarId)}'
       order by reveal_local, id;`,
  );
}

/**
 * Ligne d'une photo de l'édition du jour ouverte, par sa date affichée.
 *
 * @param page - Page du calendrier.
 * @param when - Fragment de la date affichée.
 * @returns Le localisateur.
 */
function photoRow(page: Page, when: string) {
  return dayPhotoRow(page, when);
}

/**
 * Envoie une photo par l'édition de son jour et attend « prête ».
 *
 * @param page - Page du calendrier.
 * @param hue - Teinte de l'image de test.
 * @param when - Date et heure (AAAA-MM-JJTHH:MM).
 */
async function sendPhoto(page: Page, hue: number, when: string): Promise<void> {
  await sendPhotoForDay(page, hue, when);
}

/**
 * Appelle l'Edge Function directement. Par défaut avec le secret du serveur
 * du site (valeur de développement de la pile locale, ADR 0052), comme le
 * fait le serveur Next.js ; `callerSecret: null` simule un client scripté
 * qui n'a que son jeton.
 *
 * @param options - Méthode, jeton, secret de l'appelant et corps.
 * @returns La réponse.
 */
async function callFunction(options: {
  method?: 'GET' | 'POST';
  token?: string | null;
  callerSecret?: string | null;
  body?: unknown;
}): Promise<Response> {
  const headers: Record<string, string> = { apikey: ANON_KEY };
  const callerSecret =
    options.callerSecret === undefined ? LOCAL_REVEAL_CALLER_SECRET : options.callerSecret;
  if (callerSecret !== null) {
    headers['X-Lueur-Reveal-Secret'] = callerSecret;
  }
  if (options.token !== null && options.token !== undefined) {
    headers['Authorization'] = `Bearer ${options.token}`;
  }
  const method = options.method ?? 'POST';
  if (method === 'POST') {
    headers['Content-Type'] = 'application/json';
  }
  return fetch(FUNCTION_URL, {
    method,
    headers,
    redirect: 'manual',
    ...(method === 'POST' ? { body: JSON.stringify(options.body ?? {}) } : {}),
  });
}

/**
 * Lit `items` par PostgREST sous la session d'un compte.
 *
 * @param context - Contexte du compte.
 * @param itemId - Item.
 * @param select - Colonnes demandées.
 * @returns Statut et corps.
 */
async function selectItem(
  context: BrowserContext,
  itemId: string,
  select: string,
): Promise<{ status: number; body: string }> {
  const response = await fetch(
    `${SUPABASE_URL}/rest/v1/items?select=${encodeURIComponent(select)}&id=eq.${sqlUuid(itemId)}`,
    { headers: { apikey: ANON_KEY, Authorization: `Bearer ${await readAccessToken(context)}` } },
  );
  return { status: response.status, body: await response.text() };
}

/**
 * Vérifie qu'une réponse ne contient aucune trace d'URL signée (règle 11).
 *
 * @param response - Réponse relevée.
 */
function expectNoSignedUrl(response: SeenResponse): void {
  const text = `${JSON.stringify(response.headers)}\n${response.body.toString('latin1')}`;
  expect(text, response.label).not.toContain('token=');
  expect(text, response.label).not.toContain('/object/sign/');
}

test.describe('révélation d’une photo', () => {
  test('avant / après la date, autre compte, expéditeur, gel définitif, Edge Function et droits par colonne', async ({
    page,
    context,
    browser,
    baseURL,
  }) => {
    // Trois comptes (Argon2id) et quatre envois : délai élargi.
    test.setTimeout(360_000);

    // Arrange : A (expéditrice) et B (destinataire) en contact ; E sans lien.
    const alice = await createVerifiedAccount(page, 'rv-a');
    const second = await openOtherDevice(browser, baseURL);
    const bea = await createVerifiedAccount(second.page, 'rv-b');
    const third = await openOtherDevice(browser, baseURL);
    await createVerifiedAccount(third.page, 'rv-e');
    await becomeContacts(second.page, page, alice, bea);
    const calendarId = await createCalendar(page, 'Calendrier révélé');

    // Arrange : quatre photos. 2020 : ouvertes pour tout fuseau ; 2099 :
    // fermées. Envoyées AVANT tout destinataire : rien n'est encore figé.
    await sendPhoto(page, 30, '2020-01-01T00:00');
    await sendPhoto(page, 90, '2020-01-02T00:00');
    await sendPhoto(page, 150, '2020-01-03T00:00');
    await sendPhoto(page, 210, '2099-12-24T08:00');
    await closeDay(page);
    const ids = itemIds(calendarId).map(sqlUuid);
    expect(ids).toHaveLength(4);

    // Arrange : un second onglet ouvert MAINTENANT sur le 1er janvier 2020 ;
    // sa vue, jamais rechargée, proposera encore « Remplacer » et « Retirer »
    // après le gel (k).
    const staleTab = await context.newPage();
    await staleTab.goto(`/calendriers/${calendarId}`);
    await openDay(staleTab, '2020-01-01');
    await expect(
      photoRow(staleTab, '1 janvier 2020').getByRole('button', { name: /^Retirer la photo du/ }),
    ).toBeVisible();

    // Arrange : B devient destinataire ; les photos prêtes lui sont partagées.
    await addRecipient(page, bea);
    await expect
      .poll(
        () =>
          sqlRows(
            `select count(*) from public.item_keys k join public.items i on i.id = k.item_id
               where i.calendar_id = '${sqlUuid(calendarId)}'
                 and k.recipient_id <> i.sender_id and k.item_revision = i.revision;`,
          ),
        { timeout: 20_000 },
      )
      .toEqual(['4']);
    const [openedId = '', controlId = '', concurrentId = '', futureId = ''] = ids;
    const beaApi = second.context.request;
    const eveApi = third.context.request;
    const beaToken = await readAccessToken(second.context);
    const eveToken = await readAccessToken(third.context);

    // Act + Assert (a) : destinataire AVANT la date → 404, rien n'est gelé.
    expectRouteRefusal(await reveal(beaApi, futureId, 'photo'), 404);
    expectRouteRefusal(await reveal(beaApi, futureId, 'thumbnail'), 404);
    expect(deliveryState(futureId)).toEqual({ delivered: false, events: 0 });

    // Act + Assert (b) : destinataire APRÈS la date → 200, fichier identique.
    const hashes = storedHashes(openedId);
    for (const part of ['photo', 'thumbnail'] as const) {
      const response = await reveal(beaApi, openedId, part);
      expect(response.status, part).toBe(200);
      expect(response.headers['content-type']).toBe('application/octet-stream');
      expect(response.headers['cache-control']).toBe('no-store, private');
      expect(response.headers['x-content-type-options']).toBe('nosniff');
      expect(response.headers['content-disposition']).toBe('attachment; filename="lueur.bin"');
      // Next.js peut transmettre un flux en morceaux et retirer la longueur
      // posée par la route ; si elle est présente, elle doit être exacte.
      expect([undefined, String(response.body.length)]).toContain(
        response.headers['content-length'],
      );
      expect(blake2bHex(response.body)).toBe(hashes[part]);
      expect(
        response.body.equals(await downloadObject(`${calendarId}/${openedId}/1/${part}`)),
      ).toBe(true);
    }
    // Gel posé une fois, un seul événement pour les deux fichiers.
    expect(deliveryState(openedId)).toEqual({ delivered: true, events: 1 });

    // Act + Assert (c) : autre compte → 404, identique pour un item ouvert,
    // fermé ou inexistant (aucun oracle) ; même réponse que B avant la date.
    const eveOpened = await reveal(eveApi, openedId, 'photo');
    const eveFuture = await reveal(eveApi, futureId, 'photo');
    const eveUnknown = await reveal(eveApi, UNKNOWN_ITEM_ID, 'photo');
    const beaFuture = await reveal(beaApi, futureId, 'photo');
    for (const response of [eveOpened, eveFuture, eveUnknown, beaFuture]) {
      expectRouteRefusal(response, 404);
      expect(stableHeaders(response)).toEqual(stableHeaders(eveOpened));
    }

    // Act + Assert (d) : sans session → 401.
    const anonymous = await playwrightRequest.newContext({
      ...(baseURL === undefined ? {} : { baseURL }),
      extraHTTPHeaders: { 'x-forwarded-for': nextTestIp() },
    });
    expectRouteRefusal(await reveal(anonymous, openedId, 'photo'), 401);
    await anonymous.dispose();

    // Act + Assert (e) : adresse mal formée → 400.
    expectRouteRefusal(await reveal(beaApi, openedId, 'original'), 400);
    expectRouteRefusal(await reveal(beaApi, openedId.toUpperCase(), 'photo'), 400);
    expectRouteRefusal(await reveal(beaApi, 'pas-un-uuid', 'photo'), 400);

    // Act + Assert (f) : requête d'une autre origine → 403, AVANT toute
    // décision : le contrôle, ouvert pour B, n'est pas gelé.
    for (const fetchSite of ['cross-site', 'same-site', 'none']) {
      expectRouteRefusal(
        await reveal(beaApi, controlId, 'photo', { 'sec-fetch-site': fetchSite }),
        403,
      );
    }
    // En-tête absent (vieux navigateur, script) : refusé aussi (ASVS 3.5.3).
    const withoutHeader = await beaApi.get(`/api/item-reveal/${controlId}/photo`);
    expect(withoutHeader.status()).toBe(403);
    expect(deliveryState(controlId)).toEqual({ delivered: false, events: 0 });

    // Act + Assert (g) : l'expéditrice télécharge (aperçu) → 200 sans gel.
    for (const itemId of [futureId, controlId]) {
      const response = await reveal(context.request, itemId, 'photo');
      expect(response.status).toBe(200);
      expect(blake2bHex(response.body)).toBe(storedHashes(itemId).photo);
      expect(deliveryState(itemId)).toEqual({ delivered: false, events: 0 });
    }

    // Act + Assert (h0) : Edge Function réservée au serveur du site
    // (ADR 0052). B est destinataire, les deux photos lui sont ouvertes (la
    // première déjà livrée par le site en (b), le contrôle jamais livré) et
    // son jeton est valide ; elle appelle la fonction comme le ferait un
    // client scripté : sans l'en-tête, avec un mauvais secret, ou avec son
    // jeton en guise de secret → 403, corps vide, aucun chemin signé, et
    // aucune livraison enregistrée (le contrôle reste non gelé).
    const scriptedAttempts = [
      { label: 'sans en-tête', callerSecret: null },
      { label: 'mauvais secret', callerSecret: `${LOCAL_REVEAL_CALLER_SECRET}-faux` },
      { label: 'secret tronqué', callerSecret: LOCAL_REVEAL_CALLER_SECRET.slice(0, -1) },
      { label: 'jeton à la place du secret', callerSecret: beaToken },
    ];
    for (const attempt of scriptedAttempts) {
      for (const [itemId, part] of [
        [openedId, 'photo'],
        [openedId, 'thumbnail'],
        [controlId, 'photo'],
      ] as const) {
        const refused = await callFunction({
          token: beaToken,
          callerSecret: attempt.callerSecret,
          body: { itemId, part },
        });
        expect(refused.status, `${attempt.label} (${part})`).toBe(403);
        expect(refused.headers.get('cache-control')).toBe('no-store');
        // Marque du refus de l'appelant, distincte d'un refus d'accès.
        expect(refused.headers.get('x-lueur-caller-rejected')).toBe('1');
        const text = await refused.text();
        expect(text, attempt.label).toBe('');
        expect(text).not.toContain('token=');
      }
    }
    expect(deliveryState(controlId)).toEqual({ delivered: false, events: 0 });
    expect(deliveryState(openedId)).toEqual({ delivered: true, events: 1 });
    // La même destinataire ouvre la même photo par le site (le serveur
    // présente le secret) : 200, fichier identique.
    const viaSite = await reveal(beaApi, openedId, 'photo');
    expect(viaSite.status).toBe(200);
    expect(blake2bHex(viaSite.body)).toBe(hashes.photo);
    expectNoSignedUrl(viaSite);

    // Act + Assert (h) : Edge Function appelée avec le secret du site.
    // Sans jeton : refusé par la passerelle (verify_jwt) → 401.
    const noToken = await callFunction({ token: null, body: { itemId: openedId, part: 'photo' } });
    expect(noToken.status).toBe(401);
    expect(await noToken.text()).not.toContain('token=');
    // GET avec un jeton valide : la fonction elle-même répond 405.
    const wrongMethod = await callFunction({ method: 'GET', token: beaToken });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get('cache-control')).toBe('no-store');
    // Item d'un autre (E n'est ni expéditeur ni destinataire) → 404, corps vide.
    const foreign = await callFunction({
      token: eveToken,
      body: { itemId: openedId, part: 'photo' },
    });
    expect(foreign.status).toBe(404);
    expect(await foreign.text()).toBe('');
    // Destinataire, item fermé → 404 ; corps invalide → 400.
    const closed = await callFunction({
      token: beaToken,
      body: { itemId: futureId, part: 'photo' },
    });
    expect(closed.status).toBe(404);
    const invalid = await callFunction({
      token: beaToken,
      body: { itemId: openedId, part: 'photo', userId: 'x' },
    });
    expect(invalid.status).toBe(400);
    // Destinataire, item ouvert → 200, chemin RELATIF du bucket, 60 s ; le
    // chemin préfixé par l'adresse de Supabase livre le même fichier.
    const granted = await callFunction({
      token: beaToken,
      body: { itemId: openedId, part: 'thumbnail' },
    });
    expect(granted.status).toBe(200);
    expect(granted.headers.get('cache-control')).toBe('no-store');
    const grant = (await granted.json()) as { path: string; expiresIn: number };
    expect(grant.expiresIn).toBe(60);
    expect(grant.path.startsWith(SIGNED_PREFIX)).toBe(true);
    expect(grant.path).toContain('?token=');
    const viaSignedPath = await fetch(`${SUPABASE_URL}${grant.path}`);
    expect(viaSignedPath.status).toBe(200);
    expect(blake2bHex(new Uint8Array(await viaSignedPath.arrayBuffer()))).toBe(hashes.thumbnail);

    // Act + Assert (i) : droits par colonne sur items (D1) : la date de
    // première livraison n'est lisible ni par l'expéditrice ni par la
    // destinataire, y compris par `*` ; les colonnes nommées restent lisibles.
    for (const reader of [context, second.context]) {
      for (const select of ['first_delivered_at', '*', 'id,first_delivered_at']) {
        const denied = await selectItem(reader, openedId, select);
        expect([401, 403], `select=${select}`).toContain(denied.status);
        expect(denied.body).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
      }
      const named = await selectItem(reader, openedId, 'id,revision,status');
      expect(named.status).toBe(200);
      expect(JSON.parse(named.body)).toEqual([{ id: openedId, revision: 1, status: 'ready' }]);
    }

    // Act (j) : livraisons simultanées d'un item jamais livré, par la route
    // web et par l'Edge Function, mêlées.
    const [routeResponses, functionResponses] = await Promise.all([
      Promise.all(
        [0, 1, 2, 3].map(() =>
          beaApi.get(`/api/item-reveal/${concurrentId}/photo`, {
            headers: { 'sec-fetch-site': 'same-origin' },
          }),
        ),
      ),
      Promise.all(
        [0, 1, 2, 3].map(() =>
          callFunction({ token: beaToken, body: { itemId: concurrentId, part: 'thumbnail' } }),
        ),
      ),
    ]);

    // Assert (j) : toutes accordées, gel posé, UN SEUL événement.
    expect(routeResponses.map((response) => response.status())).toEqual([200, 200, 200, 200]);
    for (const response of routeResponses) {
      expectNoSignedUrl({
        label: 'livraison simultanée',
        status: response.status(),
        headers: response.headers(),
        body: await response.body(),
      });
    }
    expect(functionResponses.map((response) => response.status)).toEqual([200, 200, 200, 200]);
    expect(deliveryState(concurrentId)).toEqual({ delivered: true, events: 1 });

    // Act (k) : l'expéditrice retire la destinataire du calendrier.
    await page.reload();
    await contactIn(page, 'Destinataires', bea)
      .getByRole('button', { name: `Retirer ${bea}` })
      .click();
    // Retrait en deux temps (ADR 0028, D3).
    await contactIn(page, 'Destinataires', bea)
      .getByRole('button', { name: 'Confirmer le retrait' })
      .click();
    await expect(contactIn(page, 'Contacts à ajouter', bea)).toBeVisible();

    // Assert (k) : la destinataire retirée ne reçoit plus rien (404).
    expectRouteRefusal(await reveal(beaApi, openedId, 'photo'), 404);

    // Assert (k, gel définitif) : la photo livrée ne peut plus être
    // remplacée ni retirée, alors qu'aucun destinataire actuel ne l'a ouverte :
    // la base refuse, même depuis la vue périmée du second onglet.
    await photoRow(staleTab, '1 janvier 2020')
      .getByLabel(/^Remplacer la photo du/)
      .setInputFiles({
        name: 'autre.jpg',
        mimeType: 'image/jpeg',
        buffer: await makeJpegWithExif(staleTab, 270),
      });
    await confirmPendingPhotos(staleTab.getByRole('dialog'));
    const staleAlert = staleTab.getByRole('dialog').getByRole('alert');
    await expect(staleAlert).toContainText(FROZEN_MESSAGE, {
      timeout: 30_000,
    });
    await photoRow(staleTab, '1 janvier 2020')
      .getByRole('button', { name: /^Retirer la photo du/ })
      .click();
    await photoRow(staleTab, '1 janvier 2020')
      .getByRole('button', { name: 'Retirer définitivement' })
      .click();
    await expect(staleAlert).toContainText(FROZEN_MESSAGE);
    await staleTab.close();
    // La vue à jour la montre figée, sans « Remplacer » ni « Retirer ».
    await page.reload();
    await openDay(page, '2020-01-01');
    await expect(photoRow(page, '1 janvier 2020').locator('.contact-list__status')).toHaveText(
      FROZEN,
    );
    await expect(photoRow(page, '1 janvier 2020').getByLabel(/^Remplacer la photo/)).toHaveCount(0);
    await expect(
      photoRow(page, '1 janvier 2020').getByRole('button', { name: /^Retirer la photo/ }),
    ).toHaveCount(0);
    expect(itemIds(calendarId)).toContain(openedId);
    expect(sqlRows(`select revision from public.items where id = '${openedId}';`)).toEqual(['1']);
    expect(await bucketNames(`${calendarId}/${openedId}/1`)).toEqual(['photo', 'thumbnail']);

    // Témoin (k) : la photo ouverte mais jamais livrée (aperçu de
    // l'expéditrice, requêtes d'une autre origine refusées) redevient
    // retirable sans destinataire : le gel ci-dessus vient bien de la livraison.
    await page.reload();
    await openDay(page, '2020-01-02');
    await photoRow(page, '2 janvier 2020')
      .getByRole('button', { name: /^Retirer la photo du/ })
      .click();
    await photoRow(page, '2 janvier 2020')
      .getByRole('button', { name: 'Retirer définitivement' })
      .click();
    await expect(photoRow(page, '2 janvier 2020')).toHaveCount(0, { timeout: 20_000 });
    expect(itemIds(calendarId)).not.toContain(controlId);

    // Assert (règle 11) : aucune réponse de la route ne porte d'URL signée.
    // 19 réponses relevées (a à k, dont celle de h0), plus les 4 livraisons
    // simultanées.
    expect(seen).toHaveLength(19);
    for (const response of seen) {
      expectNoSignedUrl(response);
    }

    await second.context.close();
    await third.context.close();
  });
});
