/**
 * Tests de la préparation d'une vidéo courte dans le navigateur (ADR 0037,
 * D2 et D4), avec un faux Worker et de faux éléments `<video>` et
 * `<canvas>` (aucun navigateur : environnement Node de Vitest).
 *
 * Règles protégées :
 * - un fichier de plus de 50 Mio est refusé AVANT toute lecture de son
 *   contenu (ni `slice`, ni `arrayBuffer`) ;
 * - le format est reconnu à la signature binaire des premiers octets
 *   seulement, jamais au nom ni au type annoncé ;
 * - chaque réponse du Worker est traduite en un motif de la liste fermée ;
 *   une panne du Worker est un refus fermé (`malformed`) ;
 * - les octets sont TRANSFÉRÉS au Worker (aucune copie de plus) ;
 * - la miniature est tirée de la vidéo nettoyée renvoyée par le Worker,
 *   réduite à 480 px, encodée en JPEG ; toute lecture impossible (erreur,
 *   délai de 15 s, dimensions nulles, canevas indisponible, encodage raté)
 *   donne `undecodable` ;
 * - l'URL `blob:` de la vidéo est révoquée dans tous les cas, succès compris.
 */
import { MAX_MEDIA_BYTES, MAX_VIDEO_MEDIA_BYTES, VIDEO_SIGNATURE_BYTES } from '@lueur/core';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { VideoWorkerResponse } from '../video-preparation.worker';
import {
  isVideoFile,
  looksLikeVideo,
  prepareVideoFile,
  VIDEO_BLOB_TYPE,
  VideoPreparationError,
  type VideoPreparationRejection,
} from './video-processing';

// ---------------------------------------------------------------------------
// Données de test
// ---------------------------------------------------------------------------

/**
 * En-tête `ftyp` minimal d'un MP4 (marque `isom`), complété à `length`
 * octets.
 */
function mp4Bytes(length = 64, brand = 'isom'): Uint8Array {
  const bytes = new Uint8Array(length);
  bytes.set([0, 0, 0, 0x18], 0);
  bytes.set(new TextEncoder().encode(`ftyp${brand}`), 4);
  return bytes;
}

/** Octets d'un JPEG (signature SOI), qui ne sont pas une vidéo. */
function jpegBytes(length = 64): Uint8Array {
  const bytes = new Uint8Array(length);
  bytes.set([0xff, 0xd8, 0xff, 0xe0], 0);
  return bytes;
}

/**
 * Vidéo « nettoyée » renvoyée par le faux Worker : recréée à chaque test,
 * car un échec de la miniature l'efface. De taille et de contenu différents
 * du fichier choisi (256 octets, zéros après l'en-tête), pour prouver que le
 * fichier rendu est bien celui du Worker (relecture de l'interface, N4).
 */
let cleanedVideo: Uint8Array;

/** Octets du JPEG produit par le faux canevas. */
const THUMBNAIL_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xdb, 1, 2, 3]);

// ---------------------------------------------------------------------------
// Faux Worker
// ---------------------------------------------------------------------------

/** Comportement du faux Worker pour le test en cours. */
type WorkerBehaviour =
  | { readonly kind: 'reply'; readonly response: VideoWorkerResponse }
  /** `onerror` : le script du Worker a planté. */
  | { readonly kind: 'error' }
  /** `onmessageerror` : la réponse n'a pas pu être désérialisée. */
  | { readonly kind: 'messageerror' }
  /** Erreur, puis une réponse « prête » tardive (deux issues concurrentes). */
  | { readonly kind: 'error-then-reply'; readonly response: VideoWorkerResponse }
  /** Aucune réponse (Worker bloqué). */
  | { readonly kind: 'silent' };

/** Faux Worker : enregistre ce qu'il reçoit, répond de façon asynchrone. */
class FakeWorker {
  public static behaviour: WorkerBehaviour = { kind: 'silent' };
  public static instances: FakeWorker[] = [];

