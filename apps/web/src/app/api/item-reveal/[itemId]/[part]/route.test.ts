/**
 * Tests de la route de livraison d'un fichier chiffré,
 * `GET /api/item-reveal/{item}/{photo|thumbnail}` (étape 6, ADR 0018, D4),
 * pour la traduction des refus en statuts (quota de volume, ADR 0051).
 *
 * L'assemblage des dépendances et le contexte de requête sont remplacés par
 * des doublures (aucune base, aucune Edge Function) ; le cas d'usage
 * `revealItemMedia` est le vrai.
 *
 * Règles protégées :
 * - refus « trop de téléchargements » de l'Edge Function (SQLSTATE 23514,
 *   levé à l'identique par le quota de fichiers et par le quota de volume
 *   de l'ADR 0051, traduit en 429 par l'Edge Function puis en `throttled`
 *   par l'adaptateur) → 429 vide, `no-store, private`, `nosniff` ; réponse
 *   IDENTIQUE (statut, corps, en-têtes) à celle de l'IP verrouillée côté
 *   site : aucun moyen de savoir quel plafond est atteint ;
 * - aucun refus ne télécharge le fichier ni ne laisse sortir le chemin signé
 *   (règle 11) ;
 * - `Sec-Fetch-Site` étranger ou absent → 403 vide, sans appel à l'Edge Function.
 *
 * Non couvert ici : chaque issue du cas d'usage (item-reveal.test.ts), la
 * traduction 23514 → 429 de l'Edge Function (supabase/functions, main.test.ts)
 * et 429 → `throttled` de l'adaptateur (edge-revealer.test.ts) ; le chemin
 * complet contre la base : e2e download-volume.spec.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createAuthDoubles,
  lockKey,
  TEST_CONTEXT,
  type AuthDoubles,
} from '../../../../../features/auth/application/test-doubles';
import type {
  ItemRevealer,
  RevealGrant,
} from '../../../../../features/calendars/application/item-reveal';
import { ITEM_ID } from '../../../../../features/calendars/application/item-test-doubles';

const { holder } = vi.hoisted(() => {
  const value: { current: unknown } = { current: undefined };
  return { holder: value };
});

vi.mock('../../../../../features/calendars/interface/composition', () => ({
  createRevealDependencies: () => Promise.resolve(holder.current),
}));

vi.mock('../../../../../features/auth/interface/composition', async () => {
  const doubles = await import('../../../../../features/auth/application/test-doubles');
  return { readRequestContext: () => Promise.resolve(doubles.TEST_CONTEXT) };
});

import type { NextRequest } from 'next/server';

import { GET } from './route';

/** Chemin signé que l'Edge Function renverrait (ne doit jamais sortir). */
const SIGNED_PATH = `/storage/v1/object/sign/item-media/x/${ITEM_ID}/1/photo?token=secret.jeton`;

let auth: AuthDoubles;
let grant: RevealGrant;
let download: ReturnType<typeof vi.fn<ItemRevealer['download']>>;
let requestSignedPath: ReturnType<typeof vi.fn<ItemRevealer['requestSignedPath']>>;

beforeEach(() => {
  auth = createAuthDoubles();
  grant = { outcome: 'granted', signedPath: SIGNED_PATH };
  requestSignedPath = vi.fn<ItemRevealer['requestSignedPath']>(() => Promise.resolve(grant));
  download = vi.fn<ItemRevealer['download']>(() => Promise.resolve(null));
  holder.current = { auth: auth.dependencies, revealer: { requestSignedPath, download } };
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * Appelle la route pour la photo de l'item de test.
 *
 * @param headers - En-têtes de la requête.
 * @returns La réponse.
 */
function callRoute(headers: Record<string, string> = { 'sec-fetch-site': 'same-origin' }) {
  const request = new Request(`http://127.0.0.1:3100/api/item-reveal/${ITEM_ID}/photo`, {
    headers,
  }) as unknown as NextRequest;
  return GET(request, { params: Promise.resolve({ itemId: ITEM_ID, part: 'photo' }) });
}

/**
 * Forme comparable d'une réponse : statut, corps, en-têtes triés.
 *
 * @param response - Réponse.
 * @returns La forme.
 */
async function snapshot(response: Response) {
  return {
    status: response.status,
    body: await response.text(),
    headers: [...response.headers.entries()].sort(([left], [right]) => left.localeCompare(right)),
  };
}

describe('GET /api/item-reveal : refus « trop de téléchargements »', () => {
  it('répond 429 vide, jamais mis en cache, quand l’Edge Function refuse (quota de fichiers ou de volume)', async () => {
    // Arrange : refus 23514 de la base, relayé en `throttled`.
    grant = { outcome: 'throttled' };

    // Act
    const response = await snapshot(await callRoute());

    // Assert
    expect(response).toEqual({
      status: 429,
      body: '',
      headers: [
        ['cache-control', 'no-store, private'],
        ['x-content-type-options', 'nosniff'],
      ],
    });
    expect(download).not.toHaveBeenCalled();
  });

  it('répond exactement comme pour une IP verrouillée côté site : aucun plafond ne se distingue', async () => {
    // Arrange : réponse du refus de l'Edge Function.
    grant = { outcome: 'throttled' };
    const fromDatabase = await snapshot(await callRoute());

    // Arrange : IP verrouillée (compteur du site), Edge Function non appelée.
    auth = createAuthDoubles();
    auth.settings.locked.add(lockKey('item_download', 'ip', `ip:${TEST_CONTEXT.clientIp}`));
    holder.current = { auth: auth.dependencies, revealer: { requestSignedPath, download } };
    requestSignedPath.mockClear();

    // Act
    const fromSite = await snapshot(await callRoute());

    // Assert
    expect(fromSite).toEqual(fromDatabase);
    expect(requestSignedPath).not.toHaveBeenCalled();
  });

  it('ne laisse jamais sortir le chemin signé, même si le fichier ne vient pas', async () => {
    // Arrange : livraison accordée, mais le fichier n'arrive pas (503).
    grant = { outcome: 'granted', signedPath: SIGNED_PATH };

    // Act
    const response = await snapshot(await callRoute());

    // Assert
    expect(response.status).toBe(503);
    expect(JSON.stringify(response)).not.toContain('token=');
    expect(JSON.stringify(response)).not.toContain('/object/sign/');
  });

  it.each<[string, Record<string, string>]>([
    ['d’une autre origine', { 'sec-fetch-site': 'cross-site' }],
    ['sans Sec-Fetch-Site', {}],
  ])('répond 403 vide à une requête %s, sans appeler l’Edge Function', async (_label, headers) => {
    // Act
    const response = await snapshot(await callRoute(headers));

    // Assert
    expect(response.status).toBe(403);
    expect(response.body).toBe('');
    expect(requestSignedPath).not.toHaveBeenCalled();
  });
});
