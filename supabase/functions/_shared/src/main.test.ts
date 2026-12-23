/**
 * Tests du branchement réel de l'Edge Function `reveal-item` (étape 6,
 * ADR 0018, D2 et D3 ; relecture de sécurité B1) : `createRevealDependencies`
 * avec un `fetch` factice (aucun réseau, aucun Deno), seul et branché sur
 * `handleRevealRequest`.
 *
 * Règles protégées :
 * - séparation des secrets : la clé service_role ne part JAMAIS vers
 *   `/auth/v1/user` ; le jeton de l'utilisateur ne part JAMAIS vers la base
 *   ni vers le stockage ;
 * - chaque appel : URL exacte (adresse de configuration sans barre finale),
 *   méthode, en-têtes, corps exact, `redirect: 'error'` (les clés ne suivent
 *   jamais un hôte imprévu) et signal de délai ;
 * - jeton (`GET /auth/v1/user`) : 200 et compte UUID → identité (compte
 *   renvoyé par Auth, jamais le `sub` du jeton ; session du jeton) ; 5xx et
 *   429 → exception (503 : panne ou limitation d'Auth, jamais présentée comme
 *   une déconnexion) ; tout autre statut → `null` (401) ; réponse 200 au
 *   corps illisible, vide, null, sans id ou à l'id non UUID → exception
 *   (503) ; `session_id` illisible → `null` (401) ;
 * - décision (`POST /rest/v1/rpc/authorize_item_delivery`) : 200 + `null` →
 *   `not_found` (404, aucun oracle) ; 200 + chaîne non vide → `granted` ;
 *   toute autre forme ou corps illisible → `failed` ; erreur 42501, 23514,
 *   22023 → `forbidden`, `throttled`, `invalid` ; tout autre code ou corps
 *   illisible → `failed` ;
 * - signature (`POST /storage/v1/object/sign/item-media/…`) : segments
 *   `objectName` de forme exacte exigé (uuid/uuid/révision/photo|thumbnail,
 *   minuscules), sinon `null` SANS appel portant la clé service_role (`..`,
 *   `.`, segment vide, autre point de l'API…) ; corps `{ expiresIn }`, `signedURL` préfixé par
 *   `{base}/storage/v1` ; toute autre réponse → `null` ;
 * - pannes réseau : l'exception remonte, le traitement répond 503 signalé ;
 * - journal (règles 5 et 11) : `reveal-item: <code>` seulement, sans clé,
 *   jeton, URL ni identifiant ;
 * - secret de l'appelant (ADR 0052) : configuration lue par
 *   `readRevealConfiguration` (variable absente, vide ou de moins de 32
 *   caractères → erreur sans nom ni valeur, la fonction ne démarre pas) ;
 *   comparaison réelle (`@lueur/crypto/shared-secret`) : sans en-tête ou
 *   mauvais secret → 403 et AUCUN appel `fetch` (ni Auth, ni base, ni
 *   stockage) ; bon secret → livraison ; secret jamais journalisé.
 */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
  type MockInstance,
} from 'vitest';

import localConfig from '../../../config.jsonc?raw';
import {
  createRevealDependencies,
  MIN_CALLER_SECRET_LENGTH,
  readRevealConfiguration,
} from './main.ts';
import { handleRevealRequest, type RevealDependencies } from './reveal-item.ts';

/** Adresse de Supabase vue par la fonction (barre finale volontaire). */
const SUPABASE_URL = 'http://kong:8000/';
/** Base attendue des appels (sans barre finale). */
const BASE = 'http://kong:8000';
/** Clés factices, distinctes et reconnaissables. */
const ANON_KEY =
  // Valeur factice, assemblée pour ne pas ressembler à un secret (gitleaks).
  ['cle-anon-fact', 'ice-0123456789'].join('');
const SERVICE_ROLE_KEY =
  // Valeur factice, assemblée pour ne pas ressembler à un secret (gitleaks).
  ['cle-service-role-', 'factice-9876543210'].join('');
/** Secret du serveur du site, factice (≥ 32 caractères). */
const CALLER_SECRET =
  // Valeur factice, répétitive pour ne pas ressembler à un secret (gitleaks).
  'appelant-factice-de-test-'.repeat(2);
