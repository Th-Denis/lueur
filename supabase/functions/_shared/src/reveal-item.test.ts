/**
 * Tests du traitement d'une demande de révélation (Edge Function
 * `reveal-item`, étape 6, ADR 0018, D3), avec des dépendances factices :
 * aucun réseau, aucune base, aucun Deno.
 *
 * Règles protégées :
 * - secret de l'appelant (ADR 0052, D1) : en-tête `X-Lueur-Reveal-Secret`
 *   absent, faux, comparaison en panne → 403 sans corps, AVANT tout autre
 *   contrôle (méthode, jeton, corps) et sans aucun appel à Supabase Auth ni à
 *   la base ; jamais signalé ni journalisé ;
 * - méthode : tout autre verbe que `POST` → 405, sans aucun appel ;
 * - jeton : absent, d'un autre schéma que `Bearer`, ou mal formé → 401 AVANT
 *   toute lecture du corps ; jeton refusé par Supabase Auth → 401 ; Auth en
 *   panne → 503 signalé `auth_unavailable` ;
 * - entrée (règle 13) : `Content-Type` autre que JSON → 415 ; JSON
 *   illisible, champ en trop (identité glissée dans le corps), identifiant non
 *   UUID v7 ou en majuscules, rôle de fichier inconnu, corps trop long (annoncé
 *   ou réel) → 400, sans vérifier le jeton ni décider en base ;
 * - décision en base : chaque issue traduite en statut fermé (404, 403, 429,
 *   400, 503) ; seule la panne est signalée (`delivery_failed`) ; aucune URL
 *   signée demandée après un refus ; l'identité transmise est celle du jeton
 *   vérifié, jamais une donnée du corps ;
 * - URL signée (règle 3) : 60 s ; renvoyée en chemin RELATIF (l'hôte vu par la
 *   fonction n'est jamais transmis) ; préfixe autre que le bucket
 *   `item-media`, jeton absent, URL illisible ou panne → 503 signalé
 *   `signing_failed` ;
 * - réponses (règle 5) : `Cache-Control: no-store` et `nosniff` partout, aucun
 *   corps pour un refus ;
 * - règle 11 : `reportFailure` ne reçoit qu'un code fixe, jamais un jeton,
 *   une URL ni un identifiant.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CALLER_SECRET_HEADER,
  handleRevealRequest,
  MAX_BODY_BYTES,
  SIGNED_PATH_PREFIX,
  SIGNED_URL_TTL_SECONDS,
  toRelativeSignedPath,
  type DeliveryDecision,
  type RevealDependencies,
  type RevealRequest,
  type VerifiedIdentity,
} from './reveal-item.ts';

/** Jeton d'accès factice (forme JWT, alphabet base64url). */
const ACCESS_TOKEN =
  // Valeur factice, assemblée pour ne pas ressembler à un secret (gitleaks).
  ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJ0ZXN0In0', 'c2lnbmF0dXJlLWZhY3RpY2U'].join('.');
/** Item de test (UUID v7, minuscules). */
const ITEM_ID = '0190f0f0-0000-7000-8000-0000000000e1';
/** Identité tirée du jeton vérifié. */
const IDENTITY: VerifiedIdentity = {
  userId: '0190f0f0-0000-7000-8000-000000000001',
  sessionId: '0190f0f0-0000-7000-8000-0000000000aa',
};
/** Chemin de l'objet renvoyé par la base. */
const OBJECT_NAME = `0190f0f0-0000-7000-8000-0000000000d1/${ITEM_ID}/1/photo`;
/** Jeton de l'URL signée (distinct du jeton de l'utilisateur). */
const SIGNED_TOKEN =
  // Valeur factice, assemblée pour ne pas ressembler à un secret (gitleaks).
  ['signed-url', 'test', 'token'].join('.');
/** URL signée absolue, telle que vue depuis le réseau interne des conteneurs. */
const SIGNED_URL = `http://kong:8000${SIGNED_PATH_PREFIX}${OBJECT_NAME}?token=${SIGNED_TOKEN}`;
/**
 * Secret du serveur du site, factice ; répétitif pour ne pas ressembler à
 * un secret (gitleaks).
 */
const CALLER_SECRET = 'appelant-factice-de-test-'.repeat(2);
/** Codes que `reportFailure` a le droit de recevoir. */
const FAILURE_CODES = ['auth_unavailable', 'delivery_failed', 'signing_failed'];

