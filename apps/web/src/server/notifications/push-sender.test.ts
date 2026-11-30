/**
 * Tests de l'envoi d'une notification web push SANS contenu (étape 7b-2,
 * ADR 0021, D2 et D3), avec un faux `fetch` (aucun réseau).
 *
 * Règles protégées :
 * - requête exacte : `POST`, corps ABSENT, `Content-Length: 0` (règle 10 :
 *   rien ne transite par le service de push), `TTL` de 24 h, `Urgency`,
 *   `Authorization` produit par l'émetteur VAPID pour CETTE adresse et
 *   l'heure INJECTÉE, `redirect: 'error'` (une redirection ne mène jamais
 *   ailleurs), `cache: 'no-store'`, signal d'abandon (délai borné) ;
 * - avec le vrai émetteur de `@lueur/crypto/server` : jeton `vapid t=…, k=…`
 *   dont l'audience est l'ORIGINE de l'adresse (sans chemin), l'expiration
 *   12 h après l'heure injectée, la clé `k` celle de la configuration ;
 * - issues : 2xx → `delivered` ; 404 et 410 → `expired` ; tout autre statut,
 *   une erreur réseau ou un abandon → `failed` ; jamais d'exception ;
 * - SSRF (ADR 0021, D3) : une adresse hors de la liste fermée est refusée
 *   (`failed`) SANS aucun appel réseau ni signature, même si elle a été
 *   acceptée autrefois ; l'origine de test n'ouvre que
 *   `http://127.0.0.1:<son port>/…`.
 *
 * Non couvert ici : la valeur exacte du délai (10 s) ; `AbortSignal.timeout`
 * s'appuie sur les minuteurs internes de Node, que les fausses horloges de
 * Vitest ne simulent pas : seul le passage d'un signal non abandonné est
 * vérifié. La validité cryptographique de la signature ES256 est vérifiée par
 * packages/crypto/src/server/vapid.test.ts (règle 2 : aucune primitive hors
 * de packages/crypto, imposée par ESLint jusque dans les tests).
 */
import { generateVapidKeys, createVapidSigner, type VapidSigner } from '@lueur/crypto/server';
import { describe, expect, it, vi } from 'vitest';

import { createPushSender, type PushSenderConfiguration } from './push-sender';

/** Adresse d'un service de push connu (factice). */
const FCM_ENDPOINT = 'https://fcm.googleapis.com/fcm/send/abonnement-factice';
/** Origine du faux service des tests e2e. */
const TEST_ORIGIN = 'http://127.0.0.1:4010';
/** Heure du serveur injectée (secondes). */
const NOW_SECONDS = 1_800_000_000;
/** Sujet VAPID de test. */
const SUBJECT = 'mailto:contact@exemple.test';

/** Appel reçu par le faux `fetch`. */
interface FetchCall {
  readonly url: string;
  readonly init: RequestInit;
}

/**
 * Faux émetteur VAPID : en-tête lisible, qui dit pour quelle adresse et
 * quelle heure il a été produit.
 *
 * @returns L'émetteur et ses appels.
 */
function fakeSigner(): { signer: VapidSigner; calls: [string, number][] } {
  const calls: [string, number][] = [];
  return {
    calls,
    signer: {
      publicKey: 'cle-publique-factice',
      authorization(endpoint, nowSeconds) {
        calls.push([endpoint, nowSeconds]);
        return `vapid t=jeton-${String(nowSeconds)}, k=cle-publique-factice`;
      },
    },
  };
}

/**
 * Crée l'envoyeur avec un faux `fetch`.
 *
 * @param options.respond - Réponse (ou erreur) du faux `fetch`.
 * @param options.testOrigin - Origine de test configurée.
 * @param options.vapid - Émetteur (faux par défaut).
 * @returns L'envoyeur, ses appels réseau et ceux de l'émetteur.
 */
function setUp(
  options: {
    respond?: () => Promise<Response>;
    testOrigin?: string;
    vapid?: VapidSigner;
  } = {},
) {
  const fetchCalls: FetchCall[] = [];
  const fake = fakeSigner();
  const respond = options.respond ?? (() => Promise.resolve(new Response(null, { status: 201 })));
  const configuration: PushSenderConfiguration = {
    vapid: options.vapid ?? fake.signer,
    testOrigin: options.testOrigin,
    fetch: (input, init) => {
      fetchCalls.push({
        url: input instanceof Request ? input.url : input.toString(),
        init: init ?? {},
      });
      return respond();
    },
    nowSeconds: () => NOW_SECONDS,
  };
  return { sender: createPushSender(configuration), fetchCalls, signerCalls: fake.calls };
}

/**
 * En-têtes d'un appel, en objet simple.
 *
 * @param call - Appel du faux `fetch`.
 * @returns Les en-têtes.
 */
function headersOf(call: FetchCall | undefined): Record<string, string> {
  return Object.fromEntries(new Headers(call?.init.headers).entries());
}

/**
 * Décode un segment de JWT.
 *
 * @param segment - Segment base64url.
 * @returns L'objet JSON.
 */
