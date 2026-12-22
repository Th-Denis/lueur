/**
 * Tests de l'adaptateur de l'Edge Function de révélation (étape 6, ADR 0018,
 * D4), avec un faux `fetch` et un faux client utilisateur : aucun réseau.
 *
 * Règles protégées :
 * - chemin signé (pas de SSRF, règle 11) : seul un chemin RELATIF du bucket
 *   `item-media`, à segments sûrs, rôle connu et jeton présent est suivi ;
 *   autre bucket, `..` (même encodé), hôte absolu ou protocole relatif, jeton
 *   absent ou vide, paramètre en trop, fragment, caractère de contrôle ou
 *   invisible → refusé ;
 * - appel de l'Edge Function : jeton de la SESSION (jamais remis au
 *   navigateur), clé publique, corps `{ itemId, part }`, `redirect: 'error'`,
 *   `cache: 'no-store'`, délai borné ; sans session → `unauthorized` sans
 *   appel ; statuts traduits en refus fermés (400, 401, 403, 404, 429), tout
 *   autre statut, panne réseau, corps illisible ou chemin non sûr → `failed`
 *   avec un code technique anonyme ;
 * - téléchargement : URL appelée TOUJOURS `adresse de configuration + chemin`
 *   (jamais un hôte reçu), `redirect: 'error'` ; refus si statut autre que
 *   200, `content-length` absent, nul, non entier ou au-delà du plafond, avec
 *   corps abandonné ; flux coupé s'il dépasse la taille annoncée ;
 * - aucun événement technique ne contient l'URL signée, son jeton ni le jeton
 *   de session (règles 5 et 11) ;
 * - secret de l'appelant (ADR 0052) : envoyé dans `X-Lueur-Reveal-Secret` à
 *   l'Edge Function SEULEMENT (jamais au stockage), jamais journalisé ni
 *   renvoyé ; non configuré → `failed` signalé `reveal_caller_secret_missing`,
 *   sans aucun appel.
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

import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import { createEdgeRevealer, isSafeSignedPath } from './edge-revealer';

/** Identifiants de test (UUID v7). */
const CALENDAR_ID = '0190f0f0-0000-7000-8000-0000000000d1';
const ITEM_ID = '0190f0f0-0000-7000-8000-0000000000e1';
/** Jeton de l'URL signée. */
const SIGNED_TOKEN =
  // Valeur factice, assemblée pour ne pas ressembler à un secret (gitleaks).
  ['eyJhbGciOiJIUzI1NiJ9', 'eyJ1cmwiOiJ4In0', 'c2lnbmF0dXJl'].join('.');
/** Chemin signé valide. */
const SIGNED_PATH = `/storage/v1/object/sign/item-media/${CALENDAR_ID}/${ITEM_ID}/1/photo?token=${SIGNED_TOKEN}`;
/** Jeton de session de l'utilisateur. */
const ACCESS_TOKEN =
  // Valeur factice, assemblée pour ne pas ressembler à un secret (gitleaks).
  ['eyJhbGciOiJIUzI1NiJ9', 'eyJzZXNzaW9uIjoieCJ9', 'c2Vzc2lvbi1zaWduYXR1cmU'].join('.');
/** Adresse de Supabase de la configuration (barre finale volontaire). */
const SUPABASE_URL = 'http://supabase.internal:8000/';
/** Clé publique. */
const ANON_KEY = 'cle-publique-anon';
/** Secret de l'appelant (factice, assemblé pour ne pas ressembler à un secret). */
const CALLER_SECRET = ['secret-appelant-', 'site-factice-0123456789'].join('');
/** Plafond de test. */
const MAX_BYTES = 1_000;

let fetchMock: Mock<typeof fetch>;
let getSession: Mock<() => Promise<{ data: { session: { access_token: string } | null } }>>;
let technicalOutput: MockInstance<typeof console.error>[];

beforeEach(() => {
  fetchMock = vi.fn<typeof fetch>();
  getSession = vi.fn(() => Promise.resolve({ data: { session: { access_token: ACCESS_TOKEN } } }));
  technicalOutput = [
    vi.spyOn(console, 'warn').mockImplementation(() => undefined),
    vi.spyOn(console, 'error').mockImplementation(() => undefined),
  ];
});

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * Adaptateur sous test.
 *
 * @param options - `withoutCallerSecret` : secret de l'appelant non configuré.
 * @returns Le port.
 */
function revealer({ withoutCallerSecret = false } = {}) {
  return createEdgeRevealer({
    supabaseUrl: SUPABASE_URL,
    anonKey: ANON_KEY,
    callerSecret: withoutCallerSecret ? undefined : CALLER_SECRET,
    userClient: { auth: { getSession } } as unknown as LueurSupabaseClient,
    fetch: fetchMock,
  });
}