/** Réglages des dépendances factices. */
interface FakeSettings {
  identity: VerifiedIdentity | null | 'throws';
  decision: DeliveryDecision;
  signedUrl: string | null;
  /** Comparaison du secret de l'appelant : `'throws'` simule une panne. */
  trustedCaller: 'compare' | 'throws';
}

let settings: FakeSettings;
let dependencies: RevealDependencies;
let isTrustedCaller: ReturnType<typeof vi.fn<RevealDependencies['isTrustedCaller']>>;
let verifyAccessToken: ReturnType<typeof vi.fn<RevealDependencies['verifyAccessToken']>>;
let authorizeDelivery: ReturnType<typeof vi.fn<RevealDependencies['authorizeDelivery']>>;
let createSignedUrl: ReturnType<typeof vi.fn<RevealDependencies['createSignedUrl']>>;
let reportFailure: ReturnType<typeof vi.fn<RevealDependencies['reportFailure']>>;

beforeEach(() => {
  // Cas nominal : jeton valide, livraison accordée, URL signée créée.
  settings = {
    identity: IDENTITY,
    decision: { outcome: 'granted', objectName: OBJECT_NAME },
    signedUrl: SIGNED_URL,
    trustedCaller: 'compare',
  };
  // Comparaison factice : égalité simple suffit ici, la comparaison en temps
  // constant est testée dans packages/crypto et branchée dans main.test.ts.
  isTrustedCaller = vi.fn((presented: string | null) =>
    settings.trustedCaller === 'throws'
      ? Promise.reject(new Error('Web Crypto indisponible'))
      : Promise.resolve(presented === CALLER_SECRET),
  );
  verifyAccessToken = vi.fn(() =>
    settings.identity === 'throws'
      ? Promise.reject(new Error(`panne avec ${ACCESS_TOKEN}`))
      : Promise.resolve(settings.identity),
  );
  authorizeDelivery = vi.fn(() => Promise.resolve(settings.decision));
  createSignedUrl = vi.fn(() => Promise.resolve(settings.signedUrl));
  reportFailure = vi.fn();
  dependencies = {
    isTrustedCaller,
    verifyAccessToken,
    authorizeDelivery,
    createSignedUrl,
    reportFailure,
  };
});

/**
 * Requête de révélation, valide par défaut.
 *
 * @param overrides - Méthode, secret de l'appelant, en-têtes ou corps à
 *   changer (`null` : retiré).
 * @returns La requête.
 */
function revealRequest(
  overrides: {
    method?: string;
    callerSecret?: string | null;
    authorization?: string | null;
    contentType?: string | null;
    body?: string | null;
    headers?: Record<string, string>;
  } = {},
): Request {
  const headers = new Headers(overrides.headers);
  const callerSecret =
    overrides.callerSecret === undefined ? CALLER_SECRET : overrides.callerSecret;
  if (callerSecret !== null) {
    headers.set('X-Lueur-Reveal-Secret', callerSecret);
  }
  const authorization =
    overrides.authorization === undefined ? `Bearer ${ACCESS_TOKEN}` : overrides.authorization;
  if (authorization !== null) {
    headers.set('Authorization', authorization);
  }
  const contentType =
    overrides.contentType === undefined ? 'application/json' : overrides.contentType;
  if (contentType !== null) {
    headers.set('Content-Type', contentType);
  }
  const method = overrides.method ?? 'POST';
  const body =
    overrides.body === undefined
      ? JSON.stringify({ itemId: ITEM_ID, part: 'photo' })
      : overrides.body;
  return new Request('http://functions.test/reveal-item', {
    method,
    headers,
    // GET et HEAD n'ont jamais de corps.
    ...(method === 'GET' || method === 'HEAD' || body === null ? {} : { body }),
  });
}

/**
 * Vérifie les en-têtes communs à toute réponse.
 *
 * @param response - Réponse.
 */
function expectSafeHeaders(response: Response): void {
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  // Aucun en-tête CORS : la fonction n'est jamais appelée depuis une page tierce.
  expect(response.headers.get('access-control-allow-origin')).toBeNull();
}

/**
 * Vérifie un refus : statut, en-têtes, corps vide.
 *
 * @param response - Réponse.
 * @param status - Statut attendu.
 */
async function expectRefusal(response: Response, status: number): Promise<void> {
  expect(response.status).toBe(status);
  expectSafeHeaders(response);
  expect(await response.text()).toBe('');
}