function decodeSegment(segment: string): unknown {
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
}

describe('createPushSender : requête', () => {
  it('envoie un POST sans corps, Content-Length 0, TTL 24 h, Urgency, sans redirection ni cache', async () => {
    // Arrange
    const { sender, fetchCalls } = setUp();

    // Act
    const delivery = await sender.send(FCM_ENDPOINT);

    // Assert : un seul appel, vers l'adresse exacte.
    expect(delivery).toBe('delivered');
    expect(fetchCalls).toHaveLength(1);
    const [call] = fetchCalls;
    expect(call?.url).toBe(FCM_ENDPOINT);
    expect(call?.init.method).toBe('POST');
    // Aucun corps (règle 10) : rien à chiffrer, rien qui puisse fuiter.
    expect(call?.init.body).toBeUndefined();
    expect(headersOf(call)).toEqual({
      authorization: `vapid t=jeton-${String(NOW_SECONDS)}, k=cle-publique-factice`,
      ttl: '86400',
      urgency: 'normal',
      'content-length': '0',
    });
    expect(call?.init.redirect).toBe('error');
    expect(call?.init.cache).toBe('no-store');
  });

  it('borne la durée de l’envoi par un signal d’abandon', async () => {
    // Arrange
    const { sender, fetchCalls } = setUp();

    // Act
    await sender.send(FCM_ENDPOINT);

    // Assert
    const signal = fetchCalls[0]?.init.signal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal?.aborted).toBe(false);
  });

  it('signe pour l’adresse envoyée et l’heure du serveur injectée, jamais l’heure réelle', async () => {
    // Arrange
    const { sender, signerCalls } = setUp();

    // Act
    await sender.send(FCM_ENDPOINT);

    // Assert
    expect(signerCalls).toEqual([[FCM_ENDPOINT, NOW_SECONDS]]);
  });

  it('avec le vrai émetteur : jeton dont l’audience est l’origine de l’adresse et la clé k celle de la configuration', async () => {
    // Arrange : clés tirées pour ce test, vrai émetteur de @lueur/crypto/server.
    const keys = generateVapidKeys();
    const { sender, fetchCalls } = setUp({ vapid: createVapidSigner(keys, SUBJECT) });

    // Act
    await sender.send(FCM_ENDPOINT);

    // Assert : forme `vapid t=<en-tête>.<charge>.<signature>, k=<clé>`.
    const authorization = headersOf(fetchCalls[0])['authorization'] ?? '';
    const match = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(authorization);
    expect(match).not.toBeNull();
    const [, head = '', payload = '', signature = '', key = ''] = match ?? [];
    expect(key).toBe(keys.publicKey);
    expect(decodeSegment(head)).toEqual({ typ: 'JWT', alg: 'ES256' });
    // Audience : l'origine seule, jamais le chemin (identifiant d'appareil).
    expect(decodeSegment(payload)).toEqual({
      aud: 'https://fcm.googleapis.com',
      exp: NOW_SECONDS + 12 * 3600,
      sub: SUBJECT,
    });
    expect(JSON.stringify(decodeSegment(payload))).not.toContain('abonnement-factice');
    // Signature ES256 brute (r ‖ s) : 64 octets.
    expect(Buffer.from(signature, 'base64url')).toHaveLength(64);
  });

  it('avec le vrai émetteur et l’origine de test : audience http://127.0.0.1:<port>', async () => {
    // Arrange
    const keys = generateVapidKeys();
    const { sender, fetchCalls } = setUp({
      vapid: createVapidSigner(keys, SUBJECT),
      testOrigin: TEST_ORIGIN,
    });

    // Act
    const delivery = await sender.send(`${TEST_ORIGIN}/push/abc`);

    // Assert
    expect(delivery).toBe('delivered');
    const authorization = headersOf(fetchCalls[0])['authorization'] ?? '';
    const payload = authorization.slice('vapid t='.length).split('.')[1] ?? '';
    expect(decodeSegment(payload)).toMatchObject({ aud: TEST_ORIGIN });
  });
});

describe('createPushSender : issues', () => {
  it.each([200, 201, 202, 204])('compte un statut %i comme délivré', async (status) => {
    // Arrange
    const { sender } = setUp({ respond: () => Promise.resolve(new Response(null, { status })) });

    // Act + Assert
    await expect(sender.send(FCM_ENDPOINT)).resolves.toBe('delivered');
  });

  it.each([404, 410])('compte un statut %i comme abonnement expiré (à oublier)', async (status) => {
    // Arrange : corps présent, pour vérifier qu'il ne gêne pas.
    const { sender } = setUp({
      respond: () => Promise.resolve(new Response('expiré', { status })),
    });

    // Act + Assert
    await expect(sender.send(FCM_ENDPOINT)).resolves.toBe('expired');
  });

  it.each([301, 302, 307, 400, 401, 403, 413, 429, 500, 502, 503])(
    'compte un statut %i comme un échec, sans oubli de l’abonnement',
    async (status) => {
      // Arrange
      const { sender } = setUp({
        respond: () => Promise.resolve(new Response('détail du service', { status })),
      });

      // Act + Assert
      await expect(sender.send(FCM_ENDPOINT)).resolves.toBe('failed');
    },
  );

  it.each([
    ['erreur réseau', () => Promise.reject(new TypeError('fetch failed'))],
    ['redirection refusée', () => Promise.reject(new TypeError('unexpected redirect'))],
    ['délai dépassé', () => Promise.reject(new DOMException('timeout', 'TimeoutError'))],
  ])('renvoie failed sans lever en cas de %s', async (_label, respond) => {
    // Arrange
    const { sender } = setUp({ respond });

    // Act + Assert
    await expect(sender.send(FCM_ENDPOINT)).resolves.toBe('failed');
  });
});

