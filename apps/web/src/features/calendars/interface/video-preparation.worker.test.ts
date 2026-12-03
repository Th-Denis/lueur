/**
 * Tests du Web Worker de préparation d'une vidéo (ADR 0037, D2 et D4),
 * importé avec un faux `self` (environnement Node de Vitest).
 *
 * Règles protégées :
 * - la demande de la page est validée par Zod (règle 13) : un tableau
 *   d'octets de 50 Mio au plus, sans autre clé ; toute autre forme reçoit
 *   `failed`, sans appeler `prepareVideo` ;
 * - une vidéo prête est renvoyée par TRANSFERT de son tampon ;
 * - un refus de `prepareVideo` est renvoyé tel quel (liste fermée) ;
 * - la source reçue est effacée après préparation (les métadonnées
 *   d'origine ne restent pas en mémoire) ;
 * - une exception inattendue de `prepareVideo` donne un refus fermé
 *   (`rejected`, `malformed`), sans détail (règle 5), et la source est
 *   effacée quand même (`finally`).
 */
import type * as core from '@lueur/core';
import { MAX_VIDEO_MEDIA_BYTES, type PreparedVideo } from '@lueur/core';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { VideoWorkerResponse } from './video-preparation.worker';

const mocks = vi.hoisted(() => ({
  prepareVideo: vi.fn<(source: Uint8Array) => PreparedVideo>(),
}));

vi.mock('@lueur/core', async (importOriginal) => ({
  ...(await importOriginal<typeof core>()),
  prepareVideo: mocks.prepareVideo,
}));

/** Faux contexte global du Worker. */
const fakeSelf: {
  onmessage: ((event: { data: unknown; origin: string }) => void) | null;
  location: { readonly origin: string };
  postMessage: ReturnType<
    typeof vi.fn<(message: VideoWorkerResponse, transfer: unknown[]) => void>
  >;
} = {
  onmessage: null,
  location: { origin: 'https://lueur.test' },
  postMessage: vi.fn(),
};

beforeAll(async () => {
  vi.stubGlobal('self', fakeSelf);
  await import('./video-preparation.worker');
});

beforeEach(() => {
  fakeSelf.postMessage.mockReset();
  mocks.prepareVideo.mockReset();
});

/**
 * Envoie un message au Worker et rend la réponse unique qu'il poste.
 *
 * @param data - Contenu du message.
 * @param origin - Origine de l'événement (vide pour un Worker dédié).
 * @returns La réponse et sa liste de transfert.
 */
function send(data: unknown, origin = ''): { response: VideoWorkerResponse; transfer: unknown[] } {
  expect(fakeSelf.onmessage).toBeTypeOf('function');
  fakeSelf.onmessage?.({ data, origin });
  expect(fakeSelf.postMessage).toHaveBeenCalledOnce();
  const call = fakeSelf.postMessage.mock.calls[0];
  if (call === undefined) {
    throw new Error('Aucune réponse du Worker.');
  }
  const [response, transfer] = call;
  return { response, transfer };
}

describe('video-preparation.worker, validation de la demande', () => {
  it.each([
    ['un tableau ordinaire', { bytes: [1, 2, 3] }],
    ['un ArrayBuffer', { bytes: new ArrayBuffer(8) }],
    ['un Uint16Array', { bytes: new Uint16Array(8) }],
    ['une chaîne', { bytes: 'AAAA' }],
    ['une demande sans octets', {}],
    ['null', null],
    ['un nombre', 42],
  ])('refuse (failed) une demande dont les octets sont %s', (_label, data) => {
    // Act
    const { response, transfer } = send(data);

    // Assert
    expect(response).toEqual({ status: 'failed' });
    expect(transfer).toEqual([]);
    expect(mocks.prepareVideo).not.toHaveBeenCalled();
  });

  it('refuse (failed) une demande avec une clé en plus', () => {
    const { response } = send({ bytes: new Uint8Array(16), format: 'mp4' });
    expect(response).toEqual({ status: 'failed' });
    expect(mocks.prepareVideo).not.toHaveBeenCalled();
  });

  it('refuse (failed) plus de 50 Mio, et accepte 50 Mio exactement', () => {
    // Arrange : prepareVideo répond « refus » pour isoler la validation.
    mocks.prepareVideo.mockReturnValue({ ok: false, reason: 'malformed' });

    // Act + Assert : un octet de trop.
    expect(send({ bytes: new Uint8Array(MAX_VIDEO_MEDIA_BYTES + 1) }).response).toEqual({
      status: 'failed',
    });
    expect(mocks.prepareVideo).not.toHaveBeenCalled();

    // Act + Assert : au plafond, la demande atteint prepareVideo.
    fakeSelf.postMessage.mockReset();
    expect(send({ bytes: new Uint8Array(MAX_VIDEO_MEDIA_BYTES) }).response).toEqual({
      status: 'rejected',
      reason: 'malformed',
    });
    expect(mocks.prepareVideo).toHaveBeenCalledOnce();
  });
});

