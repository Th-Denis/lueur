/**
 * Tests de la route d'envoi d'un fichier chiffré,
 * `PUT /api/item-media/{item}/{révision}/{photo|thumbnail}` (étape 5c-2,
 * ADR 0017, D3 ; compteur par compte de l'étape 8a, ADR 0022, D4).
 *
 * L'assemblage des dépendances et le contexte de requête sont remplacés par
 * les doublures des photos (aucune base, aucun stockage) ; le cas d'usage
 * `uploadItemMedia` et le contrôle d'origine, eux, sont les vrais.
 *
 * Règles protégées :
 * - dépôt nominal → 204 vide, `no-store` ;
 * - compte verrouillé en `media_upload` (IP libre) → 429 vide, sans lecture
 *   de l'item ni dépôt ; IP verrouillée → 429 vide, sans consommer le
 *   compteur du compte ;
 * - origine étrangère → 403 vide ; type autre que
 *   `application/octet-stream` → 400 vide ; dans les deux cas, aucun
 *   compteur ni lecture ;
 * - lecture du corps (`readBody`, relecture vidéos, B1) : corps de la taille
 *   exacte annoncée déposé octet pour octet ; un octet de trop, un corps
 *   plus court, un `Content-Length` supérieur à la borne → 400 vide, sans
 *   dépôt ; un flux qui dépasse la borne est annulé dès le morceau fautif ;
 *   la place d'envoi est rendue dans tous les cas ;
 * - échéance de lecture (2e relecture vidéos) : 20 s + taille / 256 Kio/s ;
 *   un flux qui n'envoie jamais sa fin → 400 vide à l'échéance (pas avant),
 *   sans dépôt, place rendue ; un corps complet avant l'échéance → 204 et
 *   minuteur nettoyé.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  lockKey,
  TEST_CONTEXT,
  TEST_SESSION,
} from '../../../../../../features/auth/application/test-doubles';
import {
  createItemDoubles,
  ITEM_ID,
  PENDING_ITEM,
  type ItemDoubles,
} from '../../../../../../features/calendars/application/item-test-doubles';

const { holder } = vi.hoisted(() => {
  const value: { current: unknown } = { current: undefined };
  return { holder: value };
});

vi.mock('../../../../../../features/calendars/interface/composition', () => ({
  createItemDependencies: () => Promise.resolve(holder.current),
}));

vi.mock('../../../../../../features/auth/interface/composition', async () => {
  const doubles = await import('../../../../../../features/auth/application/test-doubles');
  return { readRequestContext: () => Promise.resolve(doubles.TEST_CONTEXT) };
});

import type { NextRequest } from 'next/server';

import { PUT } from './route';

/** Hôte de la requête (même origine). */
const HOST = '127.0.0.1:3100';
/** Compteur par compte, tel que noté par les doublures. */
const CONSUME_UPLOAD_ACCOUNT = `limiter.consume media_upload/identifier/account:${TEST_SESSION.userId}`;

let doubles: ItemDoubles;

beforeEach(() => {
  doubles = createItemDoubles();
  holder.current = doubles.dependencies;
});

/**
 * Requête d'envoi de la photo de la révision 1.
 *
 * @param overrides - En-têtes remplacés.
 * @returns La requête et le contexte de route.
 */
function upload(overrides: Record<string, string> = {}) {
  const request = new Request(`http://${HOST}/api/item-media/${ITEM_ID}/1/photo`, {
    method: 'PUT',
    headers: {
      host: HOST,
      origin: `http://${HOST}`,
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/octet-stream',
      ...overrides,
    },
    body: new Uint8Array(PENDING_ITEM.photoSize).fill(7),
  }) as unknown as NextRequest;
  const context = { params: Promise.resolve({ itemId: ITEM_ID, revision: '1', part: 'photo' }) };
  return { request, context };
}

/**
 * Requête d'envoi de la photo dont le corps est un flux par morceaux.
 *
 * @param chunks - Morceaux du corps.
 * @returns La requête, le contexte et l'état du flux.
 */
function streamedUpload(chunks: readonly Uint8Array[]) {
  const state = { delivered: 0, cancelled: false };
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[index];
      index += 1;
      if (chunk === undefined) {
        controller.close();
        return;
      }
      state.delivered += chunk.length;
      controller.enqueue(chunk);
    },
    cancel() {
      state.cancelled = true;
    },
  });
  const request = new Request(`http://${HOST}/api/item-media/${ITEM_ID}/1/photo`, {
    method: 'PUT',
    headers: {
      host: HOST,
      origin: `http://${HOST}`,
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/octet-stream',
    },
    body,
    duplex: 'half',
  } as RequestInit) as unknown as NextRequest;
  const context = { params: Promise.resolve({ itemId: ITEM_ID, revision: '1', part: 'photo' }) };
  return { request, context, state };
}

