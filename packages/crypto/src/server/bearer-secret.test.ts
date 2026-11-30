/**
 * Tests de la comparaison du secret des routes internes (étape 7b-1,
 * ADR 0020, D1).
 *
 * Règles protégées : seules deux valeurs identiques et non vides
 * correspondent ; toute autre entrée (autre valeur, préfixe, valeur plus
 * longue, vide, non textuelle, démesurée) est refusée sans exception ; la
 * fonction est exposée par `createServerCrypto`.
 */
import { describe, expect, it } from 'vitest';

import { loadTestBackend } from '../test-support';
import { matchesBearerSecret } from './bearer-secret';
import { createServerCrypto } from './index';

/** Secret factice, assemblé à l'exécution (gitleaks). */
const EXPECTED = ['secret-de-test', 'du-planificateur', '0123456789'].join('-');

describe('matchesBearerSecret', () => {
  it('accepte exactement le secret attendu', async () => {
    const sodium = await loadTestBackend();
    expect(matchesBearerSecret(sodium, EXPECTED, EXPECTED)).toBe(true);
  });

  it.each([
    ['une autre valeur', `${EXPECTED.slice(0, -1)}X`],
    ['un préfixe', EXPECTED.slice(0, 10)],
    ['une valeur plus longue', `${EXPECTED}0`],
    ['une valeur vide', ''],
    ['une valeur démesurée', 'a'.repeat(513)],
  ])('refuse %s', async (_name, presented) => {
    const sodium = await loadTestBackend();
    expect(matchesBearerSecret(sodium, presented, EXPECTED)).toBe(false);
  });

  it.each([[null], [undefined], [42], [{ toString: () => EXPECTED }]])(
    'refuse une valeur non textuelle (%s)',
    async (presented) => {
      const sodium = await loadTestBackend();
      expect(matchesBearerSecret(sodium, presented, EXPECTED)).toBe(false);
    },
  );

  it('refuse tout si le secret attendu est vide', async () => {
    const sodium = await loadTestBackend();
    expect(matchesBearerSecret(sodium, '', '')).toBe(false);
  });

  it('est exposée par createServerCrypto', async () => {
    const sodium = await loadTestBackend();
    const secret = btoa(String.fromCharCode(...Uint8Array.from({ length: 32 }, (_, i) => i + 7)));
    const serverCrypto = createServerCrypto(sodium, secret);
    expect(serverCrypto.matchesBearerSecret(EXPECTED, EXPECTED)).toBe(true);
    expect(serverCrypto.matchesBearerSecret('autre', EXPECTED)).toBe(false);
  });
});