  public onmessage: ((event: { data: VideoWorkerResponse }) => void) | null = null;
  public onerror: ((event: unknown) => void) | null = null;
  public onmessageerror: ((event: unknown) => void) | null = null;
  public readonly posted: { data: unknown; transfer: unknown[] }[] = [];
  public readonly terminate = vi.fn();

  public constructor(
    public readonly url: URL,
    public readonly options: unknown,
  ) {
    FakeWorker.instances.push(this);
  }

  public postMessage(data: unknown, transfer: unknown[]): void {
    this.posted.push({ data, transfer });
    const behaviour = FakeWorker.behaviour;
    queueMicrotask(() => {
      switch (behaviour.kind) {
        case 'error':
          this.onerror?.({ message: 'boom' });
          break;
        case 'messageerror':
          this.onmessageerror?.({});
          break;
        case 'error-then-reply':
          this.onerror?.({ message: 'boom' });
          this.onmessage?.({ data: behaviour.response });
          break;
        case 'reply':
          this.onmessage?.({ data: behaviour.response });
          break;
        case 'silent':
          break;
      }
    });
  }
}

// ---------------------------------------------------------------------------
// Faux <video> et <canvas>
// ---------------------------------------------------------------------------

/** Ce que fait le faux lecteur quand on lui donne une source ou un instant. */
interface VideoBehaviour {
  /** Réaction à `src` : métadonnées, erreur, ou rien (délai). */
  onSrc: 'loadedmetadata' | 'error' | 'nothing';
  /** Réaction à `currentTime` : image prête, erreur, ou rien. */
  onSeek: 'seeked' | 'error' | 'nothing';
  videoWidth: number;
  videoHeight: number;
  duration: number;
}

/** Faux `<video>` : un EventTarget qui réagit à `src` et `currentTime`. */
class FakeVideo extends EventTarget {
  public muted = false;
  public playsInline = false;
  public preload = '';
  public videoWidth: number;
  public videoHeight: number;
  public duration: number;
  public readonly seekTimes: number[] = [];
  public readonly removeAttribute = vi.fn();
  public readonly load = vi.fn();
  private source = '';

  public constructor(private readonly behaviour: VideoBehaviour) {
    super();
    this.videoWidth = behaviour.videoWidth;
    this.videoHeight = behaviour.videoHeight;
    this.duration = behaviour.duration;
  }

  public get src(): string {
    return this.source;
  }

  public set src(value: string) {
    this.source = value;
    const reaction = this.behaviour.onSrc;
    if (reaction !== 'nothing') {
      queueMicrotask(() => this.dispatchEvent(new Event(reaction)));
    }
  }

  public get currentTime(): number {
    return this.seekTimes.at(-1) ?? 0;
  }

  public set currentTime(value: number) {
    this.seekTimes.push(value);
    const reaction = this.behaviour.onSeek;
    if (reaction !== 'nothing') {
      queueMicrotask(() => this.dispatchEvent(new Event(reaction)));
    }
  }
}

/** Faux `<canvas>` : contexte 2D factice, `toBlob` configurable. */
class FakeCanvas {
  public width = 0;
  public height = 0;
  public readonly drawImage = vi.fn();
  public readonly drawnSizes: { width: number; height: number }[] = [];

  public constructor(
    private readonly hasContext: boolean,
    private readonly blob: () => Blob | null,
  ) {}

  public getContext(kind: string): unknown {
    expect(kind).toBe('2d');
    if (!this.hasContext) {
      return null;
    }
    return {
      drawImage: (...args: unknown[]) => {
        this.drawnSizes.push({ width: this.width, height: this.height });
        this.drawImage(...args);
      },
    };
  }

  public toBlob(callback: (blob: Blob | null) => void, type: string, quality: number): void {
    expect(type).toBe('image/jpeg');
    expect(quality).toBe(0.8);
    callback(this.blob());
  }
}

/** Réglages des faux éléments pour le test en cours. */
let videoBehaviour: VideoBehaviour;
let canvasHasContext: boolean;
let canvasBlob: () => Blob | null;
let videos: FakeVideo[];
let canvases: FakeCanvas[];
let createObjectURL: MockInstance<typeof URL.createObjectURL>;
let revokeObjectURL: MockInstance<typeof URL.revokeObjectURL>;

