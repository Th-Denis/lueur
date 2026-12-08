/**
 * Tests unitaires de la mémoire des médias déchiffrés de la visionneuse
 * (ADR 0042, option B).
 *
 * Pourquoi ces tests comptent : chaque entrée est une URL `blob:` qui garde
 * une photo DÉCHIFFRÉE en mémoire, relisible par toute page de la même
 * origine tant qu'elle n'est pas révoquée. On vérifie donc surtout les
 * révocations : à l'éviction (plafond), au remplacement, à la fermeture
 * (`clear`) ; et, à l'inverse, qu'une URL encore affichée (celle qu'on vient
 * d'ajouter, ou la même URL remise) n'est jamais révoquée sous les yeux de
 * l'utilisateur.
 *
 * La révocation est injectée (`revoke`) : aucun `URL.revokeObjectURL` réel.
 */
import { describe, expect, it } from 'vitest';

import { createMediaCache, MAX_CACHED_MEDIA, type CachedMedia } from './media-cache';

/**
 * Média de test : URL factice dérivée de l'item.
 *
 * @param itemId - Item.
 * @param url - URL `blob:` (par défaut dérivée de l'item).
 * @returns Le média.
 */
function media(itemId: string, url = `blob:test/${itemId}`): CachedMedia {
  return { itemId, url, mediaType: 'photo', size: { width: 1200, height: 1600 } };
}

/**
 * Mémoire de test dont les révocations sont relevées.
 *
 * @param max - Plafond (facultatif).
 * @returns La mémoire et la liste des URL révoquées, dans l'ordre.
 */
function trackedCache(max?: number): {
  readonly cache: ReturnType<typeof createMediaCache>;
  readonly revoked: string[];
} {
  const revoked: string[] = [];
  const revoke = (url: string): void => {
    revoked.push(url);
  };
  const cache = max === undefined ? createMediaCache(revoke) : createMediaCache(revoke, max);
  return { cache, revoked };
}

