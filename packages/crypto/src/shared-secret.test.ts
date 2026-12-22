/**
 * Tests de la comparaison en temps constant d'un secret partagé (ADR 0052, D2).
 *
 * On vérifie : l'égalité exacte, le refus d'une différence d'un seul
 * caractère (début, milieu, fin), de longueurs différentes (préfixe, suffixe),
 * des valeurs vides, non textuelles ou démesurées, d'un secret attendu trop
 * court ou démesuré (configuration invalide), le traitement de l'Unicode,
 * l'usage de `crypto.subtle.verify` (comparaison de la plateforme, jamais
 * `===`) et le refus de fonctionner sans Web Crypto.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CryptoError } from './errors';
import {
  matchesSharedSecret,
  MAX_SHARED_SECRET_LENGTH,
  MIN_SHARED_SECRET_LENGTH,
} from './shared-secret';

/**
 * Secret de test de 43 caractères, clairement factice ; assemblé pour ne pas
 * ressembler à un secret aux yeux de gitleaks.
 */
const SECRET = ['secret-partage-factice-', 'pour-les-tests-0123'].join('');

/**
 * Remplace le caractère d'une position par un autre.
 *
 * @param value - Chaîne d'origine.
 * @param index - Position à modifier.
 * @returns La chaîne modifiée (même longueur).
 */
function flipCharacterAt(value: string, index: number): string {
  const replacement = value[index] === 'x' ? 'y' : 'x';
  return value.slice(0, index) + replacement + value.slice(index + 1);
}

describe('matchesSharedSecret', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('accepte la valeur exacte', async () => {
    expect(SECRET.length).toBeGreaterThanOrEqual(MIN_SHARED_SECRET_LENGTH);
    expect(await matchesSharedSecret(SECRET, SECRET)).toBe(true);
  });

  it.each([0, Math.floor(SECRET.length / 2), SECRET.length - 1])(
    'refuse une différence d’un seul caractère (position %i)',
    async (index) => {
      expect(await matchesSharedSecret(flipCharacterAt(SECRET, index), SECRET)).toBe(false);
    },
  );

  it.each([
    ['préfixe', SECRET.slice(0, -1)],
    ['suffixe ajouté', `${SECRET}a`],
    ['secret répété', SECRET + SECRET],
    ['un caractère', SECRET.slice(0, 1)],
  ])('refuse une longueur différente (%s)', async (_label, presented) => {
    expect(await matchesSharedSecret(presented, SECRET)).toBe(false);
  });

  it('refuse une valeur vide sans calcul', async () => {
    const generateKey = vi.spyOn(globalThis.crypto.subtle, 'generateKey');
    expect(await matchesSharedSecret('', SECRET)).toBe(false);
    expect(generateKey).not.toHaveBeenCalled();
  });

  it.each([
    ['null (en-tête absent)', null],
    ['undefined', undefined],
    ['nombre', 42],
    ['objet', { toString: () => SECRET }],
    ['tableau', [SECRET]],
    ['octets', new TextEncoder().encode(SECRET)],
  ])('refuse une valeur qui n’est pas une chaîne (%s)', async (_label, presented) => {
    expect(await matchesSharedSecret(presented, SECRET)).toBe(false);
  });

  it('refuse une valeur démesurée sans calcul', async () => {
    const generateKey = vi.spyOn(globalThis.crypto.subtle, 'generateKey');
    const tooLong = SECRET.padEnd(MAX_SHARED_SECRET_LENGTH + 1, 'a');
    expect(await matchesSharedSecret(tooLong, SECRET)).toBe(false);
    expect(generateKey).not.toHaveBeenCalled();
  });

  it('refuse tout quand le secret attendu est trop court, même la valeur identique', async () => {
    const short = SECRET.slice(0, MIN_SHARED_SECRET_LENGTH - 1);
    expect(await matchesSharedSecret(short, short)).toBe(false);
  });

  it('refuse tout quand le secret attendu est vide (variable absente)', async () => {
    expect(await matchesSharedSecret('', '')).toBe(false);
    expect(await matchesSharedSecret(SECRET, '')).toBe(false);
  });

  it('refuse tout quand le secret attendu est démesuré', async () => {
    const tooLong = SECRET.padEnd(MAX_SHARED_SECRET_LENGTH + 1, 'a');
    expect(await matchesSharedSecret(tooLong, tooLong)).toBe(false);
  });

  it('accepte un secret de longueur minimale exacte et maximale exacte', async () => {
    const minimal = SECRET.slice(0, MIN_SHARED_SECRET_LENGTH);
    const maximal = SECRET.padEnd(MAX_SHARED_SECRET_LENGTH, 'z');
    expect(await matchesSharedSecret(minimal, minimal)).toBe(true);
    expect(await matchesSharedSecret(maximal, maximal)).toBe(true);
  });

  it('compare l’Unicode octet à octet (UTF-8), sans normalisation', async () => {
    const unicode = `${SECRET}-éàü-日本-🔑`;
    expect(await matchesSharedSecret(unicode, unicode)).toBe(true);
    // « é » précomposé (U+00E9) et « e » + accent combinant (U+0301) : même
    // rendu, octets différents → refusé (aucune normalisation implicite).
    const composed = `${SECRET}\u00e9`;
    const decomposed = `${SECRET}e\u0301`;
    expect(await matchesSharedSecret(decomposed, composed)).toBe(false);
    // Même nombre d'unités UTF-16, octets différents.
    expect(await matchesSharedSecret(`${SECRET}é`, `${SECRET}è`)).toBe(false);
  });

  it('délègue la comparaison à crypto.subtle.verify avec une clé HMAC éphémère', async () => {
    const generateKey = vi.spyOn(globalThis.crypto.subtle, 'generateKey');
    const verify = vi.spyOn(globalThis.crypto.subtle, 'verify');

    await matchesSharedSecret(SECRET, SECRET);
    await matchesSharedSecret(SECRET, SECRET);

    // Une clé neuve par appel, non exportable, HMAC-SHA-256.
    expect(generateKey).toHaveBeenCalledTimes(2);
    expect(generateKey).toHaveBeenCalledWith({ name: 'HMAC', hash: 'SHA-256' }, false, [
      'sign',
      'verify',
    ]);
    expect(verify).toHaveBeenCalledTimes(2);
    expect(verify.mock.calls[0]?.[0]).toBe('HMAC');
  });

  it('refuse de fonctionner sans Web Crypto, sans repli sur une comparaison simple', async () => {
    vi.stubGlobal('crypto', undefined);
    await expect(matchesSharedSecret(SECRET, SECRET)).rejects.toThrow(CryptoError);
    await expect(matchesSharedSecret(SECRET, SECRET)).rejects.toMatchObject({
      code: 'RANDOM_SOURCE_UNAVAILABLE',
    });
  });

  it('refuse de fonctionner si crypto.subtle manque', async () => {
    vi.stubGlobal('crypto', {});
    await expect(matchesSharedSecret(SECRET, SECRET)).rejects.toThrow(CryptoError);
  });

  it('n’inclut jamais le secret dans un message d’erreur', async () => {
    vi.stubGlobal('crypto', undefined);
    const error = (await matchesSharedSecret(SECRET, SECRET).catch(
      (caught: unknown) => caught,
    )) as Error;
    expect(error.message).not.toContain(SECRET);
  });
});
