/**
 * Tests unitaires du cache des images sources des vignettes (ADR 0033,
 * suivi N5).
 *
 * Pourquoi ces tests comptent : sans ces garanties, chaque vignette
 * redécode la photo entière à chaque retouche, et plusieurs le font en même
 * temps, au risque de saturer la mémoire d'un téléphone. On vérifie : un
 * seul chargement par fichier, jamais deux chargements en même temps, ordre
 * de la file respecté, échec gardé sans bloquer les fichiers suivants.
 */
import { describe, expect, it } from 'vitest';

import { createThumbSourceCache } from './thumb-source-cache';

/** Chargement contrôlé par le test : il ne finit que sur demande. */
interface PendingLoad {
  readonly file: Blob;
  readonly resolve: (value: string) => void;
  readonly reject: (error: Error) => void;
}

/**
 * Chargeur factice : note chaque appel, compte les chargements simultanés.
 *
 * @returns Le chargeur et ses observations.
 */
function controlledLoader(): {
  readonly load: (file: Blob) => Promise<string>;
  readonly calls: PendingLoad[];
  readonly maxRunning: () => number;
} {
  const calls: PendingLoad[] = [];
  let running = 0;
  let peak = 0;
  const load = (file: Blob): Promise<string> =>
    new Promise<string>((resolve, reject) => {
      running += 1;
      peak = Math.max(peak, running);
      calls.push({
        file,
        resolve: (value) => {
          running -= 1;
          resolve(value);
        },
        reject: (error) => {
          running -= 1;
          reject(error);
        },
      });
    });
  return { load, calls, maxRunning: () => peak };
}

/** Laisse passer les microtâches en attente. */
async function flush(): Promise<void> {
  for (let index = 0; index < 5; index += 1) {
    await Promise.resolve();
  }
}

/**
 * Fichier de test distinct.
 *
 * @param name - Nom du fichier.
 * @returns Le fichier.
 */
function file(name: string): Blob {
  return new Blob([name], { type: 'image/jpeg' });
}

describe('createThumbSourceCache', () => {
  it('ne charge un fichier qu’une fois, quel que soit le nombre d’appels', async () => {
    // Arrange
    const loader = controlledLoader();
    const cache = createThumbSourceCache(loader.load);
    const photo = file('plage');

    // Act
    const first = cache.get(photo);
    const second = cache.get(photo);
    await flush();
    loader.calls[0]?.resolve('réduite');
    const third = cache.get(photo);

    // Assert
    expect(loader.calls).toHaveLength(1);
    expect(second).toBe(first);
    expect(third).toBe(first);
    await expect(first).resolves.toBe('réduite');
  });

  it('ne lance jamais deux chargements en même temps, et respecte l’ordre', async () => {
    // Arrange
    const loader = controlledLoader();
    const cache = createThumbSourceCache(loader.load);
    const photos = ['a', 'b', 'c', 'd', 'e'].map(file);

    // Act
    const results = photos.map((photo) => cache.get(photo));
    for (let index = 0; index < photos.length; index += 1) {
      await flush();
      // Un seul chargement en cours : celui du fichier attendu.
      expect(loader.calls).toHaveLength(index + 1);
      expect(loader.calls[index]?.file).toBe(photos[index]);
      loader.calls[index]?.resolve(`source-${String(index)}`);
    }

    // Assert
    expect(loader.maxRunning()).toBe(1);
    await expect(Promise.all(results)).resolves.toEqual([
      'source-0',
      'source-1',
      'source-2',
      'source-3',
      'source-4',
    ]);
  });

  it('garde l’échec d’un fichier illisible sans bloquer les suivants', async () => {
    // Arrange
    const loader = controlledLoader();
    const cache = createThumbSourceCache(loader.load);
    const broken = file('illisible');
    const fine = file('plage');

    // Act
    const failed = cache.get(broken);
    const next = cache.get(fine);
    await flush();
    loader.calls[0]?.reject(new Error('undecodable'));
    await flush();
    loader.calls[1]?.resolve('réduite');

    // Assert
    await expect(failed).rejects.toThrow('undecodable');
    await expect(next).resolves.toBe('réduite');
    // Redemander le fichier illisible ne relance pas de décodage.
    await expect(cache.get(broken)).rejects.toThrow('undecodable');
    expect(loader.calls).toHaveLength(2);
  });

  it('garde un cache par instance', async () => {
    // Arrange
    const loader = controlledLoader();
    const photo = file('plage');
    const first = createThumbSourceCache(loader.load);
    const second = createThumbSourceCache(loader.load);

    // Act
    void first.get(photo);
    void second.get(photo);
    await flush();

    // Assert
    expect(loader.calls).toHaveLength(2);
  });
});