/**
 * Codes techniques écrits pendant le test.
 *
 * @returns Les événements, dans l'ordre.
 */
function technicalEvents(): string[] {
  return technicalOutput.flatMap((spy) =>
    spy.mock.calls.map((call) => (JSON.parse(String(call[0])) as { event: string }).event),
  );
}

/**
 * Tout ce qui a été écrit dans les journaux pendant le test.
 *
 * @returns Le texte brut.
 */
function technicalText(): string {
  return JSON.stringify(technicalOutput.map((spy) => spy.mock.calls));
}

/**
 * Vérifie que les journaux ne contiennent aucun secret.
 */
function expectNoSecretLogged(): void {
  const text = technicalText();
  for (const secret of [
    SIGNED_TOKEN,
    ACCESS_TOKEN,
    CALLER_SECRET,
    'token=',
    '/object/sign/',
    ITEM_ID,
  ]) {
    expect(text).not.toContain(secret);
  }
}

/**
 * Flux d'octets donnés, morceau par morceau, avec abandon espionné.
 *
 * @param chunks - Morceaux.
 * @returns Le flux et l'espion de `cancel`.
 */
function byteStream(chunks: readonly Uint8Array[]) {
  const cancel = vi.fn();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
    cancel,
  });
  return { stream, cancel };
}

/**
 * Lit tout un flux.
 *
 * @param stream - Flux.
 * @returns Les octets concaténés.
 */
async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

describe('isSafeSignedPath', () => {
  it.each([
    ['photo', SIGNED_PATH],
    ['miniature', SIGNED_PATH.replace('/photo?', '/thumbnail?')],
    ['révision à plusieurs chiffres', SIGNED_PATH.replace('/1/photo', '/12/photo')],
  ])('accepte un chemin bien formé (%s)', (_label, path) => {
    expect(isSafeSignedPath(path)).toBe(true);
  });

  it.each([
    ['non textuel', 42],
    ['null', null],
    ['autre bucket', SIGNED_PATH.replace('/item-media/', '/avatars/')],
    ['bucket au préfixe proche', SIGNED_PATH.replace('/item-media/', '/item-media-old/')],
    ['objet public', SIGNED_PATH.replace('/object/sign/', '/object/public/')],
    [
      'remontée de dossier',
      `/storage/v1/object/sign/item-media/../avatars/${ITEM_ID}/1/photo?token=a`,
    ],
    ['remontée encodée', `/storage/v1/object/sign/item-media/%2e%2e/${ITEM_ID}/1/photo?token=a`],
    ['barre oblique encodée', SIGNED_PATH.replace(`${CALENDAR_ID}/`, `${CALENDAR_ID}%2F`)],
    ['hôte absolu', `http://attaquant.example${SIGNED_PATH}`],
    ['protocole relatif', `//attaquant.example${SIGNED_PATH}`],
    ['jeton absent', SIGNED_PATH.slice(0, SIGNED_PATH.indexOf('?'))],
    ['jeton vide', SIGNED_PATH.replace(`token=${SIGNED_TOKEN}`, 'token=')],
    ['paramètre en trop', `${SIGNED_PATH}&download=x`],
    ['paramètre avant le jeton', SIGNED_PATH.replace('?token=', '?x=1&token=')],
    ['fragment', `${SIGNED_PATH}#x`],
    ['jeton encodé', SIGNED_PATH.replace(SIGNED_TOKEN, 'a%20b')],
    ['rôle inconnu', SIGNED_PATH.replace('/photo?', '/original?')],
    ['révision nulle', SIGNED_PATH.replace('/1/photo', '/0/photo')],
    ['identifiant en majuscules', SIGNED_PATH.replace(ITEM_ID, ITEM_ID.toUpperCase())],
    ['saut de ligne', `${SIGNED_PATH}\nHost: attaquant.example`],
    ['caractère bidi', SIGNED_PATH.replace('token=', '\u{202E}token=')],
    ['espace insécable', SIGNED_PATH.replace('/photo', '/photo\u{00A0}')],
    ['barre oblique inverse', SIGNED_PATH.replace(`/${ITEM_ID}`, `\\${ITEM_ID}`)],
  ])('refuse un chemin %s', (_label, path) => {
    expect(isSafeSignedPath(path)).toBe(false);
  });
});