describe('handleRevealRequest : secret de l’appelant (ADR 0052, D1)', () => {
  it('marque le refus de l’appelant, et lui seul, par un en-tête', async () => {
    const rejected = await handleRevealRequest(
      new Request('http://functions.test/reveal-item', { method: 'POST' }),
      dependencies,
    );
    expect(rejected.status).toBe(403);
    expect(rejected.headers.get('x-lueur-caller-rejected')).toBe('1');

    // 403 ordinaire (appareil non vérifié, décidé en base) : pas d'en-tête.
    authorizeDelivery.mockResolvedValue({ outcome: 'forbidden' });
    const forbidden = await handleRevealRequest(revealRequest(), dependencies);
    expect(forbidden.status).toBe(403);
    expect(forbidden.headers.get('x-lueur-caller-rejected')).toBeNull();
  });

  /**
   * Vérifie qu'aucun traitement n'a suivi le refus : ni Supabase Auth, ni
   * base, ni signature, ni signalement.
   */
  function expectNothingElseCalled(): void {
    expect(verifyAccessToken).not.toHaveBeenCalled();
    expect(authorizeDelivery).not.toHaveBeenCalled();
    expect(createSignedUrl).not.toHaveBeenCalled();
    expect(reportFailure).not.toHaveBeenCalled();
  }

  it('lit l’en-tête X-Lueur-Reveal-Secret', () => {
    expect(CALLER_SECRET_HEADER).toBe('x-lueur-reveal-secret');
  });

  it('accepte le bon secret et transmet la valeur exacte de l’en-tête', async () => {
    const response = await handleRevealRequest(revealRequest(), dependencies);

    expect(response.status).toBe(200);
    expect(isTrustedCaller).toHaveBeenCalledExactlyOnceWith(CALLER_SECRET);
  });

  it('refuse 403 sans en-tête, sans vérifier le jeton ni appeler la base', async () => {
    await expectRefusal(
      await handleRevealRequest(revealRequest({ callerSecret: null }), dependencies),
      403,
    );
    expect(isTrustedCaller).toHaveBeenCalledExactlyOnceWith(null);
    expectNothingElseCalled();
  });

  it.each([
    ['différent d’un caractère', `${CALLER_SECRET.slice(0, -1)}x`],
    ['préfixe', CALLER_SECRET.slice(0, 20)],
    ['allongé', `${CALLER_SECRET}0`],
    ['jeton de l’utilisateur', ACCESS_TOKEN],
  ])('refuse 403 un mauvais secret (%s), sans autre appel', async (_label, secret) => {
    await expectRefusal(
      await handleRevealRequest(revealRequest({ callerSecret: secret }), dependencies),
      403,
    );
    expectNothingElseCalled();
  });

  it('refuse 403 (échec fermé) si la comparaison lève, sans signaler', async () => {
    settings.trustedCaller = 'throws';

    await expectRefusal(await handleRevealRequest(revealRequest(), dependencies), 403);
    expectNothingElseCalled();
  });

  it('contrôle le secret AVANT la méthode, le jeton et le corps', async () => {
    // Requête fausse sur tous les autres points : seul le 403 est renvoyé,
    // rien n'indique au tiers ce que la fonction attend d'autre.
    const response = await handleRevealRequest(
      revealRequest({
        method: 'PUT',
        callerSecret: null,
        authorization: null,
        contentType: 'text/plain',
        body: 'x',
      }),
      dependencies,
    );

    await expectRefusal(response, 403);
    expectNothingElseCalled();
  });

  it('ne se laisse pas contourner par le secret glissé dans le corps', async () => {
    const response = await handleRevealRequest(
      revealRequest({
        callerSecret: null,
        body: JSON.stringify({ itemId: ITEM_ID, part: 'photo', secret: CALLER_SECRET }),
      }),
      dependencies,
    );

    await expectRefusal(response, 403);
    expectNothingElseCalled();
  });
});

