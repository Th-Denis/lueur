/**
 * Tests de `startEarly` (ADR 0034).
 *
 * Règles protégées :
 * - la page attend EXACTEMENT la lecture lancée (même promesse, même
 *   valeur ou même erreur) : l'erreur d'une lecture n'est jamais avalée ;
 * - si la garde redirige avant que la lecture soit attendue, son rejet ne
 *   devient pas un « rejet non géré » (qui ferait tomber ou polluerait les
 *   journaux du serveur).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { startEarly } from './start-early';

/** Rejets non gérés observés pendant le test. */
let unhandled: unknown[] = [];

/** Écouteur `unhandledRejection` installé pour chaque test. */
const onUnhandled = (reason: unknown): void => {
  unhandled.push(reason);
};

/**
 * Laisse Node signaler les rejets non gérés : l'événement est émis après la
 * file des microtâches, au plus tard au tour suivant de la boucle.
 */
async function flushRejectionTracking(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

beforeEach(() => {
  unhandled = [];
  process.on('unhandledRejection', onUnhandled);
});

afterEach(() => {
  process.off('unhandledRejection', onUnhandled);
});

describe('startEarly', () => {
  it('rend la même promesse, et donc la même valeur', async () => {
    // Arrange
    const pending = Promise.resolve('données');

    // Act
    const started = startEarly(pending);

    // Assert
    expect(started).toBe(pending);
    await expect(started).resolves.toBe('données');
  });

  it('ne masque pas l’erreur de la lecture quand la page l’attend', async () => {
    // Arrange
    const started = startEarly(Promise.reject(new Error('lecture impossible')));

    // Act et Assert
    await expect(started).rejects.toThrow('lecture impossible');
  });

  it('ne produit aucun rejet non géré si la promesse n’est jamais attendue (garde qui redirige)', async () => {
    // Arrange et Act : la lecture échoue, la page ne l'attend jamais.
    void startEarly(Promise.reject(new Error('lecture impossible')));
    await flushRejectionTracking();

    // Assert
    expect(unhandled).toEqual([]);
  });

  it('témoin : sans startEarly, le même rejet est bien signalé comme non géré', async () => {
    // Garantit que l'écouteur détecte réellement ce cas (sinon le test
    // précédent passerait même si startEarly ne faisait rien).
    void Promise.reject(new Error('témoin'));
    await flushRejectionTracking();

    expect(unhandled).toHaveLength(1);
  });
});
