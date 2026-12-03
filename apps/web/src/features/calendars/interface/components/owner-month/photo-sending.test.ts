/**
 * Tests de l'envoi d'une photo ou d'une vidéo courte par son propriétaire
 * (étape 5c-2, ADR 0017 ; vidéos : ADR 0037, D4), avec les actions serveur,
 * le coffre de clés, le scellement, la préparation et `fetch` remplacés.
 *
 * Règles protégées :
 * - le type de média est reconnu à la SIGNATURE du fichier (vraie
 *   `isVideoFile`), jamais à son nom ni à son type annoncé ;
 * - une vidéo passe par `prepareVideoFile`, sans retouche, et est scellée
 *   avec `mediaType: 'video'` et EXACTEMENT les octets rendus par la
 *   préparation (relecture de l'interface, N4) ; une photo reste `photo`,
 *   préparée avec les retouches de l'éditeur ;
 * - les octets en clair sont effacés après le scellement ;
 * - un refus de préparation (photo ou vidéo) arrête l'envoi avant tout
 *   appel serveur ;
 * - `photoErrorMessage` traduit chaque refus vidéo par son message, sans
 *   détail technique.
 */
import { NO_EDITS, type PhotoEdits } from '@lueur/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as imageProcessing from '../image-processing';
import { GENERIC_ERROR, KEYS_UNAVAILABLE, VIDEO_REJECTION_MESSAGES } from '../messages';
import type * as videoProcessing from '../video-processing';

const mocks = vi.hoisted(() => ({
  createItemAction: vi.fn(),
  replaceItemAction: vi.fn(),
  confirmItemUploadAction: vi.fn(),
  sealPhoto: vi.fn(),
  preparePhoto: vi.fn(),
  prepareVideoFile: vi.fn(),
  remember: vi.fn(),
  wipe: vi.fn((bytes: Uint8Array) => {
    bytes.fill(0);
  }),
}));

vi.mock('../../item-actions', () => ({
  createItemAction: mocks.createItemAction,
  replaceItemAction: mocks.replaceItemAction,
  confirmItemUploadAction: mocks.confirmItemUploadAction,
}));
vi.mock('../../item-sealing', () => ({ sealPhoto: mocks.sealPhoto }));
vi.mock('../image-processing', async (importOriginal) => ({
  ...(await importOriginal<typeof imageProcessing>()),
  preparePhoto: mocks.preparePhoto,
}));
// `isVideoFile` reste la vraie : la détection à la signature est testée ici.
vi.mock('../video-processing', async (importOriginal) => ({
  ...(await importOriginal<typeof videoProcessing>()),
  prepareVideoFile: mocks.prepareVideoFile,
}));
vi.mock('../owner-keys', () => {
  class OwnerKeysUnavailableError extends Error {}
  return {
    OwnerKeysUnavailableError,
    sharedItemRevisionMemory: () => ({ remember: mocks.remember }),
    withOwnerKeys: (_ownerId: string, operation: (crypto: unknown, keys: unknown) => unknown) =>
      Promise.resolve(
        operation(
          {
            randomBytes: (length: number) => new Uint8Array(length).fill(1),
            wipe: mocks.wipe,
          },
          { owner: 'clés factices' },
        ),
      ),
  };
});

const { photoErrorMessage, sendPhoto } = await import('./photo-sending');
const { PhotoPreparationError } = await import('../image-processing');
const { VideoPreparationError } = await import('../video-processing');
const { OwnerKeysUnavailableError } = await import('../owner-keys');

/** Compte et calendrier de test. */
const OWNER_ID = '01890000-0000-7000-8000-000000000001';
const CALENDAR_ID = '01890000-0000-7000-8000-000000000002';
const REVEAL_LOCAL = '2026-12-24T08:00:00';

/** Fichier dont le contenu commence par une signature MP4 (`ftypisom`). */
function mp4File(name: string, type: string): File {
  const bytes = new Uint8Array(64);
  bytes.set([0, 0, 0, 0x18], 0);
  bytes.set(new TextEncoder().encode('ftypisom'), 4);
  return new File([bytes], name, { type });
}

/** Fichier dont le contenu commence par une signature JPEG. */
function jpegFile(name: string, type: string): File {
  const bytes = new Uint8Array(64);
  bytes.set([0xff, 0xd8, 0xff, 0xe0], 0);
  return new File([bytes], name, { type });
}

/** Contexte d'envoi avec un destinataire scellable. */
const context = {
  ownerId: OWNER_ID,
  calendarId: CALENDAR_ID,
  sealRecipients: () => [{ memberId: 'destinataire' }] as never,
};