describe('requestSignedPath', () => {
  it('appelle l’Edge Function avec le jeton de session, sans suivre de redirection', async () => {
    fetchMock.mockResolvedValue(Response.json({ path: SIGNED_PATH, expiresIn: 60 }));

    const grant = await revealer().requestSignedPath(ITEM_ID, 'thumbnail');

    expect(grant).toEqual({ outcome: 'granted', signedPath: SIGNED_PATH });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    // Barre finale de la configuration retirée : aucune double barre.
    expect(url).toBe('http://supabase.internal:8000/functions/v1/reveal-item');
    expect(init).toMatchObject({
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ACCESS_TOKEN}`,
        apikey: ANON_KEY,
        'Content-Type': 'application/json',
        'X-Lueur-Reveal-Secret': CALLER_SECRET,
      },
      redirect: 'error',
      cache: 'no-store',
    });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(init?.body as string)).toEqual({ itemId: ITEM_ID, part: 'thumbnail' });
  });

  it('n’envoie le secret que dans l’en-tête : ni dans l’URL, ni dans le corps', async () => {
    fetchMock.mockResolvedValue(Response.json({ path: SIGNED_PATH, expiresIn: 60 }));

    await revealer().requestSignedPath(ITEM_ID, 'photo');

    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('http://supabase.internal:8000/functions/v1/reveal-item');
    expect(init?.body).toBe(JSON.stringify({ itemId: ITEM_ID, part: 'photo' }));
    expectNoSecretLogged();
  });

  it('rend failed signalé, sans appel, si le secret de l’appelant n’est pas configuré', async () => {
    const grant = await revealer({ withoutCallerSecret: true }).requestSignedPath(ITEM_ID, 'photo');

    expect(grant).toEqual({ outcome: 'failed' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getSession).not.toHaveBeenCalled();
    expect(technicalEvents()).toEqual(['reveal_caller_secret_missing']);
  });

  it('signale un secret refusé par la fonction, distinct d’un refus d’accès', async () => {
    fetchMock.mockResolvedValue(
      new Response(null, { status: 403, headers: { 'X-Lueur-Caller-Rejected': '1' } }),
    );

    const grant = await revealer().requestSignedPath(ITEM_ID, 'photo');

    expect(grant).toEqual({ outcome: 'failed' });
    expect(technicalEvents()).toEqual(['reveal_caller_rejected']);
    expectNoSecretLogged();
  });

  it('ne journalise jamais le secret, même quand l’Edge Function est en panne', async () => {
    fetchMock.mockRejectedValue(new TypeError(`fetch failed ${CALLER_SECRET}`));

    await revealer().requestSignedPath(ITEM_ID, 'photo');

    expect(technicalEvents()).toEqual(['reveal_function_unavailable']);
    expectNoSecretLogged();
  });

  it('rend unauthorized sans appeler l’Edge Function si la session n’a pas de jeton', async () => {
    getSession.mockResolvedValue({ data: { session: null } });

    const grant = await revealer().requestSignedPath(ITEM_ID, 'photo');

    expect(grant).toEqual({ outcome: 'unauthorized' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [400, 'rejected'],
    [401, 'unauthorized'],
    [403, 'forbidden'],
    [404, 'not_found'],
    [429, 'throttled'],
  ])('traduit le statut %i en %s, sans code technique', async (status, outcome) => {
    fetchMock.mockResolvedValue(new Response(null, { status }));

    const grant = await revealer().requestSignedPath(ITEM_ID, 'photo');

    expect(grant).toEqual({ outcome });
    expect(technicalEvents()).toEqual([]);
  });

  it.each([201, 204, 302, 405, 415, 500, 502, 503])(
    'traduit le statut inattendu %i en failed, signalé',
    async (status) => {
      fetchMock.mockResolvedValue(
        new Response(status === 204 ? null : JSON.stringify({ path: SIGNED_PATH }), { status }),
      );

      const grant = await revealer().requestSignedPath(ITEM_ID, 'photo');

      expect(grant).toEqual({ outcome: 'failed' });
      expect(technicalEvents()).toEqual(['reveal_function_unavailable']);
      expectNoSecretLogged();
    },
  );

  it('rend failed si l’appel échoue (réseau, délai, redirection refusée)', async () => {
    fetchMock.mockRejectedValue(new TypeError(`fetch failed ${ACCESS_TOKEN}`));

    const grant = await revealer().requestSignedPath(ITEM_ID, 'photo');

    expect(grant).toEqual({ outcome: 'failed' });
    expect(technicalEvents()).toEqual(['reveal_function_unavailable']);
    expectNoSecretLogged();
  });

  it.each([
    ['corps illisible', () => new Response('pas du json', { status: 200 })],
    ['corps vide', () => new Response(null, { status: 200 })],
    ['path absent', () => Response.json({ expiresIn: 60 })],
    ['path non textuel', () => Response.json({ path: 42 })],
    ['hôte absolu', () => Response.json({ path: `http://attaquant.example${SIGNED_PATH}` })],
    ['autre bucket', () => Response.json({ path: SIGNED_PATH.replace('item-media', 'avatars') })],
  ])(
    'rend failed pour une réponse 200 inattendue (%s), sans l’URL au journal',
    async (_label, make) => {
      fetchMock.mockResolvedValue(make());

      const grant = await revealer().requestSignedPath(ITEM_ID, 'photo');

      expect(grant).toEqual({ outcome: 'failed' });
      expect(technicalEvents()).toEqual(['reveal_function_unavailable']);
      expectNoSecretLogged();
    },
  );
});

describe('download', () => {
  it('télécharge par adresse de configuration + chemin, sans redirection, et livre tel quel', async () => {
    const bytes = new Uint8Array([9, 8, 7, 6, 5]);
    fetchMock.mockResolvedValue(
      new Response(byteStream([bytes]).stream, { status: 200, headers: { 'content-length': '5' } }),
    );

    const envelope = await revealer().download(SIGNED_PATH, MAX_BYTES);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(`http://supabase.internal:8000${SIGNED_PATH}`);
    expect(new URL(url as string).host).toBe('supabase.internal:8000');
    expect(init).toMatchObject({ method: 'GET', redirect: 'error', cache: 'no-store' });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    // Le secret de l'appelant ne part jamais vers le stockage (ADR 0052).
    expect(JSON.stringify(init?.headers ?? {})).not.toContain(CALLER_SECRET);
    expect(envelope?.size).toBe(5);
    expect(await readAll(envelope?.body ?? new ReadableStream())).toEqual(bytes);
    expect(technicalEvents()).toEqual([]);
  });

  it.each([
    ['hôte absolu', `http://attaquant.example${SIGNED_PATH}`],
    ['protocole relatif', `//attaquant.example${SIGNED_PATH}`],
    ['autre bucket', SIGNED_PATH.replace('item-media', 'avatars')],
    ['jeton absent', SIGNED_PATH.slice(0, SIGNED_PATH.indexOf('?'))],
  ])('refuse un chemin non sûr (%s) sans aucun appel', async (_label, path) => {
    const envelope = await revealer().download(path, MAX_BYTES);

    expect(envelope).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['content-length absent', 200, null],
    ['content-length nul', 200, '0'],
    ['content-length négatif', 200, '-1'],
    ['content-length non entier', 200, '1.5'],
    ['content-length non numérique', 200, 'abc'],
    ['content-length au-delà du plafond', 200, String(MAX_BYTES + 1)],
    ['statut 206', 206, '5'],
    ['statut 404', 404, '5'],
    ['statut 400 (URL expirée)', 400, '5'],
  ])(
    'refuse la réponse (%s), abandonne le corps et signale sans URL',
    async (_label, status, length) => {
      // Arrange : corps espionné pour vérifier qu'il est abandonné.
      const { stream, cancel } = byteStream([new Uint8Array(5)]);
      const headers = new Headers();
      // `new Response` ne calcule pas `content-length` pour un flux : la valeur
      // posée ici est la seule lue par l'adaptateur.
      if (length !== null) {
        headers.set('content-length', length);
      }
      fetchMock.mockResolvedValue(new Response(stream, { status, headers }));

      const envelope = await revealer().download(SIGNED_PATH, MAX_BYTES);

      expect(envelope).toBeNull();
      expect(cancel).toHaveBeenCalled();
      expect(technicalEvents()).toEqual(['media_download_failed']);
      expectNoSecretLogged();
    },
  );

  it('accepte exactement le plafond', async () => {
    fetchMock.mockResolvedValue(
      new Response(byteStream([new Uint8Array(MAX_BYTES)]).stream, {
        status: 200,
        headers: { 'content-length': String(MAX_BYTES) },
      }),
    );

    const envelope = await revealer().download(SIGNED_PATH, MAX_BYTES);

    expect(envelope?.size).toBe(MAX_BYTES);
  });

  it('coupe le flux s’il dépasse la taille annoncée', async () => {
    // Arrange : 5 octets annoncés, 3 + 3 envoyés.
    fetchMock.mockResolvedValue(
      new Response(byteStream([new Uint8Array(3), new Uint8Array(3)]).stream, {
        status: 200,
        headers: { 'content-length': '5' },
      }),
    );

    const envelope = await revealer().download(SIGNED_PATH, MAX_BYTES);

    expect(envelope?.size).toBe(5);
    await expect(readAll(envelope?.body ?? new ReadableStream())).rejects.toThrow();
  });

  it('rend null si l’appel échoue, signalé sans URL', async () => {
    fetchMock.mockRejectedValue(new TypeError(`redirect ${SIGNED_PATH}`));

    const envelope = await revealer().download(SIGNED_PATH, MAX_BYTES);

    expect(envelope).toBeNull();
    expect(technicalEvents()).toEqual(['media_download_failed']);
    expectNoSecretLogged();
  });
});