describe('createMediaCache', () => {
  it('rend le média ajouté, et rien pour un item inconnu', () => {
    // Arrange
    const { cache, revoked } = trackedCache();
    const photo = media('a');

    // Act
    cache.put(photo);

    // Assert
    expect(cache.get('a')).toBe(photo);
    expect(cache.get('inconnu')).toBeUndefined();
    expect(cache.size()).toBe(1);
    expect(revoked).toEqual([]);
  });

  it('commence vide', () => {
    // Arrange + Act
    const { cache } = trackedCache();

    // Assert
    expect(cache.size()).toBe(0);
    expect(cache.get('a')).toBeUndefined();
  });

  it('évince la plus anciennement affichée au-delà du plafond, et révoque son URL', () => {
    // Arrange
    const { cache, revoked } = trackedCache(3);
    cache.put(media('a'));
    cache.put(media('b'));
    cache.put(media('c'));

    // Act
    cache.put(media('d'));

    // Assert
    expect(cache.size()).toBe(3);
    expect(cache.get('a')).toBeUndefined();
    expect(revoked).toEqual(['blob:test/a']);
    expect(cache.get('d')).toEqual(media('d'));
  });

  it('get rafraîchit l’ordre : la photo revue n’est pas évincée', () => {
    // Arrange
    const { cache, revoked } = trackedCache(3);
    cache.put(media('a'));
    cache.put(media('b'));
    cache.put(media('c'));

    // Act : « a » est revue, puis une nouvelle photo dépasse le plafond.
    cache.get('a');
    cache.put(media('d'));

    // Assert : c'est « b », désormais la plus ancienne, qui part.
    expect(revoked).toEqual(['blob:test/b']);
    expect(cache.get('a')).toBeDefined();
    expect(cache.get('b')).toBeUndefined();
  });

  it('un get d’item inconnu ne change rien à l’ordre ni au contenu', () => {
    // Arrange
    const { cache, revoked } = trackedCache(2);
    cache.put(media('a'));
    cache.put(media('b'));

    // Act
    cache.get('inconnu');
    cache.put(media('c'));

    // Assert
    expect(revoked).toEqual(['blob:test/a']);
    expect(cache.size()).toBe(2);
  });

  it('ne révoque jamais le média que l’on vient d’ajouter, même au plafond 1', () => {
    // Arrange
    const { cache, revoked } = trackedCache(1);
    cache.put(media('a'));

    // Act
    cache.put(media('b'));

    // Assert
    expect(revoked).toEqual(['blob:test/a']);
    expect(revoked).not.toContain('blob:test/b');
    expect(cache.get('b')).toEqual(media('b'));
    expect(cache.size()).toBe(1);
  });

  it('remplace le média d’un même item et révoque l’ancienne URL', () => {
    // Arrange
    const { cache, revoked } = trackedCache();
    cache.put(media('a', 'blob:test/ancienne'));

    // Act
    cache.put(media('a', 'blob:test/nouvelle'));

    // Assert
    expect(revoked).toEqual(['blob:test/ancienne']);
    expect(cache.get('a')?.url).toBe('blob:test/nouvelle');
    expect(cache.size()).toBe(1);
  });

  it('ne révoque pas une même URL remise pour le même item (encore affichée)', () => {
    // Arrange
    const { cache, revoked } = trackedCache();
    cache.put(media('a'));

    // Act
    cache.put(media('a'));

    // Assert
    expect(revoked).toEqual([]);
    expect(cache.get('a')?.url).toBe('blob:test/a');
  });

  it('le remplacement d’un item le rend le plus récent', () => {
    // Arrange
    const { cache, revoked } = trackedCache(2);
    cache.put(media('a'));
    cache.put(media('b'));

    // Act : « a » est remplacée (même URL), puis « c » dépasse le plafond.
    cache.put(media('a'));
    cache.put(media('c'));

    // Assert
    expect(revoked).toEqual(['blob:test/b']);
    expect(cache.get('a')).toBeDefined();
  });

  it('clear révoque toutes les URL et vide la mémoire', () => {
    // Arrange
    const { cache, revoked } = trackedCache();
    cache.put(media('a'));
    cache.put(media('b'));
    cache.put(media('c'));

    // Act
    cache.clear();

    // Assert
    expect([...revoked].sort()).toEqual(['blob:test/a', 'blob:test/b', 'blob:test/c']);
    expect(cache.size()).toBe(0);
    expect(cache.get('a')).toBeUndefined();
  });

  it('clear sur une mémoire vide ne révoque rien, et un second clear non plus', () => {
    // Arrange
    const { cache, revoked } = trackedCache();
    cache.put(media('a'));

    // Act
    cache.clear();
    cache.clear();

    // Assert : chaque URL n'est révoquée qu'une fois.
    expect(revoked).toEqual(['blob:test/a']);
  });

  it.each([0, -3, 0.5, Number.NEGATIVE_INFINITY])('ramène un plafond invalide (%s) à 1', (max) => {
    // Arrange
    const { cache, revoked } = trackedCache(max);

    // Act
    cache.put(media('a'));
    cache.put(media('b'));

    // Assert
    expect(cache.size()).toBe(1);
    expect(cache.get('b')).toBeDefined();
    expect(revoked).toEqual(['blob:test/a']);
  });

  it('arrondit un plafond fractionnaire vers le bas', () => {
    // Arrange
    const { cache, revoked } = trackedCache(2.9);

    // Act
    cache.put(media('a'));
    cache.put(media('b'));
    cache.put(media('c'));

    // Assert
    expect(cache.size()).toBe(2);
    expect(revoked).toEqual(['blob:test/a']);
  });

  it('garde par défaut MAX_CACHED_MEDIA médias, pas un de plus', () => {
    // Arrange
    const { cache, revoked } = trackedCache();
    for (let index = 0; index < MAX_CACHED_MEDIA; index += 1) {
      cache.put(media(`item-${String(index)}`));
    }
    expect(cache.size()).toBe(MAX_CACHED_MEDIA);
    expect(revoked).toEqual([]);

    // Act
    cache.put(media('de-trop'));

    // Assert
    expect(cache.size()).toBe(MAX_CACHED_MEDIA);
    expect(revoked).toEqual(['blob:test/item-0']);
  });

  it('MAX_CACHED_MEDIA reste un petit plafond strictement positif', () => {
    // Pourquoi : chaque image déchiffrée pèse plusieurs mégaoctets ; un
    // plafond relevé par mégarde ferait grossir la mémoire d'un téléphone.
    expect(Number.isInteger(MAX_CACHED_MEDIA)).toBe(true);
    expect(MAX_CACHED_MEDIA).toBeGreaterThanOrEqual(1);
    expect(MAX_CACHED_MEDIA).toBe(8);
  });
});