beforeEach(() => {
  // Arrange commun : Worker qui répond « prête », lecteur qui lit tout.
  FakeWorker.instances = [];
  cleanedVideo = mp4Bytes(128).fill(7, 32);
  FakeWorker.behaviour = {
    kind: 'reply',
    response: { status: 'prepared', bytes: cleanedVideo, durationSeconds: 3 },
  };
  videoBehaviour = {
    onSrc: 'loadedmetadata',
    onSeek: 'seeked',
    videoWidth: 1920,
    videoHeight: 1080,
    duration: 10,
  };
  canvasHasContext = true;
  canvasBlob = () => new Blob([THUMBNAIL_JPEG], { type: 'image/jpeg' });
  videos = [];
  canvases = [];
  vi.stubGlobal('Worker', FakeWorker);
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag === 'video') {
        const video = new FakeVideo(videoBehaviour);
        videos.push(video);
        return video;
      }
      if (tag === 'canvas') {
        const canvas = new FakeCanvas(canvasHasContext, canvasBlob);
        canvases.push(canvas);
        return canvas;
      }
      throw new Error(`Élément inattendu : ${tag}`);
    },
  });
  createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:lueur/fausse-video');
  revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Fichier vidéo MP4 valide (signature reconnue). */
function videoFile(name = 'clip.mp4', type = 'video/mp4'): File {
  return new File([mp4Bytes(256) as Uint8Array<ArrayBuffer>], name, { type });
}

/** Attend le refus de `prepareVideoFile` et renvoie son motif. */
async function rejectionOf(file: Blob): Promise<VideoPreparationRejection> {
  const caught: unknown = await prepareVideoFile(file).then(
    () => null,
    (error: unknown) => error,
  );
  expect(caught).toBeInstanceOf(VideoPreparationError);
  return (caught as VideoPreparationError).reason;
}

// ---------------------------------------------------------------------------
// looksLikeVideo
// ---------------------------------------------------------------------------