describe('createPushSender : liste fermée revérifiée avant l’envoi (SSRF)', () => {
  it.each([
    ['hôte hors liste', 'https://exemple.test/push/abc'],
    ['http vers un service connu', 'http://fcm.googleapis.com/fcm/send/abc'],
    ['suffixe trompeur', 'https://fcm.googleapis.com.evil.test/abc'],
    ['identifiants dans l’adresse', 'https://fcm.googleapis.com@evil.test/abc'],
    ['port explicite', 'https://fcm.googleapis.com:8443/abc'],
    ['métadonnées du cloud', 'http://169.254.169.254/latest/meta-data'],
    ['bouclage sans origine de test', 'http://127.0.0.1:4010/push/abc'],
    ['adresse vide', ''],
  ])('refuse une adresse (%s) sans aucun appel réseau ni signature', async (_label, endpoint) => {
    // Arrange
    const { sender, fetchCalls, signerCalls } = setUp();

    // Act
    const delivery = await sender.send(endpoint);

    // Assert
    expect(delivery).toBe('failed');
    expect(fetchCalls).toEqual([]);
    expect(signerCalls).toEqual([]);
  });

  it.each([
    ['autre port', 'http://127.0.0.1:4011/push/abc'],
    ['préfixe de port', 'http://127.0.0.1:40100/push/abc'],
    ['localhost', 'http://localhost:4010/push/abc'],
    ['https sur le bouclage', 'https://127.0.0.1:4010/push/abc'],
    ['autre adresse de bouclage', 'http://127.0.0.2:4010/push/abc'],
    ['origine sans chemin', TEST_ORIGIN],
    ['espace dans le chemin', `${TEST_ORIGIN}/push/a b`],
  ])(
    'avec l’origine de test, refuse quand même une adresse voisine (%s), sans appel',
    async (_label, endpoint) => {
      // Arrange
      const { sender, fetchCalls } = setUp({ testOrigin: TEST_ORIGIN });

      // Act + Assert
      await expect(sender.send(endpoint)).resolves.toBe('failed');
      expect(fetchCalls).toEqual([]);
    },
  );

  it('n’accepte pas une origine de test publique, même si la configuration la fournissait', async () => {
    // Arrange : défense en profondeur (la configuration la refuse déjà).
    const { sender, fetchCalls } = setUp({ testOrigin: 'http://exemple.test' });

    // Act + Assert
    await expect(sender.send('http://exemple.test/push/abc')).resolves.toBe('failed');
    expect(fetchCalls).toEqual([]);
  });

  it('envoie à une adresse sous l’origine de test configurée', async () => {
    // Arrange
    const { sender, fetchCalls } = setUp({ testOrigin: TEST_ORIGIN });

    // Act
    const delivery = await sender.send(`${TEST_ORIGIN}/push/abc`);

    // Assert
    expect(delivery).toBe('delivered');
    expect(fetchCalls.map((call) => call.url)).toEqual([`${TEST_ORIGIN}/push/abc`]);
  });

  it.each([
    'https://updates.push.services.mozilla.com/wpush/v2/abc',
    'https://web.push.apple.com/abc',
    'https://api.push.apple.com/abc',
    'https://wns2-par02p.notify.windows.com/w/?token=abc',
  ])('envoie à un service de push connu (%s)', async (endpoint) => {
    // Arrange
    const { sender, fetchCalls } = setUp();

    // Act + Assert
    await expect(sender.send(endpoint)).resolves.toBe('delivered');
    expect(fetchCalls).toHaveLength(1);
  });
});

describe('createPushSender : aucune trace', () => {
  it('n’écrit rien dans la console, même en cas d’échec', async () => {
    // Arrange
    const spies = [
      vi.spyOn(console, 'log').mockImplementation(() => undefined),
      vi.spyOn(console, 'warn').mockImplementation(() => undefined),
      vi.spyOn(console, 'error').mockImplementation(() => undefined),
    ];
    const { sender } = setUp({ respond: () => Promise.reject(new TypeError('fetch failed')) });

    // Act
    await sender.send(FCM_ENDPOINT);
    await sender.send('https://exemple.test/push/abc');

    // Assert : l'adresse est un identifiant d'appareil (règle 5).
    for (const spy of spies) {
      expect(spy).not.toHaveBeenCalled();
    }
    vi.restoreAllMocks();
  });
});
