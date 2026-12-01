/**
 * Tests des lectures d'authentification partagées le temps d'un rendu
 * (ADR 0034).
 *
 * Règles protégées :
 * - délégation exacte : la session vérifiée, les facteurs TOTP et les
 *   facteurs inconnus sont ceux du fournisseur réel, sans transformation (une
 *   session `null` reste `null` : refus fermé) ;
 * - les autres méthodes (connexion, écritures, déconnexion, MFA…) ne passent
 *   JAMAIS par la mémoïsation : ce sont celles du fournisseur réel ;
 * - le registre MFA mémorise par compte : la lecture d'un compte ne sert
 *   jamais à un autre ;
 * - hors rendu (comportement réel de `memoizeDuringRender` sous Vitest, voir
 *   render-memo.test.ts), chaque appel relance la lecture.
 *
 * Pour observer les clés, une partie des tests remplace `memoizeDuringRender`
 * par une table simulant UN rendu.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type * as RenderMemo from '../../../server/supabase/render-memo';
import type { AuthProvider, MfaRegistry, VerifiedSession } from '../application/ports';

const mocks = vi.hoisted(() => ({
  /** Table du rendu simulé ; `null` : comportement réel (aucun rendu). */
  renderTable: null as Map<string, Promise<unknown>> | null,
  /** Clés demandées à `memoizeDuringRender`. */
  keys: [] as string[],
}));

vi.mock('../../../server/supabase/render-memo', async (importOriginal) => {
  const actual = await importOriginal<typeof RenderMemo>();
  return {
    memoizeDuringRender: <T>(key: string, read: () => Promise<T>): Promise<T> => {
      mocks.keys.push(key);
      const table = mocks.renderTable;
      if (table === null) {
        return actual.memoizeDuringRender(key, read);
      }
      if (!table.has(key)) {
        table.set(key, read());
      }
      return table.get(key) as Promise<T>;
    },
  };
});

const { renderScopedAuthProvider, renderScopedMfaRegistry } = await import('./render-scoped-auth');

/** Session de test. */
const SESSION: VerifiedSession = {
  userId: '0190a000-0000-7000-8000-000000000001',
  sessionId: '0190a000-0000-7000-8000-0000000000aa',
  authenticationMethods: [],
  assuranceLevel: 'aal1',
};

/** Méthodes mémorisées du fournisseur. */
const SCOPED_PROVIDER_METHODS = new Set(['getVerifiedSession', 'listTotpFactors']);

/** Espions d'un faux fournisseur : une fonction distincte par méthode. */
function providerSpies() {
  return {
    signUp: vi.fn(),
    signInWithPassword: vi.fn(),
    sendMagicLink: vi.fn(),
    sendPasswordReset: vi.fn(),
    exchangeCodeForSession: vi.fn(),
    getVerifiedSession: vi.fn((): Promise<VerifiedSession | null> => Promise.resolve(SESSION)),
    getSignUpTimezone: vi.fn(),
    updatePassword: vi.fn(),
    signOut: vi.fn(),
    listTotpFactors: vi.fn((): Promise<unknown> => Promise.resolve([])),
    enrollTotp: vi.fn(),
    verifyTotp: vi.fn(),
    unenrollFactor: vi.fn(),
    refreshSession: vi.fn(),
  };
}

/** Espions d'un faux registre MFA. */
function registrySpies() {
  return {
    registerEnrollment: vi.fn(),
    consumeRecoveryCode: vi.fn(),
    unknownVerifiedFactors: vi.fn((userId: string): Promise<readonly string[] | null> =>
      Promise.resolve([`facteur-de-${userId}`]),
    ),
    remainingRecoveryCodes: vi.fn(),
    claimTotpCode: vi.fn(),
  };
}

/** Vue « table de fonctions » d'un objet, pour comparer les méthodes. */
function methodsOf(value: object): Record<string, unknown> {
  return value as Record<string, unknown>;
}

afterEach(() => {
  mocks.renderTable = null;
  mocks.keys = [];
});

