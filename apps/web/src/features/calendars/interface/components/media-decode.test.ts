/**
 * Tests unitaires du décodage d'une image déchiffrée avant son animation
 * (ADR 0042).
 *
 * Pourquoi ces tests comptent : `decodeImage` décide si la visionneuse
 * réserve la place de la photo (dimensions posées sur l'`<img>`). Un échec de
 * décodage ne doit JAMAIS empêcher l'affichage (on rend `null`, pas une
 * erreur), et des dimensions nulles ne doivent pas être posées (elles
 * écraseraient l'image). Enfin, l'image de travail doit lâcher l'URL `blob:`
 * déchiffrée après usage, réussi ou non (relecture de sécurité, N5) : seule
 * la vue la garde, et la révoque.
 *
 * Environnement node : pas d'`Image` ; la fabrique d'image est simulée. Comme
 * un vrai `HTMLImageElement`, l'image simulée perd ses dimensions naturelles
 * quand sa source est vidée : un décodage qui lirait les dimensions APRÈS
 * avoir vidé la source rendrait `null`, et le test le verrait.
 */
import { describe, expect, it } from 'vitest';

import { decodeImage, type DecodableImage } from './media-decode';

/** Image simulée : dimensions et issue du décodage choisies par le test. */
interface FakeImage extends DecodableImage {
  /** Sources vues au moment de chaque appel à `decode`. */
  readonly sourcesAtDecode: readonly string[];
}

/**
 * Fabrique une image simulée.
 *
 * @param options - Dimensions naturelles et issue de `decode`.
 * @returns L'image.
 */
function fakeImage(options: {
  readonly width: number;
  readonly height: number;
  readonly fails?: boolean;
}): FakeImage {
  const sourcesAtDecode: string[] = [];
  let source = '';
  return {
    get src() {
      return source;
    },
    set src(value: string) {
      source = value;
    },
    // Sans source, un navigateur rend 0 : même chose ici.
    get naturalWidth() {
      return source === '' ? 0 : options.width;
    },
    get naturalHeight() {
      return source === '' ? 0 : options.height;
    },
    decode: () => {
      sourcesAtDecode.push(source);
      return options.fails === true
        ? Promise.reject(new Error('EncodingError'))
        : Promise.resolve();
    },
    sourcesAtDecode,
  };
}

describe('decodeImage', () => {
  it('décode l’URL donnée et rend les dimensions naturelles', async () => {
    // Arrange
    const image = fakeImage({ width: 1200, height: 1600 });

    // Act
    const size = await decodeImage('blob:test/photo', () => image);

    // Assert : la source valait l'URL au moment du décodage, une seule fois.
    expect(size).toEqual({ width: 1200, height: 1600 });
    expect(image.sourcesAtDecode).toEqual(['blob:test/photo']);
  });

  it('vide la source de l’image de travail après un décodage réussi', async () => {
    // Arrange
    const image = fakeImage({ width: 1200, height: 1600 });

    // Act
    await decodeImage('blob:test/photo', () => image);

    // Assert : l'image de travail ne retient plus l'URL déchiffrée.
    expect(image.src).toBe('');
  });

  it('rend null sans lever d’erreur si le décodage est rejeté, et vide la source', async () => {
    // Arrange
    const image = fakeImage({ width: 1200, height: 1600, fails: true });

    // Act
    const size = await decodeImage('blob:test/corrompue', () => image);

    // Assert
    expect(size).toBeNull();
    expect(image.sourcesAtDecode).toEqual(['blob:test/corrompue']);
    expect(image.src).toBe('');
  });

  it.each([
    { width: 0, height: 0 },
    { width: 0, height: 800 },
    { width: 800, height: 0 },
  ])('rend null pour des dimensions nulles ($width × $height)', async (dimensions) => {
    // Arrange
    const image = fakeImage(dimensions);

    // Act
    const size = await decodeImage('blob:test/vide', () => image);

    // Assert
    expect(size).toBeNull();
    expect(image.src).toBe('');
  });

  it('crée une image neuve à chaque appel', async () => {
    // Arrange
    let created = 0;
    const factory = (): DecodableImage => {
      created += 1;
      return fakeImage({ width: 10, height: 20 });
    };

    // Act
    await decodeImage('blob:test/a', factory);
    await decodeImage('blob:test/b', factory);

    // Assert
    expect(created).toBe(2);
  });
});