describe('handleRevealRequest : méthode et jeton', () => {
  it.each(['GET', 'PUT', 'DELETE', 'PATCH', 'HEAD'])(
    'refuse la méthode %s (405) sans appeler aucune dépendance',
    async (method) => {
      const response = await handleRevealRequest(revealRequest({ method }), dependencies);

      await expectRefusal(response, 405);
      expect(verifyAccessToken).not.toHaveBeenCalled();
      expect(authorizeDelivery).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['absent', null],
    ['d’un autre schéma', `Basic ${ACCESS_TOKEN}`],
    ['sans espace après Bearer', `Bearer${ACCESS_TOKEN}`],
    ['vide', 'Bearer '],
    ['trop court', 'Bearer abc.def'],
    ['avec un caractère interdit', `Bearer ${ACCESS_TOKEN}"`],
    ['suivi d’un second jeton', `Bearer ${ACCESS_TOKEN} ${ACCESS_TOKEN}`],
  ])('refuse un jeton %s (401) sans vérifier ni lire le corps', async (_label, authorization) => {
    // Corps volontairement invalide : le 401 doit passer avant la validation.
    const response = await handleRevealRequest(
      revealRequest({ authorization, body: 'pas du json' }),
      dependencies,
    );

    await expectRefusal(response, 401);
    expect(verifyAccessToken).not.toHaveBeenCalled();
    expect(authorizeDelivery).not.toHaveBeenCalled();
  });

  it('refuse un jeton rejeté par Supabase Auth (401) sans décider en base', async () => {
    settings.identity = null;

    const response = await handleRevealRequest(revealRequest(), dependencies);

    await expectRefusal(response, 401);
    expect(verifyAccessToken).toHaveBeenCalledWith(ACCESS_TOKEN);
    expect(authorizeDelivery).not.toHaveBeenCalled();
    expect(reportFailure).not.toHaveBeenCalled();
  });

  it('répond 503 si Supabase Auth est en panne, signalé par un code fixe', async () => {
    settings.identity = 'throws';

    const response = await handleRevealRequest(revealRequest(), dependencies);

    await expectRefusal(response, 503);
    expect(reportFailure).toHaveBeenCalledExactlyOnceWith('auth_unavailable');
    expect(authorizeDelivery).not.toHaveBeenCalled();
  });
});

describe('handleRevealRequest : validation de l’entrée (règle 13)', () => {
  it.each([
    ['absent', null],
    ['text/plain', 'text/plain'],
    ['application/jsonx', 'application/jsonx'],
    ['multipart', 'multipart/form-data; boundary=x'],
  ])('refuse un Content-Type %s (415) sans vérifier le jeton', async (_label, contentType) => {
    const response = await handleRevealRequest(revealRequest({ contentType }), dependencies);

    await expectRefusal(response, 415);
    expect(verifyAccessToken).not.toHaveBeenCalled();
  });

  it('accepte application/json avec un paramètre de jeu de caractères', async () => {
    const response = await handleRevealRequest(
      revealRequest({ contentType: 'application/json; charset=utf-8' }),
      dependencies,
    );

    expect(response.status).toBe(200);
  });

  it.each([
    ['JSON illisible', '{"itemId":'],
    ['corps vide', ''],
    ['tableau', JSON.stringify([ITEM_ID, 'photo'])],
    ['null', 'null'],
    [
      'champ en trop (identité glissée)',
      JSON.stringify({ itemId: ITEM_ID, part: 'photo', userId: IDENTITY.userId }),
    ],
    ['itemId absent', JSON.stringify({ part: 'photo' })],
    ['part absente', JSON.stringify({ itemId: ITEM_ID })],
    ['UUID v4', JSON.stringify({ itemId: '0190f0f0-0000-4000-8000-0000000000e1', part: 'photo' })],
    ['UUID en majuscules', JSON.stringify({ itemId: ITEM_ID.toUpperCase(), part: 'photo' })],
    [
      'variante RFC invalide',
      JSON.stringify({ itemId: '0190f0f0-0000-7000-c000-0000000000e1', part: 'photo' }),
    ],
    ['identifiant non textuel', JSON.stringify({ itemId: 42, part: 'photo' })],
    ['part inconnue', JSON.stringify({ itemId: ITEM_ID, part: 'original' })],
    ['part en majuscules', JSON.stringify({ itemId: ITEM_ID, part: 'PHOTO' })],
  ])('refuse %s (400) sans vérifier le jeton ni décider en base', async (_label, body) => {
    const response = await handleRevealRequest(revealRequest({ body }), dependencies);

    await expectRefusal(response, 400);
    expect(verifyAccessToken).not.toHaveBeenCalled();
    expect(authorizeDelivery).not.toHaveBeenCalled();
  });

  it('refuse un corps annoncé trop long (400) même si le corps réel est court', async () => {
    const response = await handleRevealRequest(
      revealRequest({ headers: { 'content-length': String(MAX_BODY_BYTES + 1) } }),
      dependencies,
    );

    await expectRefusal(response, 400);
    expect(verifyAccessToken).not.toHaveBeenCalled();
  });

  it('refuse un corps réel trop long (400) sans longueur annoncée', async () => {
    // Arrange : JSON valide, alourdi par des espaces au-delà du plafond.
    const body = `${JSON.stringify({ itemId: ITEM_ID, part: 'photo' })}${' '.repeat(MAX_BODY_BYTES)}`;

    const response = await handleRevealRequest(revealRequest({ body }), dependencies);

    await expectRefusal(response, 400);
    expect(verifyAccessToken).not.toHaveBeenCalled();
  });
});