/** Compte renvoyé par Supabase Auth. */
const USER_ID = '0190f0f0-0000-7000-8000-000000000001';
/** Session du jeton. */
const SESSION_ID = '0190f0f0-0000-7000-8000-0000000000aa';
/** Item de test (UUID v7). */
const ITEM_ID = '0190f0f0-0000-7000-8000-0000000000e1';
/** Chemin de l'objet renvoyé par la base. */
const OBJECT_NAME = `0190f0f0-0000-7000-8000-0000000000d1/${ITEM_ID}/1/photo`;
/** Jeton de l'URL signée. */
const SIGNED_TOKEN =
  // Valeur factice, assemblée pour ne pas ressembler à un secret (gitleaks).
  ['c2lnbmVk', 'dXJs', 'dG9rZW4'].join('.');
/** Chemin signé renvoyé par l'API de stockage (relatif à /storage/v1). */
const SIGNED_URL_PATH = `/object/sign/item-media/${OBJECT_NAME}?token=${SIGNED_TOKEN}`;

/**
 * Encode une valeur en base64url sans remplissage (comme dans un JWT).
 *
 * @param text - Texte ASCII.
 * @returns Le texte encodé.
 */
function base64Url(text: string): string {
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Fabrique un jeton de forme JWT (signature factice : la vérification est
 * celle de Supabase Auth, simulée ici).
 *
 * @param payload - Charge utile, en texte (JSON en général).
 * @returns Le jeton.
 */
function fakeJwt(payload: string): string {
  return `${base64Url('{"alg":"HS256","typ":"JWT"}')}.${base64Url(payload)}.c2lnbmF0dXJlLWZhY3RpY2U`;
}

/** Contexte d'un jeton de notre projet. */
const CONTEXT = { iss: `${BASE}/auth/v1`, aud: 'authenticated', role: 'authenticated' };

/** Jeton nominal : `sub` volontairement différent du compte renvoyé par Auth. */
const ACCESS_TOKEN = fakeJwt(
  JSON.stringify({
    sub: '0190f0f0-0000-7000-8000-0000000000ff',
    session_id: SESSION_ID,
    ...CONTEXT,
  }),
);

/** Fabrique de réponse (une nouvelle par appel : un corps ne se lit qu'une fois). */
type Reply = () => Response | Promise<Response>;

/**
 * Réponse JSON.
 *
 * @param status - Statut.
 * @param body - Valeur sérialisée.
 * @returns La fabrique.
 */
function json(status: number, body: unknown): Reply {
  return () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
}

/**
 * Réponse au corps brut (illisible en JSON par exemple).
 *
 * @param status - Statut.
 * @param text - Corps.
 * @returns La fabrique.
 */
function raw(status: number, text: string): Reply {
  return () => new Response(text, { status });
}

/** Panne réseau (le `fetch` lève, message contenant un secret). */
const networkFailure: Reply = () =>
  Promise.reject(new TypeError(`fetch failed ${SERVICE_ROLE_KEY} ${ACCESS_TOKEN}`));

/** Réponses réglables, par service appelé. */
interface Replies {
  auth: Reply;
  rpc: Reply;
  sign: Reply;
}

let replies: Replies;
let fetchMock: Mock<typeof fetch>;
let consoleError: MockInstance<typeof console.error>;
let dependencies: RevealDependencies;

beforeEach(() => {
  // Cas nominal : jeton valide, livraison accordée, URL signée créée.
  replies = {
    auth: json(200, { id: USER_ID, aud: 'authenticated' }),
    rpc: json(200, OBJECT_NAME),
    sign: json(200, { signedURL: SIGNED_URL_PATH }),
  };
  fetchMock = vi.fn<typeof fetch>((input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith(`${BASE}/auth/v1/`)) {
      return Promise.resolve(replies.auth());
    }
    if (url.startsWith(`${BASE}/rest/v1/`)) {
      return Promise.resolve(replies.rpc());
    }
    if (url.startsWith(`${BASE}/storage/v1/`)) {
      return Promise.resolve(replies.sign());
    }
    return Promise.reject(new Error('adresse inattendue'));
  });
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  dependencies = createRevealDependencies({
    supabaseUrl: SUPABASE_URL,
    anonKey: ANON_KEY,
    serviceRoleKey: SERVICE_ROLE_KEY,
    callerSecret: CALLER_SECRET,
    fetch: fetchMock,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Appel relevé : URL, options et en-têtes normalisés. */
interface RecordedCall {
  readonly url: string;
  readonly init: RequestInit;
  readonly headers: Headers;
}

/**
 * Appels faits au `fetch` factice, dans l'ordre.
 *
 * @returns Les appels.
 */
function recordedCalls(): RecordedCall[] {
  return fetchMock.mock.calls.map(([input, init = {}]) => ({
    url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    init,
    headers: new Headers(init.headers),
  }));
}

/**
 * Seul appel relevé.
 *
 * @returns L'appel.
 */
function onlyCall(): RecordedCall {
  const calls = recordedCalls();
  expect(calls).toHaveLength(1);
  const [call] = calls;
  if (call === undefined) {
    throw new Error('aucun appel');
  }
  return call;
}

/**
 * Corps texte d'un appel (les dépendances n'envoient que du JSON en texte).
 *
 * @param call - Appel relevé.
 * @returns Le corps, ou une chaîne vide s'il est absent.
 */
function bodyText(call: RecordedCall): string {
  const { body } = call.init;
  if (body === undefined || body === null) {
    return '';
  }
  expect(typeof body).toBe('string');
  return body as string;
}

/**
 * Vérifie les options communes à tout appel : aucune redirection suivie,
 * délai borné.
 *
 * @param call - Appel relevé.
 */
function expectGuardedCall(call: RecordedCall): void {
  expect(call.init.redirect).toBe('error');
  expect(call.init.signal).toBeInstanceOf(AbortSignal);
}

/**
 * Vérifie qu'un appel porte la clé service_role, et jamais le jeton de
 * l'utilisateur ni la clé publique.
 *
 * @param call - Appel relevé.
 */
function expectServiceCall(call: RecordedCall): void {
  expect(call.headers.get('apikey')).toBe(SERVICE_ROLE_KEY);
  expect(call.headers.get('authorization')).toBe(`Bearer ${SERVICE_ROLE_KEY}`);
  expect(call.headers.get('content-type')).toBe('application/json');
  const everything = `${call.url}\n${JSON.stringify([...call.headers])}\n${bodyText(call)}`;
  expect(everything).not.toContain(ACCESS_TOKEN);
  expect(everything).not.toContain(ANON_KEY);
}

/**
 * Requête valide de révélation.
 *
 * @param token - Jeton porté.
 * @returns La requête.
 */
function revealRequest(
  token: string = ACCESS_TOKEN,
  callerSecret: string | null = CALLER_SECRET,
): Request {
  return new Request('http://functions.test/reveal-item', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(callerSecret === null ? {} : { 'X-Lueur-Reveal-Secret': callerSecret }),
    },
    body: JSON.stringify({ itemId: ITEM_ID, part: 'photo' }),
  });
}

/**
 * Vérifie que le journal ne contient aucun secret.
 */
function expectNoSecretLogged(): void {
  const text = JSON.stringify(consoleError.mock.calls);
  for (const secret of [
    SERVICE_ROLE_KEY,
    ANON_KEY,
    ACCESS_TOKEN,
    CALLER_SECRET,
    SIGNED_TOKEN,
    'token=',
    'http',
    ITEM_ID,
    USER_ID,
    SESSION_ID,
  ]) {
    expect(text).not.toContain(secret);
  }
}

describe('verifyAccessToken (GET /auth/v1/user)', () => {
  it('appelle Auth avec la clé publique et le jeton, jamais la clé service_role', async () => {
    const identity = await dependencies.verifyAccessToken(ACCESS_TOKEN);

    // Le `sub` du jeton (non vérifié localement) n'est jamais utilisé.
    expect(identity).toEqual({ userId: USER_ID, sessionId: SESSION_ID });
    const call = onlyCall();
    expect(call.url).toBe(`${BASE}/auth/v1/user`);
    expect(call.init.method).toBe('GET');
    expect(call.init.body).toBeUndefined();
    expect(call.headers.get('apikey')).toBe(ANON_KEY);
    expect(call.headers.get('authorization')).toBe(`Bearer ${ACCESS_TOKEN}`);
    expect(JSON.stringify([...call.headers])).not.toContain(SERVICE_ROLE_KEY);
    expectGuardedCall(call);
  });

  it.each([429, 500, 502, 503, 504])(
    'lève une exception pour une panne ou une limitation d’Auth (%i)',
    async (status) => {
      replies.auth = raw(status, 'panne');

      await expect(dependencies.verifyAccessToken(ACCESS_TOKEN)).rejects.toThrow();
    },
  );

  it.each([201, 204, 301, 400, 401, 403, 404, 422])(
    'rend null pour un statut %i d’Auth',
    async (status) => {
      replies.auth =
        status === 204 ? () => new Response(null, { status }) : json(status, { id: USER_ID });

      await expect(dependencies.verifyAccessToken(ACCESS_TOKEN)).resolves.toBeNull();
    },
  );

  it.each([
    ['corps illisible', raw(200, 'pas du json')],
    ['corps vide', raw(200, '')],
    ['id absent', json(200, { aud: 'authenticated' })],
    ['id non UUID', json(200, { id: 'compte-1' })],
    ['id numérique', json(200, { id: 42 })],
    ['corps null', json(200, null)],
  ])(
    'lève une exception pour une réponse 200 inattendue (%s) : panne, pas jeton invalide',
    async (_label, reply) => {
      replies.auth = reply;

      await expect(dependencies.verifyAccessToken(ACCESS_TOKEN)).rejects.toThrow();
    },
  );

  it.each([
    ['session_id absent', fakeJwt(JSON.stringify({ ...CONTEXT, sub: USER_ID }))],
    [
      'session_id non UUID',
      fakeJwt(JSON.stringify({ ...CONTEXT, sub: USER_ID, session_id: 'session-1' })),
    ],
    ['session_id numérique', fakeJwt(JSON.stringify({ ...CONTEXT, sub: USER_ID, session_id: 12 }))],
    ['charge utile non JSON', fakeJwt('pas du json')],
    ['charge utile non base64', 'eyJhbGciOiJIUzI1NiJ9.!!!!.c2ln'],
    ['jeton sans point', 'eyJhbGciOiJIUzI1NiJ9eyJzdWIiOiJ4In0'],
  ])('rend null si le jeton vérifié a une session illisible (%s)', async (_label, token) => {
    await expect(dependencies.verifyAccessToken(token)).resolves.toBeNull();
  });

  it.each([
    ['autre projet', { iss: 'https://autre.example/auth/v1' }],
    ['émetteur absent', { iss: undefined }],
    ['autre audience', { aud: 'autre' }],
    ['audience absente', { aud: undefined }],
    ['rôle service_role', { role: 'service_role' }],
    ['rôle absent', { role: undefined }],
  ])('rend null pour un jeton vérifié d’un autre contexte (%s)', async (_label, difference) => {
    // Arrange : projet hébergé, où l'émetteur est comparé.
    const url = 'https://projet.example';
    const hosted = createRevealDependencies({
      supabaseUrl: url,
      anonKey: ANON_KEY,
      serviceRoleKey: SERVICE_ROLE_KEY,
      callerSecret: CALLER_SECRET,
      fetch: () => Promise.resolve(Response.json({ id: USER_ID })),
    });
    const expected = { ...CONTEXT, iss: `${url}/auth/v1`, session_id: SESSION_ID };
    const token = fakeJwt(JSON.stringify({ ...expected, ...difference }));

    // Act + Assert : le même jeton sans la différence est accepté.
    await expect(
      hosted.verifyAccessToken(fakeJwt(JSON.stringify(expected))),
    ).resolves.not.toBeNull();
    await expect(hosted.verifyAccessToken(token)).resolves.toBeNull();
  });

  it('pile locale : l’émetteur n’est pas comparé, l’audience et le rôle le restent', async () => {
    const local = createRevealDependencies({
      supabaseUrl: 'http://kong:8000',
      anonKey: ANON_KEY,
      serviceRoleKey: SERVICE_ROLE_KEY,
      callerSecret: CALLER_SECRET,
      fetch: () => Promise.resolve(Response.json({ id: USER_ID })),
    });
    const claims = { ...CONTEXT, iss: 'http://127.0.0.1:54321/auth/v1', session_id: SESSION_ID };

    await expect(local.verifyAccessToken(fakeJwt(JSON.stringify(claims)))).resolves.toEqual({
      userId: USER_ID,
      sessionId: SESSION_ID,
    });
    await expect(
      local.verifyAccessToken(fakeJwt(JSON.stringify({ ...claims, role: 'anon' }))),
    ).resolves.toBeNull();
  });

  it('laisse remonter une panne réseau', async () => {
    replies.auth = networkFailure;

    await expect(dependencies.verifyAccessToken(ACCESS_TOKEN)).rejects.toThrow();
  });
});

describe('authorizeDelivery (POST /rest/v1/rpc/authorize_item_delivery)', () => {
  it('appelle la base avec la clé service_role et exactement l’identité vérifiée', async () => {
    const decision = await dependencies.authorizeDelivery(
      { userId: USER_ID, sessionId: SESSION_ID },
      { itemId: ITEM_ID, part: 'thumbnail' },
    );

    expect(decision).toEqual({ outcome: 'granted', objectName: OBJECT_NAME });
    const call = onlyCall();
    expect(call.url).toBe(`${BASE}/rest/v1/rpc/authorize_item_delivery`);
    expect(call.init.method).toBe('POST');
    expect(JSON.parse(bodyText(call))).toEqual({
      p_user_id: USER_ID,
      p_session_id: SESSION_ID,
      p_item_id: ITEM_ID,
      p_part: 'thumbnail',
    });
    expectServiceCall(call);
    expectGuardedCall(call);
  });

  it.each([
    ['null (tout refus d’accès)', json(200, null), { outcome: 'not_found' }],
    ['chemin vide', json(200, ''), { outcome: 'failed' }],
    ['nombre', json(200, 42), { outcome: 'failed' }],
    ['objet', json(200, { path: OBJECT_NAME }), { outcome: 'failed' }],
    ['tableau', json(200, [OBJECT_NAME]), { outcome: 'failed' }],
    ['corps illisible', raw(200, 'pas du json'), { outcome: 'failed' }],
    ['corps vide', raw(200, ''), { outcome: 'failed' }],
  ])('traduit une réponse 200 %s', async (_label, reply, expected) => {
    replies.rpc = reply;

    const decision = await dependencies.authorizeDelivery(
      { userId: USER_ID, sessionId: SESSION_ID },
      { itemId: ITEM_ID, part: 'photo' },
    );

    expect(decision).toEqual(expected);
  });

  it.each([
    ['42501', 403, 'forbidden'],
    ['23514', 400, 'throttled'],
    ['22023', 400, 'invalid'],
    ['P0002', 400, 'failed'],
    ['PGRST202', 404, 'failed'],
    ['XX000', 500, 'failed'],
  ])('traduit le code %s (statut %i) en %s', async (code, status, outcome) => {
    replies.rpc = json(status, { code, message: 'détail interne', details: null, hint: null });

    const decision = await dependencies.authorizeDelivery(
      { userId: USER_ID, sessionId: SESSION_ID },
      { itemId: ITEM_ID, part: 'photo' },
    );

    expect(decision).toEqual({ outcome });
  });

  it.each([
    ['corps illisible', raw(500, '<html>panne</html>')],
    ['code absent', json(400, { message: 'x' })],
    ['code numérique', json(400, { code: 42501 })],
    // Un code connu sur une réponse 200 n'est pas une erreur : chaîne attendue.
    ['code connu sur 200', json(200, { code: '42501' })],
  ])('rend failed pour une erreur inattendue (%s)', async (_label, reply) => {
    replies.rpc = reply;

    const decision = await dependencies.authorizeDelivery(
      { userId: USER_ID, sessionId: SESSION_ID },
      { itemId: ITEM_ID, part: 'photo' },
    );

    expect(decision).toEqual({ outcome: 'failed' });
  });

  it('laisse remonter une panne réseau', async () => {
    replies.rpc = networkFailure;

    await expect(
      dependencies.authorizeDelivery(
        { userId: USER_ID, sessionId: SESSION_ID },
        { itemId: ITEM_ID, part: 'photo' },
      ),
    ).rejects.toThrow();
  });
});

describe('createSignedUrl (POST /storage/v1/object/sign/item-media/…)', () => {
  it('signe avec la clé service_role et rend l’URL préfixée par /storage/v1', async () => {
    const signedUrl = await dependencies.createSignedUrl(OBJECT_NAME, 60);

    expect(signedUrl).toBe(`${BASE}/storage/v1${SIGNED_URL_PATH}`);
    const call = onlyCall();
    expect(call.url).toBe(`${BASE}/storage/v1/object/sign/item-media/${OBJECT_NAME}`);
    expect(call.init.method).toBe('POST');
    expect(JSON.parse(bodyText(call))).toEqual({ expiresIn: 60 });
    expectServiceCall(call);
    expectGuardedCall(call);
  });

  it('accepte la miniature et une révision à dix chiffres', async () => {
    const name = OBJECT_NAME.replace('/1/photo', '/1234567890/thumbnail');

    await dependencies.createSignedUrl(name, 60);

    expect(onlyCall().url).toBe(`${BASE}/storage/v1/object/sign/item-media/${name}`);
  });

  it.each([
    ['remontée de dossier', OBJECT_NAME.replace(`${ITEM_ID}/`, `${ITEM_ID}/../`)],
    ['remontée vers un autre point de l’API', `../../public/item-media/${OBJECT_NAME}`],
    ['segment point', OBJECT_NAME.replace('/1/', '/./')],
    ['segment vide', OBJECT_NAME.replace('/1/', '//')],
    ['majuscules', OBJECT_NAME.toUpperCase().replace('/PHOTO', '/photo')],
    ['révision 0', OBJECT_NAME.replace('/1/', '/0/')],
    ['révision à onze chiffres', OBJECT_NAME.replace('/1/', '/12345678901/')],
    ['autre rôle', OBJECT_NAME.replace('/photo', '/original')],
    ['barre finale', `${OBJECT_NAME}/`],
    ['barre initiale', `/${OBJECT_NAME}`],
    ['chemin vers object/public', `object/public/item-media/${OBJECT_NAME}`],
    ['requête glissée', `${OBJECT_NAME}?download=1`],
    ['segment encodé', OBJECT_NAME.replace('/1/', '/%2e%2e/')],
    [
      'saut de ligne final',
      `${OBJECT_NAME}
`,
    ],
    ['vide', ''],
  ])('refuse sans aucun appel un objectName non conforme (%s)', async (_label, name) => {
    await expect(dependencies.createSignedUrl(name, 60)).resolves.toBeNull();

    // Aucune requête portant la clé service_role n'est partie.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [
      'statut 400',
      json(400, { statusCode: '404', error: 'not_found', message: 'Object not found' }),
    ],
    ['statut 500', raw(500, 'panne')],
    ['corps illisible', raw(200, 'pas du json')],
    ['signedURL absent', json(200, { url: SIGNED_URL_PATH })],
    ['signedURL non textuel', json(200, { signedURL: 42 })],
    ['corps null', json(200, null)],
  ])('rend null pour une réponse inattendue (%s)', async (_label, reply) => {
    replies.sign = reply;

    await expect(dependencies.createSignedUrl(OBJECT_NAME, 60)).resolves.toBeNull();
  });

  it('laisse remonter une panne réseau', async () => {
    replies.sign = networkFailure;

    await expect(dependencies.createSignedUrl(OBJECT_NAME, 60)).rejects.toThrow();
  });
});

describe('reportFailure', () => {
  it('écrit seulement « reveal-item: <code> »', () => {
    dependencies.reportFailure('signing_failed');

    expect(consoleError).toHaveBeenCalledExactlyOnceWith('reveal-item: signing_failed');
  });
});

describe('handleRevealRequest branché sur les vraies dépendances', () => {
  it('accorde 200 : trois appels dans l’ordre, chaque secret vers le bon service', async () => {
    const response = await handleRevealRequest(revealRequest(), dependencies);

    // Assert : réponse relative, sans l'hôte interne.
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      path: `/storage/v1${SIGNED_URL_PATH}`,
      expiresIn: 60,
    });
    // Assert : Auth avec le jeton, puis base et stockage avec service_role.
    const calls = recordedCalls();
    expect(calls.map((call) => call.url)).toEqual([
      `${BASE}/auth/v1/user`,
      `${BASE}/rest/v1/rpc/authorize_item_delivery`,
      `${BASE}/storage/v1/object/sign/item-media/${OBJECT_NAME}`,
    ]);
    const [authCall, rpcCall, signCall] = calls;
    expect(authCall?.headers.get('authorization')).toBe(`Bearer ${ACCESS_TOKEN}`);
    expect(JSON.stringify([...(authCall?.headers ?? [])])).not.toContain(SERVICE_ROLE_KEY);
    for (const call of [rpcCall, signCall]) {
      if (call === undefined) {
        throw new Error('appel manquant');
      }
      expectServiceCall(call);
    }
    for (const call of calls) {
      expectGuardedCall(call);
    }
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('répond 404 quand la base renvoie null, sans signer', async () => {
    replies.rpc = json(200, null);

    const response = await handleRevealRequest(revealRequest(), dependencies);

    expect(response.status).toBe(404);
    expect(await response.text()).toBe('');
    expect(recordedCalls()).toHaveLength(2);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it.each([
    ['42501', 403, 403],
    ['23514', 400, 429],
    ['22023', 400, 400],
    ['XX000', 500, 503],
  ])(
    'répond pour le code %s (statut %i) le statut %i, sans détail',
    async (code, status, expected) => {
      replies.rpc = json(status, { code, message: 'détail interne de la base' });

      const response = await handleRevealRequest(revealRequest(), dependencies);

      expect(response.status).toBe(expected);
      expect(await response.text()).toBe('');
    },
  );

  it('répond 401 pour un jeton refusé par Auth, sans appeler la base', async () => {
    replies.auth = json(401, { code: 401, msg: 'invalid JWT' });

    const response = await handleRevealRequest(revealRequest(), dependencies);

    expect(response.status).toBe(401);
    expect(recordedCalls()).toHaveLength(1);
  });

  it('répond 401 pour un jeton vérifié dont la session est illisible, sans appeler la base', async () => {
    const token = fakeJwt(JSON.stringify({ ...CONTEXT, sub: USER_ID, session_id: 'pas-un-uuid' }));

    const response = await handleRevealRequest(revealRequest(token), dependencies);

    expect(response.status).toBe(401);
    expect(recordedCalls()).toHaveLength(1);
  });

  it.each([
    ['Auth en 5xx', () => (replies.auth = raw(503, 'panne')), 'auth_unavailable', 1],
    ['Auth limitée (429)', () => (replies.auth = raw(429, 'trop')), 'auth_unavailable', 1],
    [
      'Auth en 200 sans id',
      () => (replies.auth = json(200, { aud: 'authenticated' })),
      'auth_unavailable',
      1,
    ],
    ['Auth injoignable', () => (replies.auth = networkFailure), 'auth_unavailable', 1],
    ['base injoignable', () => (replies.rpc = networkFailure), 'delivery_failed', 2],
    ['base en 5xx', () => (replies.rpc = raw(502, 'panne')), 'delivery_failed', 2],
    [
      'chemin de la base non conforme',
      () => (replies.rpc = json(200, `../../public/item-media/${OBJECT_NAME}`)),
      'signing_failed',
      2,
    ],
    ['stockage injoignable', () => (replies.sign = networkFailure), 'signing_failed', 3],
    ['stockage en erreur', () => (replies.sign = raw(500, 'panne')), 'signing_failed', 3],
    [
      'signature hors bucket',
      () =>
        (replies.sign = json(200, { signedURL: `/object/sign/avatars/x?token=${SIGNED_TOKEN}` })),
      'signing_failed',
      3,
    ],
  ])(
    'répond 503 (%s), signalé par un code fixe, sans secret au journal',
    async (_label, arrange, code, callCount) => {
      arrange();

      const response = await handleRevealRequest(revealRequest(), dependencies);

      expect(response.status).toBe(503);
      expect(await response.text()).toBe('');
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(recordedCalls()).toHaveLength(callCount);
      expect(consoleError).toHaveBeenCalledExactlyOnceWith(`reveal-item: ${code}`);
      expectNoSecretLogged();
    },
  );
});

describe('readRevealConfiguration (ADR 0052)', () => {
  /** Variables complètes et valides. */
  const VALID: Readonly<Record<string, string>> = {
    SUPABASE_URL,
    SUPABASE_ANON_KEY: ANON_KEY,
    SUPABASE_SERVICE_ROLE_KEY: SERVICE_ROLE_KEY,
    LUEUR_REVEAL_CALLER_SECRET: CALLER_SECRET,
  };

  /**
   * Lecteur d'environnement factice.
   *
   * @param overrides - Variables à remplacer (`undefined` : absente).
   * @returns La fonction de lecture.
   */
  function reader(
    overrides: Record<string, string | undefined> = {},
  ): (name: string) => string | undefined {
    const values: Record<string, string | undefined> = { ...VALID, ...overrides };
    return (name) => values[name];
  }

  it('lit les quatre variables', () => {
    expect(readRevealConfiguration(reader())).toEqual({
      supabaseUrl: SUPABASE_URL,
      anonKey: ANON_KEY,
      serviceRoleKey: SERVICE_ROLE_KEY,
      callerSecret: CALLER_SECRET,
    });
  });

  /** Valeur de développement réelle de supabase/config.jsonc (publique). */
  const DEVELOPMENT_SECRET = /"LUEUR_REVEAL_CALLER_SECRET":\s*"([^"]+)"/.exec(localConfig)?.[1];

  it.each(['http://kong:8000', 'http://127.0.0.1:54321', 'http://localhost:54321'])(
    'accepte la valeur de développement avec la pile locale (%s)',
    (url) => {
      expect(DEVELOPMENT_SECRET).toBeDefined();
      expect(
        readRevealConfiguration(
          reader({ SUPABASE_URL: url, LUEUR_REVEAL_CALLER_SECRET: DEVELOPMENT_SECRET }),
        ).callerSecret,
      ).toBe(DEVELOPMENT_SECRET);
    },
  );

  it.each([
    'https://projet-factice.supabase.co',
    'https://kong.attaquant.example',
    'https://localhost.attaquant.example',
    'pas une adresse',
  ])('refuse la valeur de développement hors de la pile locale (%s)', (url) => {
    expect(() =>
      readRevealConfiguration(
        reader({ SUPABASE_URL: url, LUEUR_REVEAL_CALLER_SECRET: DEVELOPMENT_SECRET }),
      ),
    ).toThrow(/^Configuration de la fonction incomplète\.$/);
  });

  it('exige au moins 32 caractères pour le secret de l’appelant', () => {
    expect(MIN_CALLER_SECRET_LENGTH).toBe(32);
    const minimal = CALLER_SECRET.slice(0, MIN_CALLER_SECRET_LENGTH);
    expect(
      readRevealConfiguration(reader({ LUEUR_REVEAL_CALLER_SECRET: minimal })).callerSecret,
    ).toBe(minimal);
  });

  it.each([
    ['absent', undefined],
    ['vide', ''],
    ['trop court (31 caractères)', CALLER_SECRET.slice(0, MIN_CALLER_SECRET_LENGTH - 1)],
  ])(
    'refuse de démarrer si le secret est %s, sans nom ni valeur dans l’erreur',
    (_label, value) => {
      let caught: unknown;
      try {
        readRevealConfiguration(reader({ LUEUR_REVEAL_CALLER_SECRET: value }));
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      const message = (caught as Error).message;
      expect(message).toBe('Configuration de la fonction incomplète.');
      expect(message).not.toContain('LUEUR_REVEAL_CALLER_SECRET');
      if (value !== undefined && value !== '') {
        expect(message).not.toContain(value);
      }
    },
  );

  it.each(['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY'])(
    'refuse de démarrer sans %s',
    (name) => {
      expect(() => readRevealConfiguration(reader({ [name]: undefined }))).toThrow(
        'Configuration de la fonction incomplète.',
      );
    },
  );
});

describe('isTrustedCaller branché sur @lueur/crypto/shared-secret (ADR 0052)', () => {
  it('accepte le secret exact et refuse tout autre valeur', async () => {
    expect(await dependencies.isTrustedCaller(CALLER_SECRET)).toBe(true);
    expect(await dependencies.isTrustedCaller(null)).toBe(false);
    expect(await dependencies.isTrustedCaller('')).toBe(false);
    expect(await dependencies.isTrustedCaller(`${CALLER_SECRET.slice(0, -1)}x`)).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuse tout si le secret configuré est trop court (défense en profondeur)', async () => {
    const short = CALLER_SECRET.slice(0, MIN_CALLER_SECRET_LENGTH - 1);
    const weak = createRevealDependencies({
      supabaseUrl: SUPABASE_URL,
      anonKey: ANON_KEY,
      serviceRoleKey: SERVICE_ROLE_KEY,
      callerSecret: short,
      fetch: fetchMock,
    });

    expect(await weak.isTrustedCaller(short)).toBe(false);
    const response = await handleRevealRequest(revealRequest(ACCESS_TOKEN, short), weak);
    expect(response.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('handleRevealRequest branché : secret de l’appelant (ADR 0052)', () => {
  it('répond 403 sans en-tête, sans AUCUN appel fetch (ni Auth, ni base, ni stockage)', async () => {
    const response = await handleRevealRequest(revealRequest(ACCESS_TOKEN, null), dependencies);

    expect(response.status).toBe(403);
    expect(await response.text()).toBe('');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('répond 403 pour un mauvais secret, sans AUCUN appel fetch', async () => {
    const response = await handleRevealRequest(
      revealRequest(ACCESS_TOKEN, `${CALLER_SECRET}-faux`),
      dependencies,
    );

    expect(response.status).toBe(403);
    expect(await response.text()).toBe('');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('livre avec le bon secret, qui ne part vers aucun service', async () => {
    const response = await handleRevealRequest(revealRequest(), dependencies);

    expect(response.status).toBe(200);
    const calls = recordedCalls();
    expect(calls).toHaveLength(3);
    for (const call of calls) {
      const everything = `${call.url}\n${JSON.stringify([...call.headers])}\n${bodyText(call)}`;
      expect(everything).not.toContain(CALLER_SECRET);
    }
    expectNoSecretLogged();
  });
});
