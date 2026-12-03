/**
 * Tests du téléchargement d'un fichier chiffré par le navigateur (étape 7a,
 * ADR 0019, D3), avec un `fetch` factice (aucun réseau).
 *
 * Règles protégées :
 * - requête : même origine seulement (`/api/item-reveal/{item}/{part}`),
 *   `credentials: 'same-origin'`, `redirect: 'error'` (une redirection vers
 *   une URL signée ou un autre site est refusée), `cache: 'no-store'` ;
 * - identifiant revalidé : un identifiant non UUID v7 (traversée de chemin,
 *   requête glissée) donne `failed` SANS aucun appel réseau ;
 * - codes : 401 → `signed_out`, 429 → `throttled`, tout le reste (404, 500,
 *   403, 200 sans corps, corps vide) → `failed`, sans distinction entre
 *   « pas encore ouverte », « absente » et une panne ;
 * - lecture bornée EN FLUX, selon le rôle (ADR 0037) : au-delà de 50 Mio +
 *   41 octets pour le fichier principal (photo ou vidéo) et de 25 Mio + 41
 *   pour une miniature (`maxPartEnvelopeBytes`), le flux
 *   est annulé et le résultat est `failed`, même sans `Content-Length` (ou
 *   avec un `Content-Length` mensonger) ; exactement la borne passe ;
 * - erreur réseau ou redirection refusée (rejet de `fetch`) → `failed`.
 */
import { MAX_MEDIA_ENVELOPE_BYTES, MAX_VIDEO_ENVELOPE_BYTES } from '@lueur/core';
import { describe, expect, it, vi } from 'vitest';

import { fetchEnvelope } from './envelope-fetch';

/** Item de test (UUID v7). */
const ITEM_ID = '0190f0f0-0000-7000-8000-0000000000e1';
/** Taille des morceaux des flux de test (1 Mio). */
const CHUNK_BYTES = 1024 * 1024;

/**
 * `fetch` factice qui renvoie toujours la même réponse.
 *
 * @param response - Réponse (ou fabrique) renvoyée.
 * @returns Le double, typé comme `fetch`.
 */
function fakeFetch(response: () => Response) {
  return vi.fn<typeof fetch>(() => Promise.resolve(response()));
}

/**
 * Flux qui livre `total` octets par morceaux, et note s'il a été annulé et
 * combien d'octets il a livrés.
 *
 * @param total - Octets à livrer (`Infinity` : flux sans fin).
 * @returns Le flux et son état.
 */