describe('handleRevealRequest : décision en base', () => {
  it.each([
    ['not_found', 404],
    ['forbidden', 403],
    ['throttled', 429],
    ['invalid', 400],
  ] as const)(
    'traduit le refus %s en %i, sans URL signée ni signalement',
    async (outcome, status) => {
      settings.decision = { outcome };

      const response = await handleRevealRequest(revealRequest(), dependencies);

      await expectRefusal(response, status);
      expect(createSignedUrl).not.toHaveBeenCalled();
      expect(reportFailure).not.toHaveBeenCalled();
    },
  );

  it('traduit une panne de la base en 503, signalée delivery_failed, sans URL signée', async () => {
    settings.decision = { outcome: 'failed' };

    const response = await handleRevealRequest(revealRequest(), dependencies);

    await expectRefusal(response, 503);
    expect(reportFailure).toHaveBeenCalledExactlyOnceWith('delivery_failed');
    expect(createSignedUrl).not.toHaveBeenCalled();
  });

  it('transmet l’identité du jeton vérifié et la demande validée', async () => {
    await handleRevealRequest(
      revealRequest({ body: JSON.stringify({ itemId: ITEM_ID, part: 'thumbnail' }) }),
      dependencies,
    );

    const expected: RevealRequest = { itemId: ITEM_ID, part: 'thumbnail' };
    expect(authorizeDelivery).toHaveBeenCalledExactlyOnceWith(IDENTITY, expected);
  });
});

describe('handleRevealRequest : URL signée', () => {
  it('renvoie 200 avec le chemin relatif et une validité de 60 s', async () => {
    const response = await handleRevealRequest(revealRequest(), dependencies);

    expect(response.status).toBe(200);
    expectSafeHeaders(response);
    expect(response.headers.get('content-type')).toBe('application/json');
    const body = (await response.json()) as { path: string; expiresIn: number };
    expect(body).toEqual({
      path: `${SIGNED_PATH_PREFIX}${OBJECT_NAME}?token=${SIGNED_TOKEN}`,
      expiresIn: 60,
    });
    // L'hôte interne vu par la fonction n'est jamais transmis.
    expect(body.path).not.toContain('kong');
    expect(body.path.startsWith('/')).toBe(true);
    expect(createSignedUrl).toHaveBeenCalledExactlyOnceWith(OBJECT_NAME, SIGNED_URL_TTL_SECONDS);
    expect(SIGNED_URL_TTL_SECONDS).toBe(60);
    expect(reportFailure).not.toHaveBeenCalled();
  });

  it.each([
    ['panne de la signature', null],
    ['autre bucket', `http://kong:8000/storage/v1/object/sign/avatars/${OBJECT_NAME}?token=t`],
    ['objet public', `http://kong:8000/storage/v1/object/public/item-media/${OBJECT_NAME}?token=t`],
    ['remontée de dossier', `http://kong:8000${SIGNED_PATH_PREFIX}../avatars/x?token=t`],
    ['jeton absent', `http://kong:8000${SIGNED_PATH_PREFIX}${OBJECT_NAME}`],
    ['URL illisible', 'pas une url'],
    ['chemin relatif seul', `${SIGNED_PATH_PREFIX}${OBJECT_NAME}?token=t`],
  ])('répond 503 signalé signing_failed pour : %s', async (_label, signedUrl) => {
    settings.signedUrl = signedUrl;

    const response = await handleRevealRequest(revealRequest(), dependencies);

    await expectRefusal(response, 503);
    expect(reportFailure).toHaveBeenCalledExactlyOnceWith('signing_failed');
  });
});