/**
 * Forme comparable d'une réponse.
 *
 * @param response - Réponse.
 * @returns Statut, corps et en-têtes.
 */
async function snapshot(response: Response) {
  return {
    status: response.status,
    body: await response.text(),
    headers: [...response.headers.entries()].sort(),
  };
}

describe('PUT /api/item-media/… : dépôt', () => {
  it('répond 204 vide après un dépôt réussi', async () => {
    // Arrange
    const { request, context } = upload();

    // Act
    const response = await PUT(request, context);

    // Assert
    expect(await snapshot(response)).toEqual({
      status: 204,
      body: '',
      headers: [['cache-control', 'no-store']],
    });
    expect(doubles.media.upload).toHaveBeenCalledOnce();
    expect(TEST_CONTEXT.clientIp).not.toBe('');
  });
});

describe('PUT /api/item-media/… : compteur par compte (ADR 0022, D4)', () => {
  it('répond 429 vide pour un compte verrouillé, sans lire l’item ni déposer', async () => {
    // Arrange : compte verrouillé, IP libre.
    doubles.auth.settings.locked.add(
      lockKey('media_upload', 'identifier', `account:${TEST_SESSION.userId}`),
    );
    const { request, context } = upload();

    // Act
    const response = await PUT(request, context);

    // Assert
    expect(await snapshot(response)).toEqual({
      status: 429,
      body: '',
      headers: [['cache-control', 'no-store']],
    });
    expect(doubles.directory.readOwned).not.toHaveBeenCalled();
    expect(doubles.media.upload).not.toHaveBeenCalled();
  });

  it('répond le même 429 pour une IP verrouillée, sans consommer le compteur du compte', async () => {
    // Arrange
    doubles.auth.settings.locked.add(
      lockKey('calendar_change', 'ip', `ip:${TEST_CONTEXT.clientIp}`),
    );
    const { request, context } = upload();

    // Act
    const response = await PUT(request, context);

    // Assert
    expect(response.status).toBe(429);
    expect(await response.text()).toBe('');
    expect(doubles.calls).not.toContain(CONSUME_UPLOAD_ACCOUNT);
  });
});

describe('PUT /api/item-media/… : refus avant tout compteur', () => {
  it.each([
    ['origine étrangère', { origin: 'https://ailleurs.example' }, 403],
    ['requête inter-sites', { 'sec-fetch-site': 'cross-site' }, 403],
    ['type de contenu d’un formulaire', { 'content-type': 'text/plain' }, 400],
  ])('refuse une %s, sans compter ni lire', async (_label, headers, status) => {
    // Arrange
    const { request, context } = upload(headers);

    // Act
    const response = await PUT(request, context);

    // Assert
    expect(response.status).toBe(status);
    expect(await response.text()).toBe('');
    expect(doubles.calls.filter((call) => call.startsWith('limiter.'))).toEqual([]);
    expect(doubles.media.upload).not.toHaveBeenCalled();
  });
});