function countingStream(total: number) {
  const state = { delivered: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const remaining = total - state.delivered;
      if (remaining <= 0) {
        controller.close();
        return;
      }
      const size = Math.min(CHUNK_BYTES, remaining);
      state.delivered += size;
      controller.enqueue(new Uint8Array(size).fill(7));
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { stream, state };
}

describe('fetchEnvelope : requête', () => {
  it.each(['photo', 'thumbnail'] as const)(
    'demande %s à la route de même origine, sans cache, cookies de même origine, redirection refusée',
    async (part) => {
      // Arrange
      const fetchImpl = fakeFetch(() => new Response(new Uint8Array([1, 2, 3])));

      // Act
      await fetchEnvelope(ITEM_ID, part, fetchImpl);

      // Assert
      expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(`/api/item-reveal/${ITEM_ID}/${part}`, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
      });
    },
  );

  it('renvoie les octets reçus tels quels', async () => {
    // Arrange
    const body = Uint8Array.from({ length: 300 }, (_v, index) => index % 256);
    const fetchImpl = fakeFetch(() => new Response(body));

    // Act
    const result = await fetchEnvelope(ITEM_ID, 'photo', fetchImpl);

    // Assert
    expect(result).toEqual({ status: 'ok', envelope: body });
  });

  it.each([
    ['mal formé', 'pas-un-uuid'],
    ['traversée de chemin', '../../auth/v1/user'],
    ['UUID suivi d’un chemin', `${ITEM_ID}/../x`],
    ['UUID suivi d’une requête', `${ITEM_ID}?part=original`],
    ['UUID v4', '5f0c7d1e-2a3b-4c5d-8e9f-0a1b2c3d4e5f'],
    ['majuscules', ITEM_ID.toUpperCase()],
    ['vide', ''],
  ])('refuse un identifiant %s sans aucun appel réseau', async (_label, itemId) => {
    // Arrange
    const fetchImpl = fakeFetch(() => new Response(new Uint8Array([1])));

    // Act
    const result = await fetchEnvelope(itemId, 'photo', fetchImpl);

    // Assert
    expect(result).toEqual({ status: 'failed' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('fetchEnvelope : codes de réponse', () => {
  it.each([
    [401, 'signed_out'],
    [429, 'throttled'],
    [404, 'failed'],
    [403, 'failed'],
    [400, 'failed'],
    [500, 'failed'],
    [503, 'failed'],
    [204, 'failed'],
    [206, 'failed'],
  ] as const)('traduit %i en %s, sans lire le corps', async (status, expected) => {
    // Arrange : un corps est présent ; il doit être abandonné, jamais rendu.
    const { stream, state } = countingStream(CHUNK_BYTES);
    const fetchImpl = fakeFetch(() => new Response(status === 204 ? null : stream, { status }));

    // Act
    const result = await fetchEnvelope(ITEM_ID, 'photo', fetchImpl);

    // Assert
    expect(result).toEqual({ status: expected });
    if (status !== 204) {
      expect(state.cancelled).toBe(true);
    }
  });

  it('refuse une réponse 200 sans corps', async () => {
    // Arrange
    const fetchImpl = fakeFetch(() => new Response(null, { status: 200 }));

    // Act + Assert
    await expect(fetchEnvelope(ITEM_ID, 'photo', fetchImpl)).resolves.toEqual({
      status: 'failed',
    });
  });

  it('refuse une réponse 200 au corps vide', async () => {
    // Arrange
    const fetchImpl = fakeFetch(() => new Response(new Uint8Array(0), { status: 200 }));

    // Act + Assert
    await expect(fetchEnvelope(ITEM_ID, 'photo', fetchImpl)).resolves.toEqual({
      status: 'failed',
    });
  });
});

/**
 * Borne de lecture selon le rôle (ADR 0037) : le fichier principal peut être
 * une vidéo (50 Mio + 41), la miniature reste à 25 Mio + 41. Le type signé
 * est ensuite revérifié par `openItemMedia`.
 */
const BOUNDS = [
  ['photo', MAX_VIDEO_ENVELOPE_BYTES],
  ['thumbnail', MAX_MEDIA_ENVELOPE_BYTES],
] as const;

describe('fetchEnvelope : lecture bornée en flux', () => {
  it('borne le fichier principal au plafond vidéo et la miniature à 25 Mio + 41 octets', () => {
    expect(MAX_VIDEO_ENVELOPE_BYTES).toBe(50 * 1024 * 1024 + 41);
    expect(MAX_MEDIA_ENVELOPE_BYTES).toBe(25 * 1024 * 1024 + 41);
  });

  it.each(BOUNDS)(
    'accepte pour %s un fichier de exactement la borne (%i octets)',
    async (part, bound) => {
      // Arrange
      const { stream } = countingStream(bound);
      const fetchImpl = fakeFetch(() => new Response(stream));

      // Act
      const result = await fetchEnvelope(ITEM_ID, part, fetchImpl);

      // Assert
      expect(result.status).toBe('ok');
      expect(result.status === 'ok' ? result.envelope.byteLength : 0).toBe(bound);
    },
  );

  it.each(BOUNDS)('refuse pour %s un octet de trop (borne %i)', async (part, bound) => {
    // Arrange : le flux est déjà terminé quand le dernier octet est lu, son
    // annulation n'est donc pas observable ici (voir le flux sans fin).
    const { stream } = countingStream(bound + 1);
    const fetchImpl = fakeFetch(() => new Response(stream));

    // Act
    const result = await fetchEnvelope(ITEM_ID, part, fetchImpl);

    // Assert
    expect(result).toEqual({ status: 'failed' });
  });

  it.each(BOUNDS)(
    'coupe pour %s un flux sans fin sans en lire beaucoup plus que la borne (%i)',
    async (part, bound) => {
      // Arrange : aucun Content-Length, flux infini.
      const { stream, state } = countingStream(Number.POSITIVE_INFINITY);
      const fetchImpl = fakeFetch(() => new Response(stream));

      // Act
      const result = await fetchEnvelope(ITEM_ID, part, fetchImpl);

      // Assert : arrêté dans le morceau qui dépasse (plus un morceau d'avance au plus).
      expect(result).toEqual({ status: 'failed' });
      expect(state.cancelled).toBe(true);
      expect(state.delivered).toBeLessThanOrEqual(bound + 2 * CHUNK_BYTES);
    },
  );

  it.each(BOUNDS)(
    'ignore pour %s un Content-Length mensonger : la borne est celle des octets lus',
    async (part, bound) => {
      // Arrange : l'en-tête annonce 10 octets, le flux en livre trop.
      const { stream, state } = countingStream(bound + CHUNK_BYTES);
      const fetchImpl = fakeFetch(
        () => new Response(stream, { headers: { 'content-length': '10' } }),
      );

      // Act
      const result = await fetchEnvelope(ITEM_ID, part, fetchImpl);

      // Assert
      expect(result).toEqual({ status: 'failed' });
      expect(state.cancelled).toBe(true);
    },
  );
});

describe('fetchEnvelope : erreurs', () => {
  it('renvoie failed pour une erreur réseau, sans lever', async () => {
    // Arrange
    const fetchImpl = vi.fn<typeof fetch>(() => Promise.reject(new TypeError('Failed to fetch')));

    // Act + Assert
    await expect(fetchEnvelope(ITEM_ID, 'photo', fetchImpl)).resolves.toEqual({
      status: 'failed',
    });
  });

  it('renvoie failed si le flux se rompt en cours de lecture', async () => {
    // Arrange
    let sent = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) {
          controller.error(new Error('connexion coupée'));
          return;
        }
        sent = true;
        controller.enqueue(new Uint8Array([1, 2, 3]));
      },
    });
    const fetchImpl = fakeFetch(() => new Response(stream));

    // Act + Assert : aucune enveloppe partielle.
    await expect(fetchEnvelope(ITEM_ID, 'photo', fetchImpl)).resolves.toEqual({
      status: 'failed',
    });
  });
});