describe('handleRevealRequest : règle 11 (aucun secret signalé)', () => {
  it.each([
    ['auth', () => (settings.identity = 'throws')],
    ['base', () => (settings.decision = { outcome: 'failed' })],
    ['signature absente', () => (settings.signedUrl = null)],
    [
      'signature hors bucket',
      () => (settings.signedUrl = `http://kong:8000/x?token=${SIGNED_TOKEN}`),
    ],
  ])('panne %s : reportFailure ne reçoit qu’un code fixe', async (_label, arrange) => {
    arrange();

    await handleRevealRequest(revealRequest(), dependencies);

    expect(reportFailure).toHaveBeenCalledTimes(1);
    const [args] = reportFailure.mock.calls;
    expect(args).toHaveLength(1);
    expect(FAILURE_CODES).toContain(args?.[0]);
    const serialized = JSON.stringify(reportFailure.mock.calls);
    for (const secret of [ACCESS_TOKEN, SIGNED_TOKEN, 'token=', ITEM_ID, IDENTITY.userId, 'http']) {
      expect(serialized).not.toContain(secret);
    }
  });
});

describe('toRelativeSignedPath', () => {
  it('garde le chemin et la requête, retire le schéma et l’hôte', () => {
    expect(toRelativeSignedPath(SIGNED_URL)).toBe(
      `${SIGNED_PATH_PREFIX}${OBJECT_NAME}?token=${SIGNED_TOKEN}`,
    );
  });

  it('normalise une remontée de dossier avant de contrôler le préfixe', () => {
    // `new URL` résout `..` et `%2e%2e` : le chemin final sort du bucket et
    // est refusé.
    expect(toRelativeSignedPath(`http://kong:8000${SIGNED_PATH_PREFIX}../x?token=t`)).toBeNull();
    expect(
      toRelativeSignedPath(`http://kong:8000${SIGNED_PATH_PREFIX}%2e%2e/avatars/x?token=t`),
    ).toBeNull();
  });

  it('refuse un préfixe proche mais différent', () => {
    expect(
      toRelativeSignedPath('http://kong:8000/storage/v1/object/sign/item-media-old/x?token=t'),
    ).toBeNull();
  });
});

describe('handleRevealRequest : exceptions et corps bornés (relecture des tests, points 1 et 2)', () => {
  it('une exception de la décision en base devient 503 signalé, jamais une URL signée', async () => {
    authorizeDelivery.mockRejectedValueOnce(new Error('réseau'));
    await expectRefusal(await handleRevealRequest(revealRequest(), dependencies), 503);
    expect(reportFailure).toHaveBeenCalledWith('delivery_failed');
    expect(createSignedUrl).not.toHaveBeenCalled();
  });

  it('une exception de la signature devient 503 signalé', async () => {
    createSignedUrl.mockRejectedValueOnce(new Error('réseau'));
    await expectRefusal(await handleRevealRequest(revealRequest(), dependencies), 503);
    expect(reportFailure).toHaveBeenCalledWith('signing_failed');
  });

  it('borne le corps en octets, pas en caractères (multi-octets)', async () => {
    // 400 caractères de 3 octets : 1200 octets > MAX_BODY_BYTES, mais
    // moins de MAX_BODY_BYTES unités UTF-16.
    const body = JSON.stringify({ itemId: ITEM_ID, part: 'photo', pad: '\u{20AC}'.repeat(400) });
    expect(body.length).toBeLessThan(MAX_BODY_BYTES);
    await expectRefusal(await handleRevealRequest(revealRequest({ body }), dependencies), 400);
    expect(verifyAccessToken).not.toHaveBeenCalled();
  });

  it('coupe un corps envoyé par morceaux, sans longueur annoncée, dès la limite', async () => {
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        // Flux sans fin : seule la borne de lecture l'arrête.
        controller.enqueue(new Uint8Array(512).fill(0x20));
      },
    });
    const request = new Request('http://functions.test/reveal-item', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ACCESS_TOKEN}`,
        'Content-Type': 'application/json',
        'X-Lueur-Reveal-Secret': CALLER_SECRET,
      },
      body: stream,
      duplex: 'half',
    } as RequestInit);
    await expectRefusal(await handleRevealRequest(request, dependencies), 400);
    expect(pulled).toBeLessThan(10);
  });

  it('refuse un corps qui n’est pas de l’UTF-8 valide', async () => {
    const request = new Request('http://functions.test/reveal-item', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ACCESS_TOKEN}`,
        'Content-Type': 'application/json',
        'X-Lueur-Reveal-Secret': CALLER_SECRET,
      },
      body: new Uint8Array([0x7b, 0xff, 0x7d]),
    });
    await expectRefusal(await handleRevealRequest(request, dependencies), 400);
  });
});
