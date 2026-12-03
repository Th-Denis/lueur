/**
 * Tests du chargement d'une photo ou d'une vidéo courte dans le navigateur
 * (étape 7a, ADR 0019 ; vidéos : ADR 0037), avec le téléchargement,
 * l'ouverture et le coffre remplacés.
 *
 * Règles protégées :
 * - le type de la `Blob` vient du type de média SIGNÉ de l'item : `video/mp4`
 *   pour le fichier principal d'un item vidéo, `image/jpeg` pour sa
 *   miniature et pour tout fichier d'un item photo ;
 * - les octets déchiffrés sont effacés une fois copiés dans la `Blob` ;
 * - le plancher de révision ne monte qu'après une ouverture réussie ;
 * - un refus de téléchargement, d'ouverture ou du coffre est rendu fermé.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { OpenableItem } from '../media-opening';

const mocks = vi.hoisted(() => ({
  fetchEnvelope: vi.fn(),
  openMedia: vi.fn(),
  withOwnerKeys: vi.fn(),
  get: vi.fn(() => 0),
  remember: vi.fn(),
}));

vi.mock('../envelope-fetch', () => ({ fetchEnvelope: mocks.fetchEnvelope }));
vi.mock('../media-opening', () => ({ openMedia: mocks.openMedia }));
vi.mock('./owner-keys', () => ({
  withOwnerKeys: mocks.withOwnerKeys,
  sharedItemRevisionMemory: () => ({ get: mocks.get, remember: mocks.remember }),
}));

const { loadMedia } = await import('./media-loader');

/** Compte qui ouvre. */
const USER_ID = '01890000-0000-7000-8000-000000000001';

/** Item ouvrable de test, du type demandé. */
function item(mediaType: 'photo' | 'video'): OpenableItem {
  return {
    id: '01890000-0000-7000-8000-0000000000aa',
    calendarId: '01890000-0000-7000-8000-000000000002',
    senderId: '01890000-0000-7000-8000-000000000003',
    revision: 2,
    revealLocal: '2026-12-24T08:00:00',
    mediaType,
    photoHash: 'h1',
    thumbnailHash: 'h2',
    grant: {} as OpenableItem['grant'],
  };
}

/** Octets « déchiffrés » rendus par le faux `openMedia`. */
let opened: Uint8Array;
let createObjectURL: MockInstance<typeof URL.createObjectURL>;

beforeEach(() => {
  // Arrange commun : téléchargement et ouverture réussis.
  opened = new Uint8Array([1, 2, 3, 4]);
  mocks.fetchEnvelope.mockResolvedValue({ status: 'ok', envelope: new Uint8Array([9]) });
  mocks.openMedia.mockImplementation(() => opened);
  mocks.withOwnerKeys.mockImplementation(
    (_userId: string, operation: (crypto: unknown, keys: unknown) => unknown) =>
      Promise.resolve(operation({}, { signing: { publicKey: new Uint8Array([7]) } })),
  );
  createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:lueur/media');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

/** `Blob` passée à `URL.createObjectURL`. */
function createdBlob(): Blob {
  const blob = createObjectURL.mock.calls[0]?.[0];
  if (!(blob instanceof Blob)) {
    throw new Error('Aucune Blob créée.');
  }
  return blob;
}

describe('loadMedia, type de la Blob', () => {
  it.each([
    ['video', 'photo', 'video/mp4'],
    ['video', 'thumbnail', 'image/jpeg'],
    ['photo', 'photo', 'image/jpeg'],
    ['photo', 'thumbnail', 'image/jpeg'],
  ] as const)('item %s, fichier %s : Blob de type %s', async (mediaType, part, expectedType) => {
    // Act
    const result = await loadMedia(USER_ID, item(mediaType), part, new Uint8Array([5]));

    // Assert
    expect(result).toEqual({ status: 'ok', url: 'blob:lueur/media' });
    expect(mocks.fetchEnvelope).toHaveBeenCalledWith(item(mediaType).id, part);
    const blob = createdBlob();
    expect(blob.type).toBe(expectedType);
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));
  });
});

describe('loadMedia, hygiène et refus', () => {
  it('efface les octets déchiffrés et monte le plancher après une ouverture réussie', async () => {
    // Act
    await loadMedia(USER_ID, item('video'), 'photo', 'self');

    // Assert
    expect([...opened]).toEqual([0, 0, 0, 0]);
    expect(mocks.remember).toHaveBeenCalledExactlyOnceWith(USER_ID, item('video').id, 2);
    // `self` : vérification avec la propre clé de signature du coffre.
    expect(mocks.openMedia).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ senderSigningPublicKey: new Uint8Array([7]), part: 'photo' }),
    );
  });

  it('rend « unreadable » sans Blob ni plancher quand l’ouverture échoue', async () => {
    mocks.openMedia.mockReturnValue(null);
    expect(await loadMedia(USER_ID, item('video'), 'photo', new Uint8Array([5]))).toEqual({
      status: 'unreadable',
    });
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(mocks.remember).not.toHaveBeenCalled();
  });

  it('rend « failed » quand le coffre est indisponible', async () => {
    mocks.withOwnerKeys.mockRejectedValue(new Error('coffre'));
    expect(await loadMedia(USER_ID, item('photo'), 'photo', new Uint8Array([5]))).toEqual({
      status: 'failed',
    });
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it.each(['throttled', 'signed_out', 'failed'] as const)(
    'rend le refus de téléchargement %s sans rien ouvrir',
    async (status) => {
      mocks.fetchEnvelope.mockResolvedValue({ status });
      expect(await loadMedia(USER_ID, item('video'), 'photo', new Uint8Array([5]))).toEqual({
        status,
      });
      expect(mocks.withOwnerKeys).not.toHaveBeenCalled();
    },
  );
});