describe('looksLikeVideo', () => {
  it.each(['video/mp4', 'video/quicktime', 'video/x-m4v'])(
    'reconnaît un fichier qui se déclare vidéo (%s)',
    (type) => {
      expect(looksLikeVideo(new File([], 'sans-extension', { type }))).toBe(true);
    },
  );

  it.each(['a.mp4', 'a.m4v', 'a.mov', 'A.MP4', 'IMG_0001.MOV', 'x.M4v'])(
    'reconnaît une extension vidéo sans tenir compte de la casse (%s)',
    (name) => {
      expect(looksLikeVideo(new File([], name))).toBe(true);
    },
  );

  it.each([
    ['photo.jpg', 'image/jpeg'],
    ['photo.heic', 'image/heic'],
    ['photo.png', ''],
    ['clip.mp4.jpg', 'image/jpeg'],
    ['mp4', ''],
    ['clip.mpeg', ''],
  ])('ne prend pas une image ou un autre fichier pour une vidéo (%s)', (name, type) => {
    expect(looksLikeVideo(new File([], name, { type }))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// isVideoFile
// ---------------------------------------------------------------------------

describe('isVideoFile', () => {
  it.each(['isom', 'mp42', 'qt  '])(
    'reconnaît la signature d’une vidéo (marque %s)',
    async (brand) => {
      expect(await isVideoFile(new Blob([mp4Bytes(64, brand) as Uint8Array<ArrayBuffer>]))).toBe(
        true,
      );
    },
  );

  it('ignore le nom et le type annoncés : un JPEG nommé .mp4 n’est pas une vidéo', async () => {
    const file = new File([jpegBytes() as Uint8Array<ArrayBuffer>], 'clip.mp4', {
      type: 'video/mp4',
    });
    expect(await isVideoFile(file)).toBe(false);
  });

  it('reconnaît une vidéo nommée .jpg d’après sa seule signature', async () => {
    const file = new File([mp4Bytes() as Uint8Array<ArrayBuffer>], 'photo.jpg', {
      type: 'image/jpeg',
    });
    expect(await isVideoFile(file)).toBe(true);
  });

  it('refuse une image HEIC, conteneur ISO BMFF mais pas une vidéo', async () => {
    expect(await isVideoFile(new Blob([mp4Bytes(64, 'heic') as Uint8Array<ArrayBuffer>]))).toBe(
      false,
    );
  });

  it('refuse un fichier vide ou trop court', async () => {
    expect(await isVideoFile(new Blob([]))).toBe(false);
    expect(await isVideoFile(new Blob([mp4Bytes().slice(0, 11)]))).toBe(false);
  });

  it('ne lit que les premiers octets du fichier', async () => {
    // Arrange
    const file = new Blob([mp4Bytes(4096) as Uint8Array<ArrayBuffer>]);
    const slice = vi.spyOn(file, 'slice');
    const wholeRead = vi.spyOn(file, 'arrayBuffer');

    // Act
    await isVideoFile(file);

    // Assert
    expect(slice).toHaveBeenCalledExactlyOnceWith(0, VIDEO_SIGNATURE_BYTES);
    expect(wholeRead).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// prepareVideoFile : contrôles avant le Worker
// ---------------------------------------------------------------------------

describe('prepareVideoFile, contrôles avant lecture', () => {
  it('refuse un fichier de plus de 50 Mio avant toute lecture de son contenu', async () => {
    // Arrange : un faux fichier dont aucune méthode de lecture ne doit servir.
    const slice = vi.fn();
    const arrayBuffer = vi.fn();
    const file = {
      size: MAX_VIDEO_MEDIA_BYTES + 1,
      type: 'video/mp4',
      slice,
      arrayBuffer,
    } as unknown as Blob;

    // Act
    const reason = await rejectionOf(file);

    // Assert
    expect(reason).toBe('too_large');
    expect(slice).not.toHaveBeenCalled();
    expect(arrayBuffer).not.toHaveBeenCalled();
    expect(FakeWorker.instances).toHaveLength(0);
  });

  it('accepte un fichier d’exactement 50 Mio (limite incluse)', async () => {
    // Arrange : en-tête MP4 valide, taille annoncée au plafond.
    const header = mp4Bytes();
    const file = {
      size: MAX_VIDEO_MEDIA_BYTES,
      slice: () => new Blob([header as Uint8Array<ArrayBuffer>]),
      arrayBuffer: () => Promise.resolve(header.slice().buffer),
    } as unknown as Blob;

    // Act
    const prepared = await prepareVideoFile(file);

    // Assert
    expect(prepared.photo).toBe(cleanedVideo);
  });

  it('refuse un fichier qui n’est pas une vidéo, sans démarrer de Worker', async () => {
    // Arrange : un JPEG qui se présente comme une vidéo.
    const file = new File([jpegBytes() as Uint8Array<ArrayBuffer>], 'clip.mov', {
      type: 'video/quicktime',
    });

    // Act
    const reason = await rejectionOf(file);

    // Assert
    expect(reason).toBe('unsupported');
    expect(FakeWorker.instances).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// prepareVideoFile : Worker
// ---------------------------------------------------------------------------

describe('prepareVideoFile, réponses du Worker', () => {
  it('transfère les octets du fichier au Worker, sans copie', async () => {
    // Act
    await prepareVideoFile(videoFile());

    // Assert
    const [worker] = FakeWorker.instances;
    expect(worker).toBeDefined();
    expect(worker?.options).toEqual({ type: 'module' });
    expect(worker?.url.pathname).toMatch(/video-preparation\.worker\.ts$/u);
    expect(worker?.posted).toHaveLength(1);
    const { data, transfer } = worker?.posted[0] ?? { data: null, transfer: [] };
    const { bytes } = data as { bytes: Uint8Array };
    expect(Object.keys(data as object)).toEqual(['bytes']);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes.length).toBe(256);
    expect(transfer).toEqual([bytes.buffer]);
    expect(transfer[0]).toBe(bytes.buffer);
    expect(worker?.terminate).toHaveBeenCalledOnce();
  });

  it.each([
    ['unsupported_format', 'unsupported'],
    ['too_long', 'too_long'],
    ['malformed', 'malformed'],
    ['too_large', 'too_large'],
  ] as const)('traduit le refus %s du Worker en %s', async (workerReason, expected) => {
    // Arrange
    FakeWorker.behaviour = {
      kind: 'reply',
      response: { status: 'rejected', reason: workerReason },
    };

    // Act
    const reason = await rejectionOf(videoFile());

    // Assert
    expect(reason).toBe(expected);
    expect(videos).toHaveLength(0);
    expect(FakeWorker.instances[0]?.terminate).toHaveBeenCalledOnce();
  });

  it('refuse (malformed) quand le Worker répond « failed »', async () => {
    FakeWorker.behaviour = { kind: 'reply', response: { status: 'failed' } };
    expect(await rejectionOf(videoFile())).toBe('malformed');
    expect(videos).toHaveLength(0);
  });

  it('refuse (malformed) et arrête le Worker quand il plante', async () => {
    // Arrange
    FakeWorker.behaviour = { kind: 'error' };

    // Act
    const reason = await rejectionOf(videoFile());

    // Assert
    expect(reason).toBe('malformed');
    expect(FakeWorker.instances[0]?.terminate).toHaveBeenCalledOnce();
    expect(videos).toHaveLength(0);
  });

  it('refuse (malformed) quand la réponse du Worker est illisible (messageerror)', async () => {
    // Arrange
    FakeWorker.behaviour = { kind: 'messageerror' };

    // Act
    const reason = await rejectionOf(videoFile());

    // Assert
    expect(reason).toBe('malformed');
    expect(FakeWorker.instances[0]?.terminate).toHaveBeenCalled();
    expect(videos).toHaveLength(0);
  });

  it('attend le Worker 30 s au plus, puis l’arrête et refuse (malformed)', async () => {
    // Arrange : un Worker qui ne répond jamais.
    vi.useFakeTimers();
    FakeWorker.behaviour = { kind: 'silent' };
    let settled: VideoPreparationRejection | 'pending' = 'pending';
    const pending = prepareVideoFile(videoFile()).catch((error: unknown) => {
      settled = (error as VideoPreparationError).reason;
    });

    // Act + Assert : rien une milliseconde avant le délai…
    await vi.advanceTimersByTimeAsync(29_999);
    expect(settled).toBe('pending');
    expect(FakeWorker.instances[0]?.terminate).not.toHaveBeenCalled();
    // … puis refus fermé et Worker arrêté au délai exact.
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(settled).toBe('malformed');
    expect(FakeWorker.instances[0]?.terminate).toHaveBeenCalledOnce();
    expect(videos).toHaveLength(0);
  });

  it('annule le délai du Worker dès sa réponse', async () => {
    // Arrange : Worker qui refuse, pour s'arrêter avant la miniature.
    vi.useFakeTimers();
    FakeWorker.behaviour = { kind: 'reply', response: { status: 'rejected', reason: 'too_long' } };

    // Act
    await rejectionOf(videoFile());

    // Assert : aucun délai de 30 s ne reste armé.
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ne retient qu’une issue : une réponse « prête » après une erreur est ignorée', async () => {
    // Arrange
    vi.useFakeTimers();
    FakeWorker.behaviour = {
      kind: 'error-then-reply',
      response: { status: 'prepared', bytes: cleanedVideo, durationSeconds: 3 },
    };

    // Act
    const reason = await rejectionOf(videoFile());

    // Assert : la première issue (panne) l'emporte, aucune miniature.
    expect(reason).toBe('malformed');
    expect(videos).toHaveLength(0);
    expect(FakeWorker.instances[0]?.terminate).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// prepareVideoFile : miniature
// ---------------------------------------------------------------------------

describe('prepareVideoFile, miniature', () => {
  it('rend EXACTEMENT les octets du Worker, jamais ceux du fichier choisi (N4)', async () => {
    // Arrange : le fichier choisi (256 octets) diffère de la sortie du Worker.
    const source = mp4Bytes(256);
    const file = new File([source.slice()], 'clip.mp4', { type: 'video/mp4' });
    const expected = cleanedVideo.slice();

    // Act
    const prepared = await prepareVideoFile(file);

    // Assert
    expect(prepared.photo).toBe(cleanedVideo);
    expect(prepared.photo).toEqual(expected);
    expect(prepared.photo.length).not.toBe(source.length);
    expect(prepared.photo).not.toEqual(source);
  });

  it.each([
    [
      'le lecteur échoue',
      (): void => {
        videoBehaviour.onSrc = 'error';
      },
    ],
    [
      'les dimensions sont nulles',
      (): void => {
        videoBehaviour.videoWidth = 0;
      },
    ],
    [
      'le canevas n’a pas de contexte',
      (): void => {
        canvasHasContext = false;
      },
    ],
    [
      'l’encodage échoue',
      (): void => {
        canvasBlob = () => null;
      },
    ],
    [
      'la miniature dépasse 25 Mio',
      (): void => {
        canvasBlob = () => new Blob([new Uint8Array(MAX_MEDIA_BYTES + 1)]);
      },
    ],
  ])('efface la vidéo nettoyée quand la miniature échoue (%s)', async (_label, arrange) => {
    // Arrange
    arrange();
    const cleaned = cleanedVideo;

    // Act
    const reason = await rejectionOf(videoFile());

    // Assert
    expect(reason).toBe('undecodable');
    expect(cleaned.every((byte) => byte === 0)).toBe(true);
  });

  it('n’efface pas la vidéo rendue après une préparation réussie', async () => {
    const prepared = await prepareVideoFile(videoFile());
    expect(prepared.photo.some((byte) => byte !== 0)).toBe(true);
  });

  it('rend la vidéo nettoyée du Worker et une miniature JPEG de 480 px au plus', async () => {
    // Act
    const prepared = await prepareVideoFile(videoFile());

    // Assert : fichier principal = sortie du Worker, jamais le fichier choisi.
    expect(prepared.photo).toBe(cleanedVideo);
    expect(prepared.thumbnail).toEqual(THUMBNAIL_JPEG);
    // Le lecteur a reçu la vidéo NETTOYÉE, sous le type vidéo annoncé.
    const blob = createObjectURL.mock.calls[0]?.[0] as Blob;
    expect(blob.type).toBe(VIDEO_BLOB_TYPE);
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(cleanedVideo);
    // Lecteur muet, en ligne, sans son.
    const [video] = videos;
    expect(video?.muted).toBe(true);
    expect(video?.playsInline).toBe(true);
    // Image réduite à 480 px en gardant les proportions, puis canevas vidé.
    const [canvas] = canvases;
    expect(canvas?.drawnSizes).toEqual([{ width: 480, height: 270 }]);
    expect(canvas?.drawImage).toHaveBeenCalledWith(video, 0, 0, 480, 270);
    expect(canvas?.width).toBe(0);
    expect(canvas?.height).toBe(0);
    // URL révoquée, lecteur libéré.
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:lueur/fausse-video');
    expect(video?.removeAttribute).toHaveBeenCalledWith('src');
    expect(video?.load).toHaveBeenCalled();
  });

  it.each([
    [10, 0.5],
    [0.4, 0.2],
    [Number.NaN, 0.001],
    [Number.POSITIVE_INFINITY, 0.001],
    [0, 0.001],
  ])('pour une durée de %s s, cherche l’image à %s s', async (duration, expectedTime) => {
    // Arrange
    videoBehaviour.duration = duration;

    // Act
    await prepareVideoFile(videoFile());

    // Assert
    expect(videos[0]?.seekTimes).toEqual([expectedTime]);
  });

  it('refuse (undecodable) et révoque l’URL si le lecteur échoue au chargement', async () => {
    videoBehaviour.onSrc = 'error';
    expect(await rejectionOf(videoFile())).toBe('undecodable');
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:lueur/fausse-video');
    expect(canvases).toHaveLength(0);
  });

  it('refuse (undecodable) et révoque l’URL si la recherche de l’image échoue', async () => {
    videoBehaviour.onSeek = 'error';
    expect(await rejectionOf(videoFile())).toBe('undecodable');
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:lueur/fausse-video');
  });

  it.each([
    [0, 1080],
    [1920, 0],
  ])('refuse (undecodable) une vidéo sans image décodable (%s × %s)', async (width, height) => {
    // Arrange : métadonnées lues, mais aucune image (HEVC hors Safari).
    videoBehaviour.videoWidth = width;
    videoBehaviour.videoHeight = height;

    // Act
    const reason = await rejectionOf(videoFile());

    // Assert
    expect(reason).toBe('undecodable');
    expect(videos[0]?.seekTimes).toEqual([]);
    expect(revokeObjectURL).toHaveBeenCalledOnce();
  });

  it('attend les métadonnées 15 s au plus, puis refuse (undecodable)', async () => {
    // Arrange : le lecteur ne répond jamais.
    vi.useFakeTimers();
    videoBehaviour.onSrc = 'nothing';
    let settled: VideoPreparationRejection | 'pending' = 'pending';
    const pending = prepareVideoFile(videoFile()).catch((error: unknown) => {
      settled = (error as VideoPreparationError).reason;
    });

    // Act + Assert : rien une milliseconde avant le délai…
    await vi.advanceTimersByTimeAsync(14_999);
    expect(settled).toBe('pending');
    expect(revokeObjectURL).not.toHaveBeenCalled();
    // … refus au délai exact.
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(settled).toBe('undecodable');
    expect(revokeObjectURL).toHaveBeenCalledOnce();
  });

  it('attend l’image cherchée 15 s au plus, puis refuse (undecodable)', async () => {
    // Arrange
    vi.useFakeTimers();
    videoBehaviour.onSeek = 'nothing';
    const pending = prepareVideoFile(videoFile()).then(
      () => 'resolved',
      (error: unknown) => (error as VideoPreparationError).reason,
    );

    // Act
    await vi.advanceTimersByTimeAsync(15_000);

    // Assert
    expect(await pending).toBe('undecodable');
    expect(revokeObjectURL).toHaveBeenCalledOnce();
  });

  it('ne laisse aucun délai actif après une lecture réussie', async () => {
    // Arrange
    vi.useFakeTimers();

    // Act
    await prepareVideoFile(videoFile());

    // Assert : les délais de 15 s sont annulés dès l'évènement reçu.
    expect(vi.getTimerCount()).toBe(0);
  });

  it('refuse (undecodable) si le canevas n’a pas de contexte 2D', async () => {
    canvasHasContext = false;
    expect(await rejectionOf(videoFile())).toBe('undecodable');
    expect(revokeObjectURL).toHaveBeenCalledOnce();
  });

  it('refuse (undecodable) si l’encodage JPEG échoue', async () => {
    canvasBlob = () => null;
    expect(await rejectionOf(videoFile())).toBe('undecodable');
    expect(revokeObjectURL).toHaveBeenCalledOnce();
  });

  it('refuse (undecodable) une miniature de plus de 25 Mio', async () => {
    // Arrange : un encodeur aberrant.
    canvasBlob = () => new Blob([new Uint8Array(MAX_MEDIA_BYTES + 1)]);

    // Act + Assert
    expect(await rejectionOf(videoFile())).toBe('undecodable');
    expect(revokeObjectURL).toHaveBeenCalledOnce();
  });

  it('accepte une miniature d’exactement 25 Mio (limite incluse)', async () => {
    canvasBlob = () => new Blob([new Uint8Array(MAX_MEDIA_BYTES)]);
    const prepared = await prepareVideoFile(videoFile());
    expect(prepared.thumbnail.length).toBe(MAX_MEDIA_BYTES);
  });
});

describe('VideoPreparationError', () => {
  it('porte un message générique, sans nom ni contenu de fichier', () => {
    const error = new VideoPreparationError('too_long');
    expect(error.name).toBe('VideoPreparationError');
    expect(error.message).toBe('Vidéo refusée.');
    expect(error.reason).toBe('too_long');
  });
});
