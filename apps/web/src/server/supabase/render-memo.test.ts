/**
 * Tests de `memoizeDuringRender` (ADR 0034).
 *
 * Règle de sécurité protégée : HORS d'un rendu de page serveur (action
 * serveur, route API, proxy), aucune lecture n'est mémorisée. Une action qui
 * change la session (connexion, étape MFA, déconnexion) doit toujours relire
 * l'état réel ; une valeur périmée gardée d'un appel à l'autre ouvrirait une
 * page à une session qui ne devrait plus y accéder.
 *
 * Quel build de React est chargé ? Vitest ne pose PAS la condition d'export
 * `react-server` : `import 'react'` résout `react/index.js`, c'est-à-dire le
 * build « client » (`cjs/react.development.js` sous NODE_ENV=test), dont
 * `cache()` ne mémorise jamais (simple transmission d'appel). Next.js, lui,
 * charge `react.react-server.js` pour les composants serveur et les actions.
 * Les deux builds sont donc testés :
 * 1. le build réellement résolu par Vitest (documenté par une assertion, pour
 *    qu'un changement de résolution fasse échouer le test au lieu de le
 *    rendre silencieusement trompeur) ;
 * 2. le build `react-server` chargé par son chemin, sans requête active
 *    (cas d'une action ou d'une route) : aucune mémoïsation ;
 * 3. le build `react-server` avec un distributeur de cache simulé (cas d'un
 *    rendu Flight) : une lecture par clé et par rendu, jamais partagée entre
 *    deux rendus ni entre deux clés.
 */
import { createRequire } from 'node:module';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type * as RenderMemo from './render-memo';

/** `require` local, pour résoudre et charger les builds de React. */
const localRequire = createRequire(import.meta.url);

/** Dossier du paquet `react` installé. */
const reactDirectory = path.dirname(localRequire.resolve('react/package.json'));

/** Forme minimale du build `react-server` utilisée ici. */
interface ReactServerBuild {
  readonly cache: <F extends (...args: never[]) => unknown>(fn: F) => F;
  readonly __SERVER_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: {
    A: unknown;
  };
}

/** Charge le build `react-server` (celui de Next.js côté serveur). */
function loadReactServerBuild(): ReactServerBuild {
  return localRequire(path.join(reactDirectory, 'react.react-server.js')) as ReactServerBuild;
}

/**
 * Importe `render-memo` avec le build `react-server` à la place de `react`.
 */
async function importWithReactServer(
  build: ReactServerBuild,
): Promise<typeof RenderMemo> {
  vi.resetModules();
  vi.doMock('react', () => build);
  return import('./render-memo');
}

/**
 * Simule le distributeur de cache d'UNE requête de rendu Flight : une table
 * par type de cache, propre à ce rendu.
 */
function simulatedRenderDispatcher(): { getCacheForType: (create: () => unknown) => unknown } {
  const caches = new Map<() => unknown, unknown>();
  return {
    getCacheForType: (create) => {
      if (!caches.has(create)) {
        caches.set(create, create());
      }
      return caches.get(create);
    },
  };
}

afterEach(() => {
  // Aucun distributeur ne doit survivre à un test (build partagé en cache).
  loadReactServerBuild().__SERVER_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE.A = null;
  vi.doUnmock('react');
  vi.resetModules();
});

describe('memoizeDuringRender avec le build de React résolu par Vitest', () => {
  it('charge le build « client » de React, dont cache() ne mémorise rien', () => {
    // Documente la résolution : sans condition `react-server`, c'est index.js.
    expect(localRequire.resolve('react')).toBe(path.join(reactDirectory, 'index.js'));
  });

  it('relance la lecture à chaque appel, même avec la même clé', async () => {
    // Arrange
    const { memoizeDuringRender } = await import('./render-memo');
    const read = vi.fn(() => Promise.resolve('valeur'));

    // Act
    const first = memoizeDuringRender('auth:verified-session', read);
    const second = memoizeDuringRender('auth:verified-session', read);

    // Assert
    expect(read).toHaveBeenCalledTimes(2);
    expect(first).not.toBe(second);
  });
});

describe('memoizeDuringRender avec le build react-server, hors rendu (action, route)', () => {
  it('relance la lecture à chaque appel : aucune valeur périmée après un changement de session', async () => {
    // Arrange : aucune requête de rendu active (distributeur absent).
    const build = loadReactServerBuild();
    build.__SERVER_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE.A = null;
    const { memoizeDuringRender } = await importWithReactServer(build);
    let current: string | null = 'session-avant';
    const read = vi.fn(() => Promise.resolve(current));

    // Act : lecture, puis la session change (déconnexion), puis relecture.
    const before = await memoizeDuringRender('auth:verified-session', read);
    current = null;
    const after = await memoizeDuringRender('auth:verified-session', read);

    // Assert
    expect(read).toHaveBeenCalledTimes(2);
    expect(before).toBe('session-avant');
    expect(after).toBeNull();
  });
});

describe('memoizeDuringRender avec le build react-server, pendant un rendu', () => {
  it('partage la même promesse entre les appelants d’un même rendu', async () => {
    // Arrange
    const build = loadReactServerBuild();
    const { memoizeDuringRender } = await importWithReactServer(build);
    build.__SERVER_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE.A =
      simulatedRenderDispatcher();
    const read = vi.fn(() => Promise.resolve('valeur'));

    // Act
    const first = memoizeDuringRender('auth:verified-session', read);
    const second = memoizeDuringRender('auth:verified-session', read);

    // Assert
    expect(read).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);
  });

  it('ne confond jamais deux clés différentes dans un même rendu', async () => {
    // Arrange
    const build = loadReactServerBuild();
    const { memoizeDuringRender } = await importWithReactServer(build);
    build.__SERVER_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE.A =
      simulatedRenderDispatcher();

    // Act
    const alice = await memoizeDuringRender('account:pseudo:alice', () => Promise.resolve('Alice'));
    const bob = await memoizeDuringRender('account:pseudo:bob', () => Promise.resolve('Bob'));

    // Assert
    expect(alice).toBe('Alice');
    expect(bob).toBe('Bob');
  });

  it('ne partage rien entre deux rendus distincts', async () => {
    // Arrange
    const build = loadReactServerBuild();
    const internals = build.__SERVER_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
    const { memoizeDuringRender } = await importWithReactServer(build);
    const read = vi.fn(() => Promise.resolve('valeur'));

    // Act : deux requêtes de rendu successives.
    internals.A = simulatedRenderDispatcher();
    const first = memoizeDuringRender('auth:verified-session', read);
    internals.A = simulatedRenderDispatcher();
    const second = memoizeDuringRender('auth:verified-session', read);

    // Assert
    expect(read).toHaveBeenCalledTimes(2);
    expect(second).not.toBe(first);
  });

  it('partage aussi une lecture en échec (refus fermé cohérent sur tout le rendu)', async () => {
    // Arrange
    const build = loadReactServerBuild();
    const { memoizeDuringRender } = await importWithReactServer(build);
    build.__SERVER_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE.A =
      simulatedRenderDispatcher();
    const read = vi.fn(() => Promise.reject(new Error('panne')));

    // Act
    const first = memoizeDuringRender('keys:status:alice:s1', read);
    const second = memoizeDuringRender('keys:status:alice:s1', read);

    // Assert
    await expect(first).rejects.toThrow('panne');
    await expect(second).rejects.toThrow('panne');
    expect(read).toHaveBeenCalledTimes(1);
  });
});