describe('PUT /api/item-media/… : lecture bornée du corps (B1)', () => {
  it('dépose exactement les octets d’un corps de la taille annoncée, reçu en plusieurs morceaux', async () => {
    // Arrange : 1 041 octets en trois morceaux.
    const full = Uint8Array.from({ length: PENDING_ITEM.photoSize }, (_v, index) => index % 251);
    const { request, context } = streamedUpload([
      full.subarray(0, 500),
      full.subarray(500, 1_000),
      full.subarray(1_000),
    ]);

    // Act
    const response = await PUT(request, context);

    // Assert
    expect(response.status).toBe(204);
    expect(doubles.media.upload).toHaveBeenCalledOnce();
    expect(Array.from(doubles.media.upload.mock.calls[0]?.[1] ?? [])).toEqual(Array.from(full));
    expect(doubles.heldSlots()).toBe(0);
  });

  it('refuse un octet de trop (400 vide), annule le flux et ne dépose rien', async () => {
    // Arrange : le 2e morceau fait dépasser la borne ; un morceau suit. Le
    // flux est annulé (la quantité déjà tirée par le runtime n'est pas
    // observable de façon fiable, d'où l'absence d'assertion sur ce point).
    const { request, context, state } = streamedUpload([
      new Uint8Array(PENDING_ITEM.photoSize),
      new Uint8Array(1),
      new Uint8Array(1_000_000),
    ]);

    // Act
    const response = await PUT(request, context);

    // Assert
    expect(response.status).toBe(400);
    expect(await response.text()).toBe('');
    expect(state.cancelled).toBe(true);
    expect(doubles.media.upload).not.toHaveBeenCalled();
    expect(doubles.heldSlots()).toBe(0);
  });

  it('refuse un corps plus court que la taille annoncée (400 vide), sans dépôt', async () => {
    // Arrange
    const { request, context } = streamedUpload([new Uint8Array(PENDING_ITEM.photoSize - 1)]);

    // Act
    const response = await PUT(request, context);

    // Assert
    expect(response.status).toBe(400);
    expect(doubles.media.upload).not.toHaveBeenCalled();
    expect(doubles.heldSlots()).toBe(0);
  });

  it('refuse sans le lire un corps dont le Content-Length dépasse la borne', async () => {
    // Arrange : en-tête supérieur à la taille annoncée par l'item.
    const { request, context } = upload({
      'content-length': String(PENDING_ITEM.photoSize + 1),
    });

    // Act
    const response = await PUT(request, context);

    // Assert
    expect(response.status).toBe(400);
    expect(request.bodyUsed).toBe(false);
    expect(doubles.media.upload).not.toHaveBeenCalled();
    expect(doubles.heldSlots()).toBe(0);
  });
});

describe('PUT /api/item-media/… : échéance de lecture du corps', () => {
  /** Échéance pour la photo par défaut : 20 s + ⌈1 041 / 262 144 × 1000⌉ ms. */
  const DEADLINE_MS = 20_000 + Math.ceil((PENDING_ITEM.photoSize / (256 * 1024)) * 1000);

  beforeEach(() => {
    // Seuls les minuteurs sont simulés : les flux du runtime restent réels.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * Attend que la route ait armé son échéance (en laissant tourner les
   * tâches réelles du runtime), sans dépendre d'une durée.
   */
  async function untilDeadlineArmed(): Promise<void> {
    for (let attempt = 0; attempt < 1_000 && vi.getTimerCount() === 0; attempt += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(vi.getTimerCount()).toBe(1);
  }

  it('répond 400 vide à l’échéance, pas avant, pour un flux qui n’envoie jamais sa fin', async () => {
    // Arrange : un premier morceau, puis plus rien (ni fin ni erreur).
    let sent = false;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(new Uint8Array(10));
        }
        return new Promise<void>(() => undefined);
      },
      cancel() {
        cancelled = true;
      },
    });
    const request = new Request(`http://${HOST}/api/item-media/${ITEM_ID}/1/photo`, {
      method: 'PUT',
      headers: {
        host: HOST,
        origin: `http://${HOST}`,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/octet-stream',
      },
      body,
      duplex: 'half',
    } as RequestInit) as unknown as NextRequest;
    const context = { params: Promise.resolve({ itemId: ITEM_ID, revision: '1', part: 'photo' }) };
    let settled = false;
    const pending = PUT(request, context).then((response) => {
      settled = true;
      return response;
    });
    await untilDeadlineArmed();

    // Act 1 : une milliseconde avant l'échéance.
    await vi.advanceTimersByTimeAsync(DEADLINE_MS - 1);

    // Assert 1 : toujours en attente, place tenue.
    expect(settled).toBe(false);
    expect(doubles.heldSlots()).toBe(1);

    // Act 2 : l'échéance.
    await vi.advanceTimersByTimeAsync(1);
    const response = await pending;

    // Assert 2
    expect(await snapshot(response)).toEqual({
      status: 400,
      body: '',
      headers: [['cache-control', 'no-store']],
    });
    expect(doubles.media.upload).not.toHaveBeenCalled();
    expect(doubles.heldSlots()).toBe(0);
    expect(cancelled).toBe(true);
  });

  it('dépose un corps complet reçu avant l’échéance et nettoie le minuteur', async () => {
    // Arrange
    const { request, context } = streamedUpload([new Uint8Array(PENDING_ITEM.photoSize)]);

    // Act
    const response = await PUT(request, context);

    // Assert : aucun minuteur laissé derrière (il retiendrait le corps en mémoire).
    expect(response.status).toBe(204);
    expect(doubles.media.upload).toHaveBeenCalledOnce();
    expect(doubles.heldSlots()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