describe('renderScopedAuthProvider', () => {
  it('rend exactement la session et les facteurs du fournisseur réel', async () => {
    // Arrange
    const spies = providerSpies();
    const factors = [{ id: 'f1' }];
    spies.listTotpFactors.mockResolvedValue(factors);
    const scoped = renderScopedAuthProvider(spies as unknown as AuthProvider);

    // Act et Assert
    await expect(scoped.getVerifiedSession()).resolves.toBe(SESSION);
    await expect(scoped.listTotpFactors()).resolves.toBe(factors);
  });

  it('transmet une session absente telle quelle (refus fermé)', async () => {
    // Arrange
    const spies = providerSpies();
    spies.getVerifiedSession.mockResolvedValue(null);

    // Act et Assert
    await expect(
      renderScopedAuthProvider(spies as unknown as AuthProvider).getVerifiedSession(),
    ).resolves.toBeNull();
  });

  it('transmet une lecture en échec sans la masquer', async () => {
    // Arrange
    const spies = providerSpies();
    spies.listTotpFactors.mockRejectedValue(new Error('GoTrue indisponible'));

    // Act et Assert
    await expect(
      renderScopedAuthProvider(spies as unknown as AuthProvider).listTotpFactors(),
    ).rejects.toThrow('GoTrue indisponible');
  });

  it('laisse toutes les autres méthodes du fournisseur intactes, sans mémoïsation', () => {
    // Arrange
    const spies = providerSpies();

    // Act
    const scoped = methodsOf(renderScopedAuthProvider(spies as unknown as AuthProvider));

    // Assert : mêmes fonctions, donc aucune ne passe par memoizeDuringRender.
    const original = methodsOf(spies);
    for (const name of Object.keys(original)) {
      if (SCOPED_PROVIDER_METHODS.has(name)) {
        expect(scoped[name]).not.toBe(original[name]);
      } else {
        expect(scoped[name]).toBe(original[name]);
      }
    }
    expect(Object.keys(scoped).sort()).toEqual(Object.keys(original).sort());
  });

  it('hors rendu, relit la session et les facteurs à chaque appel', async () => {
    // Arrange
    const spies = providerSpies();
    const scoped = renderScopedAuthProvider(spies as unknown as AuthProvider);

    // Act
    await scoped.getVerifiedSession();
    await scoped.getVerifiedSession();
    await scoped.listTotpFactors();
    await scoped.listTotpFactors();

    // Assert
    expect(spies.getVerifiedSession).toHaveBeenCalledTimes(2);
    expect(spies.listTotpFactors).toHaveBeenCalledTimes(2);
  });

  it('pendant un rendu, ne lit la session et les facteurs qu’une fois', async () => {
    // Arrange
    mocks.renderTable = new Map();
    const spies = providerSpies();
    const scoped = renderScopedAuthProvider(spies as unknown as AuthProvider);

    // Act
    await Promise.all([scoped.getVerifiedSession(), scoped.getVerifiedSession()]);
    await Promise.all([scoped.listTotpFactors(), scoped.listTotpFactors()]);

    // Assert
    expect(spies.getVerifiedSession).toHaveBeenCalledTimes(1);
    expect(spies.listTotpFactors).toHaveBeenCalledTimes(1);
  });

  it('pendant un rendu, ne confond pas la session et les facteurs (clés distinctes)', async () => {
    // Arrange
    mocks.renderTable = new Map();
    const scoped = renderScopedAuthProvider(providerSpies() as unknown as AuthProvider);

    // Act
    const session = await scoped.getVerifiedSession();
    const factors = await scoped.listTotpFactors();

    // Assert
    expect(session).toBe(SESSION);
    expect(factors).toEqual([]);
    expect(new Set(mocks.keys).size).toBe(2);
  });
});

describe('renderScopedMfaRegistry', () => {
  it('rend exactement les facteurs inconnus du registre réel, pour le compte demandé', async () => {
    // Arrange
    const spies = registrySpies();

    // Act
    const factors = await renderScopedMfaRegistry(spies).unknownVerifiedFactors('alice');

    // Assert
    expect(factors).toEqual(['facteur-de-alice']);
    expect(spies.unknownVerifiedFactors).toHaveBeenCalledWith('alice');
  });

  it('transmet une lecture impossible (`null`) telle quelle', async () => {
    // Arrange
    const spies = registrySpies();
    spies.unknownVerifiedFactors.mockResolvedValue(null);

    // Act et Assert
    await expect(
      renderScopedMfaRegistry(spies as unknown as MfaRegistry).unknownVerifiedFactors('alice'),
    ).resolves.toBeNull();
  });

  it('pendant un rendu, ne sert jamais la lecture d’un compte à un autre', async () => {
    // Arrange
    mocks.renderTable = new Map();
    const spies = registrySpies();
    const scoped = renderScopedMfaRegistry(spies);

    // Act
    const alice = await scoped.unknownVerifiedFactors('alice');
    const bob = await scoped.unknownVerifiedFactors('bob');
    const aliceAgain = await scoped.unknownVerifiedFactors('alice');

    // Assert : une lecture par compte, chacun reçoit la sienne.
    expect(alice).toEqual(['facteur-de-alice']);
    expect(bob).toEqual(['facteur-de-bob']);
    expect(aliceAgain).toBe(alice);
    expect(spies.unknownVerifiedFactors).toHaveBeenCalledTimes(2);
  });

  it('laisse toutes les autres méthodes du registre intactes, sans mémoïsation', () => {
    // Arrange
    const spies = registrySpies();

    // Act
    const scoped = methodsOf(renderScopedMfaRegistry(spies));

    // Assert
    const original = methodsOf(spies);
    for (const name of Object.keys(original)) {
      if (name === 'unknownVerifiedFactors') {
        expect(scoped[name]).not.toBe(original[name]);
      } else {
        expect(scoped[name]).toBe(original[name]);
      }
    }
    expect(Object.keys(scoped).sort()).toEqual(Object.keys(original).sort());
  });
});
