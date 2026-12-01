/**
 * Tests de `leaveCopiedSessionAction` (ADR 0031, relecture N6) : seuls les
 * cookies de session sont expirés (jamais le cookie d'appareil), sans appel
 * à Supabase, puis renvoi vers « /connexion » avec l'avis ; sans session,
 * même renvoi, sans erreur.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const cookieStore = vi.hoisted(() => ({
  current: [] as { name: string; value: string }[],
  set: vi.fn(),
}));

vi.mock('next/headers', () => ({
  cookies: () =>
    Promise.resolve({
      getAll: () => cookieStore.current,
      set: cookieStore.set,
    }),
  headers: () => Promise.resolve(new Headers()),
}));

vi.mock('next/navigation', () => ({
  redirect: (target: string) => {
    throw new Error(`REDIRECT ${target}`);
  },
}));

/** Action testée, importée une fois (module lourd : tout le câblage d'auth). */
let leaveCopiedSessionAction: () => Promise<void>;

describe('leaveCopiedSessionAction', () => {
  // Import hors du délai des tests : sous charge, le premier chargement du
  // module peut dépasser 5 s sans que l'action soit en cause.
  beforeAll(async () => {
    ({ leaveCopiedSessionAction } = await import('./actions'));
  }, 60_000);

  beforeEach(() => {
    cookieStore.set.mockClear();
  });

  it('expire les seuls cookies de session, garde le cookie d’appareil, puis renvoie avec l’avis', async () => {
    // Arrange : session découpée en morceaux, cookie d'appareil, autre cookie.
    cookieStore.current = [
      { name: '__Host-lueur-session.0', value: 'a' },
      { name: '__Host-lueur-session.1', value: 'b' },
      { name: '__Host-lueur-device', value: 'jeton' },
      { name: 'autre', value: 'x' },
    ];

    // Act + Assert : renvoi fixe.
    await expect(leaveCopiedSessionAction()).rejects.toThrow(
      'REDIRECT /connexion?app=nouvel-appareil',
    );

    // Assert : exactement les deux morceaux de session, expirés avec les
    // attributs du préfixe __Host-.
    expect(cookieStore.set.mock.calls.map(([name]) => name as string)).toEqual([
      '__Host-lueur-session.0',
      '__Host-lueur-session.1',
    ]);
    for (const [, value, options] of cookieStore.set.mock.calls) {
      expect(value).toBe('');
      expect(options).toMatchObject({ maxAge: 0, path: '/', secure: true, httpOnly: true });
    }
  });

  it('sans session, renvoie quand même vers la connexion, sans rien effacer', async () => {
    cookieStore.current = [{ name: '__Host-lueur-device', value: 'jeton' }];

    await expect(leaveCopiedSessionAction()).rejects.toThrow(
      'REDIRECT /connexion?app=nouvel-appareil',
    );
    expect(cookieStore.set).not.toHaveBeenCalled();
  });
});