describe('video-preparation.worker, préparation', () => {
  it('renvoie la vidéo prête en transférant son tampon', () => {
    // Arrange
    const cleaned = new Uint8Array([9, 8, 7, 6]);
    mocks.prepareVideo.mockReturnValue({
      ok: true,
      format: 'mp4',
      durationSeconds: 12.5,
      bytes: cleaned,
    });

    // Act
    const { response, transfer } = send({ bytes: new Uint8Array([1, 2, 3, 4]) });

    // Assert : seuls le statut, les octets et la durée ; pas le format.
    expect(response).toEqual({ status: 'prepared', bytes: cleaned, durationSeconds: 12.5 });
    expect(Object.keys(response).sort()).toEqual(['bytes', 'durationSeconds', 'status']);
    expect(transfer).toHaveLength(1);
    expect(transfer[0]).toBe(cleaned.buffer);
  });

  it.each(['unsupported_format', 'too_large', 'too_long', 'malformed'] as const)(
    'renvoie le refus %s, sans rien transférer',
    (reason) => {
      // Arrange
      mocks.prepareVideo.mockReturnValue({ ok: false, reason });

      // Act
      const { response, transfer } = send({ bytes: new Uint8Array(16) });

      // Assert
      expect(response).toEqual({ status: 'rejected', reason });
      expect(transfer).toEqual([]);
    },
  );

  it('efface la source reçue après une préparation réussie', () => {
    // Arrange : prepareVideo doit voir les octets d'origine.
    const source = new Uint8Array([1, 2, 3, 4, 5]);
    let seenBySource: number[] = [];
    mocks.prepareVideo.mockImplementation((bytes) => {
      seenBySource = [...bytes];
      return { ok: true, format: 'mov', durationSeconds: 1, bytes: new Uint8Array([7]) };
    });

    // Act
    send({ bytes: source });

    // Assert
    expect(seenBySource).toEqual([1, 2, 3, 4, 5]);
    expect([...source]).toEqual([0, 0, 0, 0, 0]);
  });

  it('efface aussi la source reçue après un refus', () => {
    const source = new Uint8Array([1, 2, 3]);
    mocks.prepareVideo.mockReturnValue({ ok: false, reason: 'too_long' });
    send({ bytes: source });
    expect([...source]).toEqual([0, 0, 0]);
  });

  it('refuse (malformed), sans détail, sur une exception inattendue, et efface la source', () => {
    // Arrange
    const source = new Uint8Array([4, 5, 6]);
    mocks.prepareVideo.mockImplementation(() => {
      throw new Error('secret interne : chemin /tmp/clip.mov');
    });

    // Act
    const { response, transfer } = send({ bytes: source });

    // Assert
    expect(response).toEqual({ status: 'rejected', reason: 'malformed' });
    expect([...source]).toEqual([0, 0, 0]);
    expect(JSON.stringify(response)).not.toMatch(/secret|clip/u);
    expect(transfer).toEqual([]);
  });

  it('refuse (unsupported_format) un fichier qui n’est pas une vidéo, avec la vraie préparation', async () => {
    // Arrange : la vraie fonction de @lueur/core.
    const { prepareVideo } = await vi.importActual<typeof core>('@lueur/core');
    mocks.prepareVideo.mockImplementation(prepareVideo);

    // Act
    const { response } = send({
      bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]),
    });

    // Assert
    expect(response).toEqual({ status: 'rejected', reason: 'unsupported_format' });
  });
});

describe('video-preparation.worker, origine du message (CodeQL js/missing-origin-check)', () => {
  it('ignore, sans réponse ni préparation, un message d’une autre origine', () => {
    // Act
    fakeSelf.onmessage?.({ data: { bytes: new Uint8Array(16) }, origin: 'https://evil.test' });

    // Assert
    expect(fakeSelf.postMessage).not.toHaveBeenCalled();
    expect(mocks.prepareVideo).not.toHaveBeenCalled();
  });

  it('traite un message de sa propre origine', () => {
    // Arrange
    mocks.prepareVideo.mockReturnValue({ ok: false, reason: 'too_long' });

    // Act
    const { response } = send({ bytes: new Uint8Array(16) }, 'https://lueur.test');

    // Assert
    expect(response).toEqual({ status: 'rejected', reason: 'too_long' });
  });
});