/** Octets rendus par la préparation (vidéo ou photo) du test en cours. */
let preparedMain: Uint8Array;
let preparedThumb: Uint8Array;
/** Copies, pour comparer après effacement. */
let preparedMainCopy: Uint8Array;
let fetchMock: ReturnType<typeof vi.fn>;
/** Copie des octets vus par `sealPhoto` au moment du scellement. */
let seenBySeal: Uint8Array | null;

beforeEach(() => {
  // Arrange commun : préparation, scellement, serveur et dépôt réussis.
  preparedMain = new Uint8Array([11, 22, 33, 44]);
  preparedThumb = new Uint8Array([55, 66]);
  preparedMainCopy = preparedMain.slice();
  seenBySeal = null;
  mocks.prepareVideoFile.mockResolvedValue({ photo: preparedMain, thumbnail: preparedThumb });
  mocks.preparePhoto.mockResolvedValue({ photo: preparedMain, thumbnail: preparedThumb });
  mocks.sealPhoto.mockImplementation((_crypto, input: { mediaType: string; photo: Uint8Array }) => {
    // Le scellement voit les octets AVANT leur effacement : copie.
    seenBySeal = input.photo.slice();
    return {
      photoEnvelope: new Uint8Array([1]),
      thumbnailEnvelope: new Uint8Array([2]),
      media: {
        mediaType: input.mediaType,
        photoHash: 'h1',
        thumbnailHash: 'h2',
        photoSize: 1,
        thumbnailSize: 1,
        grants: [],
      },
    };
  });
  mocks.createItemAction.mockResolvedValue({ status: 'ok' });
  mocks.replaceItemAction.mockResolvedValue({ status: 'ok' });
  mocks.confirmItemUploadAction.mockResolvedValue({ status: 'ok' });
  fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

/** Entrée reçue par `sealPhoto` au premier appel. */
function sealInput(): { mediaType: string; photo: Uint8Array; thumbnail: Uint8Array } {
  const call = mocks.sealPhoto.mock.calls[0];
  if (call === undefined) {
    throw new Error('sealPhoto non appelé.');
  }
  return call[1] as { mediaType: string; photo: Uint8Array; thumbnail: Uint8Array };
}

describe('sendPhoto, vidéo courte (ADR 0037, D4)', () => {
  it('scelle une vidéo reconnue à sa signature avec mediaType video et les octets préparés', async () => {
    // Arrange : un nom et un type d'image, mais une signature MP4.
    const file = mp4File('souvenir.jpg', 'image/jpeg');
    const edits: PhotoEdits = { ...NO_EDITS, turns: 1 };

    // Act
    const outcome = await sendPhoto(
      context,
      file,
      { kind: 'create', revealLocal: REVEAL_LOCAL },
      edits,
    );

    // Assert : préparation vidéo, jamais la préparation photo ni les retouches.
    expect(outcome).toEqual({ status: 'ok' });
    expect(mocks.prepareVideoFile).toHaveBeenCalledExactlyOnceWith(file);
    expect(mocks.preparePhoto).not.toHaveBeenCalled();
    // Scellement : type vidéo, EXACTEMENT les octets rendus par prepareVideoFile.
    const input = sealInput();
    expect(input.mediaType).toBe('video');
    expect(input.photo).toBe(preparedMain);
    expect(input.thumbnail).toBe(preparedThumb);
    expect(seenBySeal).toEqual(preparedMainCopy);
    // Création côté serveur avec le type signé.
    expect(mocks.createItemAction).toHaveBeenCalledWith(
      expect.objectContaining({
        calendarId: CALENDAR_ID,
        revealLocal: REVEAL_LOCAL,
        mediaType: 'video',
      }),
    );
  });

  it('efface la vidéo et sa miniature en clair après le scellement', async () => {
    // Act
    await sendPhoto(context, mp4File('clip.mp4', 'video/mp4'), {
      kind: 'create',
      revealLocal: REVEAL_LOCAL,
    });

    // Assert
    expect(mocks.wipe).toHaveBeenCalledWith(preparedMain);
    expect(mocks.wipe).toHaveBeenCalledWith(preparedThumb);
    expect([...preparedMain]).toEqual([0, 0, 0, 0]);
    expect([...preparedThumb]).toEqual([0, 0]);
  });

  it('efface la vidéo en clair même si le scellement échoue', async () => {
    // Arrange
    mocks.sealPhoto.mockImplementation(() => {
      throw new Error('scellement impossible');
    });

    // Act
    const caught: unknown = await sendPhoto(context, mp4File('clip.mp4', 'video/mp4'), {
      kind: 'create',
      revealLocal: REVEAL_LOCAL,
    }).catch((error: unknown) => error);

    // Assert
    expect(caught).toBeInstanceOf(Error);
    expect([...preparedMain]).toEqual([0, 0, 0, 0]);
    expect([...preparedThumb]).toEqual([0, 0]);
    expect(mocks.createItemAction).not.toHaveBeenCalled();
  });

  it('remplace un item par une vidéo, révision suivante, mediaType video', async () => {
    // Arrange
    const item = {
      id: '01890000-0000-7000-8000-0000000000aa',
      revision: 3,
      revealLocal: REVEAL_LOCAL,
      mediaType: 'photo',
    } as never;

    // Act
    await sendPhoto(context, mp4File('clip.mov', 'video/quicktime'), { kind: 'replace', item });

    // Assert
    expect(sealInput()).toMatchObject({ mediaType: 'video', revision: 4 });
    expect(mocks.replaceItemAction).toHaveBeenCalledWith(
      expect.objectContaining({ revision: 4, mediaType: 'video' }),
    );
  });

  it('arrête l’envoi, sans appel serveur, quand la vidéo est refusée', async () => {
    // Arrange
    mocks.prepareVideoFile.mockRejectedValue(new VideoPreparationError('too_long'));

    // Act
    const caught: unknown = await sendPhoto(context, mp4File('clip.mp4', 'video/mp4'), {
      kind: 'create',
      revealLocal: REVEAL_LOCAL,
    }).catch((error: unknown) => error);

    // Assert
    expect(caught).toBeInstanceOf(VideoPreparationError);
    expect(mocks.sealPhoto).not.toHaveBeenCalled();
    expect(mocks.createItemAction).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('sendPhoto, photo', () => {
  it('garde le type photo et applique les retouches, même nommée .mp4', async () => {
    // Arrange : un JPEG qui se présente comme une vidéo.
    const file = jpegFile('clip.mp4', 'video/mp4');
    const edits: PhotoEdits = { ...NO_EDITS, turns: 2, filter: 'none' };

    // Act
    const outcome = await sendPhoto(
      context,
      file,
      { kind: 'create', revealLocal: REVEAL_LOCAL },
      edits,
    );

    // Assert
    expect(outcome).toEqual({ status: 'ok' });
    expect(mocks.preparePhoto).toHaveBeenCalledExactlyOnceWith(file, edits);
    expect(mocks.prepareVideoFile).not.toHaveBeenCalled();
    expect(sealInput().mediaType).toBe('photo');
    expect(mocks.createItemAction).toHaveBeenCalledWith(
      expect.objectContaining({ mediaType: 'photo' }),
    );
  });

  it('applique l’absence de retouche par défaut', async () => {
    await sendPhoto(context, jpegFile('photo.jpg', 'image/jpeg'), {
      kind: 'create',
      revealLocal: REVEAL_LOCAL,
    });
    expect(mocks.preparePhoto).toHaveBeenCalledWith(expect.any(File), NO_EDITS);
  });

  it('dépose les deux fichiers chiffrés puis confirme l’item', async () => {
    // Act
    await sendPhoto(context, jpegFile('photo.jpg', 'image/jpeg'), {
      kind: 'create',
      revealLocal: REVEAL_LOCAL,
    });

    // Assert
    const urls = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(urls).toHaveLength(2);
    expect(urls[0]).toMatch(/^\/api\/item-media\/[0-9a-f-]{36}\/1\/photo$/u);
    expect(urls[1]).toMatch(/^\/api\/item-media\/[0-9a-f-]{36}\/1\/thumbnail$/u);
    expect(mocks.confirmItemUploadAction).toHaveBeenCalledOnce();
    expect(mocks.remember).toHaveBeenCalledOnce();
  });
});

describe('photoErrorMessage', () => {
  it.each(['too_large', 'too_long', 'unsupported', 'malformed', 'undecodable'] as const)(
    'traduit le refus vidéo %s par son message',
    (reason) => {
      expect(photoErrorMessage(new VideoPreparationError(reason))).toBe(
        VIDEO_REJECTION_MESSAGES[reason],
      );
    },
  );

  it('distingue un refus photo d’un refus vidéo de même motif', () => {
    expect(photoErrorMessage(new PhotoPreparationError('too_large'))).not.toBe(
      photoErrorMessage(new VideoPreparationError('too_large')),
    );
  });

  it('garde les messages du coffre et générique', () => {
    expect(photoErrorMessage(new OwnerKeysUnavailableError())).toBe(KEYS_UNAVAILABLE);
    expect(photoErrorMessage(new Error('détail interne'))).toBe(GENERIC_ERROR);
  });
});
