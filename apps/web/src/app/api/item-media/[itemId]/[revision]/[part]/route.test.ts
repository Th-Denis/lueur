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
 *   compteur ni lecture.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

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
