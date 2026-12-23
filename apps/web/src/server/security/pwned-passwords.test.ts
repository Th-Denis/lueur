/**
 * Tests de l'adaptateur Have I Been Pwned (faux `fetch`, aucun réseau).
 *
 * Règles protégées (specs 7 bis, ADR 0009) :
 * - k-anonymité : seul le préfixe de 5 caractères figure dans l'URL, jamais
 *   le mot de passe ni le suffixe ;
 * - en-tête `Add-Padding` (taille de la réponse masquée), pas de cache ;
 * - délai dépassé, réseau ou réponse en erreur : `unavailable` (refus ouvert
 *   décidé au niveau du cas d'usage), signalé sans détail ;
 * - délai maximal de 2 secondes.
 *
 * Le SHA-1 lui-même est testé dans packages/crypto ; ici, une fausse fonction
 * renvoie un préfixe et un suffixe fixes (aucune crypto hors de
 * packages/crypto, règle 2).
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { createPwnedPasswordChecker, PWNED_PASSWORDS_TIMEOUT_MS } from './pwned-passwords';

/** Mot de passe de test. */
const PASSWORD = 'mot de passe à vérifier';
/** Préfixe et suffixe renvoyés par la fausse fonction crypto. */
const PREFIX = 'ABCDE';
const SUFFIX = '0123456789ABCDEF0123456789ABCDEF012';

/** Fausse fonction crypto (préfixe et suffixe fixes, recherche simple). */
const serverCrypto = {
  prepareHibpRangeQuery: vi.fn(() => ({ prefix: PREFIX, suffix: SUFFIX })),
  isSuffixInHibpRange: vi.fn((body: string, suffix: string) =>
    body.split('\r\n').some((line) => line.startsWith(`${suffix}:`) && !line.endsWith(':0')),
  ),
};

/**
 * Construit l'adaptateur avec un faux `fetch`.
 *
 * @param fetchImplementation - Faux `fetch`.
 * @returns L'adaptateur.
 */
function checkerWith(fetchImplementation: typeof fetch) {
  return createPwnedPasswordChecker({
    serverCrypto,
    apiUrl: 'https://hibp.example///',
    fetchImplementation,
  });
}

let warnOutput: MockInstance<typeof console.warn>;

beforeEach(() => {
  warnOutput = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('createPwnedPasswordChecker', () => {
  it('n’envoie que le préfixe, avec Add-Padding, sans cache et avec un délai', async () => {
    // Arrange
    const fetchSpy = vi.fn<typeof fetch>(() => Promise.resolve(new Response('X:1')));

    // Act
    await checkerWith(fetchSpy).check(PASSWORD);

    // Assert
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] ?? [];
    expect(url).toBe(`https://hibp.example/range/${PREFIX}`);
    expect(url as string).not.toContain(SUFFIX);
    expect(url as string).not.toContain(encodeURIComponent(PASSWORD));
    expect(init?.headers).toMatchObject({ 'Add-Padding': 'true' });
    expect(JSON.stringify(init?.headers)).not.toContain(PASSWORD);
    expect(init?.cache).toBe('no-store');
    expect(init?.redirect).toBe('error');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(PWNED_PASSWORDS_TIMEOUT_MS).toBe(2000);
  });

  it('renvoie « pwned » quand le suffixe figure dans la réponse', async () => {
    // Arrange
    const body = `FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF:0\r\n${SUFFIX}:12`;

    // Act
    const verdict = await checkerWith(() => Promise.resolve(new Response(body))).check(PASSWORD);

    // Assert
    expect(verdict).toBe('pwned');
    expect(serverCrypto.isSuffixInHibpRange).toHaveBeenCalledWith(body, SUFFIX);
  });

  it('renvoie « not_found » quand le suffixe est absent', async () => {
    // Act
    const verdict = await checkerWith(() =>
      Promise.resolve(new Response('FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF:3')),
    ).check(PASSWORD);

    // Assert
    expect(verdict).toBe('not_found');
    expect(warnOutput).not.toHaveBeenCalled();
  });

  it.each([429, 500, 503, 404])(
    'renvoie « unavailable » pour une réponse HTTP %i, signalée sans détail',
    async (status) => {
      // Act
      const verdict = await checkerWith(() =>
        Promise.resolve(new Response(`${SUFFIX}:99`, { status })),
      ).check(PASSWORD);

      // Assert
      expect(verdict).toBe('unavailable');
      const line = String(warnOutput.mock.calls[0]?.[0]);
      expect(JSON.parse(line)).toMatchObject({ event: 'pwned_passwords_unavailable' });
      expect(line).not.toContain(PREFIX);
    },
  );

  it('renvoie « unavailable » pour une erreur réseau, sans relayer son message', async () => {
    // Act
    const verdict = await checkerWith(() =>
      Promise.reject(new TypeError(`fetch failed ${PREFIX}`)),
    ).check(PASSWORD);

    // Assert
    expect(verdict).toBe('unavailable');
    expect(String(warnOutput.mock.calls[0]?.[0])).not.toContain(PREFIX);
  });

  it('renvoie « unavailable » quand le service ne répond pas dans le délai', async () => {
    // Arrange : un `fetch` qui n'aboutit qu'à l'abandon du signal.
    vi.useFakeTimers();
    const hanging: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('délai dépassé', 'TimeoutError'));
        });
      });

    // Act
    const pending = checkerWith(hanging).check(PASSWORD);
    await vi.advanceTimersByTimeAsync(PWNED_PASSWORDS_TIMEOUT_MS + 10);

    // Assert
    await expect(pending).resolves.toBe('unavailable');
  });

  it('renvoie « unavailable » quand la lecture du corps échoue', async () => {
    // Arrange
    const broken = {
      ok: true,
      text: () => Promise.reject(new Error('corps tronqué')),
    } as unknown as Response;

    // Act
    const verdict = await checkerWith(() => Promise.resolve(broken)).check(PASSWORD);

    // Assert
    expect(verdict).toBe('unavailable');
  });
});
