/**
 * Tests du cas d'usage de livraison d'un fichier chiffré au navigateur
 * (étape 6, ADR 0018, D4), avec des doublures : aucun réseau, aucune base,
 * aucune Edge Function.
 *
 * Règles protégées :
 * - contrôles communs, refus fermé : sans session → `not_signed_in` ; compte
 *   MFA en `aal1` → `mfa_required` ; état MFA illisible → `unavailable` ;
 *   aucun autre port appelé ensuite (ni compteur, ni Edge Function) ;
 * - Zod strict (règle 13) AVANT le compteur : identifiant non UUID v7, rôle
 *   inconnu, champ en trop ou adresse absente → `rejected`, sans compter ni
 *   appeler l'Edge Function ;
 * - compteur par IP `item_download` (D6) : consommé une fois, AVANT l'appel de
 *   l'Edge Function ; verrouillé → `throttled` ; en panne → `unavailable` et
 *   code technique anonyme ; aucun appel ensuite ;
 * - chaque issue de l'Edge Function traduite en issue fermée : `not_found`,
 *   `forbidden`, `throttled`, `rejected` relayés ; `unauthorized` →
 *   `not_signed_in` ; `failed` → `unavailable` ; aucun téléchargement après
 *   un refus ;
 * - téléchargement : chemin signé reçu transmis tel quel, plafond selon le
 *   rôle (ADR 0037) : 50 Mio + 41 pour le fichier principal (photo OU
 *   vidéo, le type signé est revérifié par le navigateur), 25 Mio + 41 pour
 *   une miniature ; fichier absent → `unavailable` ; fichier
 *   livré tel quel (flux et taille).
 */
import { MAX_MEDIA_ENVELOPE_BYTES, MAX_VIDEO_ENVELOPE_BYTES } from '@lueur/core';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import {
  createAuthDoubles,
  KNOWN_FACTOR_ID,
  lockKey,
  TEST_CONTEXT,
  TEST_SESSION,
  type AuthDoubles,
  type Mocked,
} from '../../auth/application/test-doubles';
import {
  revealItemMedia,
  type DeliveredEnvelope,
  type ItemRevealer,
  type RevealDependencies,
  type RevealGrant,
} from './item-reveal';
import { ITEM_ID } from './item-test-doubles';

/** Sujet IP du contexte de test. */
const IP_SUBJECT = `ip:${TEST_CONTEXT.clientIp}`;
/** Réservation attendue sur le compteur des téléchargements. */
const CONSUME_DOWNLOAD_IP = `limiter.consume item_download/ip/${IP_SUBJECT}`;
/** Chemin signé renvoyé par l'Edge Function. */
const SIGNED_PATH = `/storage/v1/object/sign/item-media/0190f0f0-0000-7000-8000-0000000000d1/${ITEM_ID}/1/photo?token=abc.def`;
/** Adresse valide. */
const PHOTO_TARGET = { itemId: ITEM_ID, part: 'photo' };
/** Appels propres à la livraison (aucun ne doit suivre un refus commun). */
const REVEAL_PORT_CALLS = /^(limiter\.|revealer\.)/;

let auth: AuthDoubles;
let grant: RevealGrant;
let envelope: DeliveredEnvelope | null;
let revealer: Mocked<ItemRevealer>;
let dependencies: RevealDependencies;
let technicalOutput: MockInstance<typeof console.error>[];

beforeEach(() => {
  // Cas nominal : compte sans MFA, Edge Function qui accorde, fichier présent.
  auth = createAuthDoubles();
  grant = { outcome: 'granted', signedPath: SIGNED_PATH };
  envelope = { body: new Blob([new Uint8Array([1, 2, 3])]).stream(), size: 3 };
  revealer = {
    requestSignedPath: vi.fn((itemId: string, part: 'photo' | 'thumbnail') => {
      auth.calls.push(`revealer.requestSignedPath ${itemId} ${part}`);
      return Promise.resolve(grant);
    }),
    download: vi.fn((signedPath: string, maxBytes: number) => {
      auth.calls.push(`revealer.download ${signedPath} ${String(maxBytes)}`);
      return Promise.resolve(envelope);
    }),
  };
  dependencies = { auth: auth.dependencies, revealer };
  technicalOutput = [
    vi.spyOn(console, 'warn').mockImplementation(() => undefined),
    vi.spyOn(console, 'error').mockImplementation(() => undefined),
  ];
});

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * Codes techniques écrits pendant le test.
 *
 * @returns Les événements, dans l'ordre.
 */
function technicalEvents(): string[] {
  return technicalOutput.flatMap((spy) =>
    spy.mock.calls.map((call) => (JSON.parse(String(call[0])) as { event: string }).event),
  );
}

/**
 * Appels propres à la livraison, dans l'ordre.
 *
 * @returns Le journal filtré.
 */
function revealCalls(): string[] {
  return auth.calls.filter((call) => REVEAL_PORT_CALLS.test(call));
}

describe('revealItemMedia : contrôles communs', () => {
  it('refuse sans session (not_signed_in), sans compter ni appeler l’Edge Function', async () => {
    auth.settings.currentSession = null;

    const result = await revealItemMedia(dependencies, TEST_CONTEXT, PHOTO_TARGET);

    expect(result).toEqual({ outcome: 'not_signed_in' });
    expect(revealCalls()).toEqual([]);
  });

  it('refuse un compte MFA en aal1 (mfa_required), sans aucun autre appel', async () => {
    auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];

    const result = await revealItemMedia(dependencies, TEST_CONTEXT, PHOTO_TARGET);

    expect(result).toEqual({ outcome: 'mfa_required' });
    expect(revealCalls()).toEqual([]);
  });

  it('refuse si l’état MFA est illisible (unavailable), sans aucun autre appel', async () => {
    auth.settings.totpFactors = null;

    const result = await revealItemMedia(dependencies, TEST_CONTEXT, PHOTO_TARGET);

    expect(result).toEqual({ outcome: 'unavailable' });
    expect(revealCalls()).toEqual([]);
  });

  it('livre à un compte MFA en aal2', async () => {
    auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];
    auth.settings.currentSession = { ...TEST_SESSION, assuranceLevel: 'aal2' };

    const result = await revealItemMedia(dependencies, TEST_CONTEXT, PHOTO_TARGET);

    expect(result.outcome).toBe('delivered');
  });
});

describe('revealItemMedia : validation Zod (règle 13)', () => {
  it.each([
    ['adresse absente', undefined],
    ['UUID v4', { itemId: '0190f0f0-0000-4000-8000-0000000000e1', part: 'photo' }],
    ['identifiant en majuscules', { itemId: ITEM_ID.toUpperCase(), part: 'photo' }],
    ['identifiant tronqué', { itemId: ITEM_ID.slice(0, -1), part: 'photo' }],
    ['rôle inconnu', { itemId: ITEM_ID, part: 'original' }],
    ['champ en trop', { itemId: ITEM_ID, part: 'photo', revision: '1' }],
    ['remontée de dossier', { itemId: '..', part: 'photo' }],
  ])('refuse %s (rejected) sans compter ni appeler l’Edge Function', async (_label, target) => {
    const result = await revealItemMedia(dependencies, TEST_CONTEXT, target);

    expect(result).toEqual({ outcome: 'rejected' });
    expect(revealCalls()).toEqual([]);
  });
});

describe('revealItemMedia : compteur par IP item_download (D6)', () => {
  it('compte une fois AVANT l’Edge Function, puis télécharge avec le plafond', async () => {
    const result = await revealItemMedia(dependencies, TEST_CONTEXT, {
      itemId: ITEM_ID,
      part: 'thumbnail',
    });

    expect(result).toEqual({ outcome: 'delivered', envelope });
    expect(revealCalls()).toEqual([
      CONSUME_DOWNLOAD_IP,
      `revealer.requestSignedPath ${ITEM_ID} thumbnail`,
      `revealer.download ${SIGNED_PATH} ${String(MAX_MEDIA_ENVELOPE_BYTES)}`,
    ]);
  });

  it('télécharge le fichier principal avec le plafond vidéo (50 Mio + 41 octets)', async () => {
    const result = await revealItemMedia(dependencies, TEST_CONTEXT, PHOTO_TARGET);

    expect(result.outcome).toBe('delivered');
    expect(revealCalls()).toEqual([
      CONSUME_DOWNLOAD_IP,
      `revealer.requestSignedPath ${ITEM_ID} photo`,
      `revealer.download ${SIGNED_PATH} ${String(MAX_VIDEO_ENVELOPE_BYTES)}`,
    ]);
  });

  it('refuse une IP verrouillée (throttled) sans appeler l’Edge Function', async () => {
    auth.settings.locked.add(lockKey('item_download', 'ip', IP_SUBJECT));

    const result = await revealItemMedia(dependencies, TEST_CONTEXT, PHOTO_TARGET);

    expect(result).toEqual({ outcome: 'throttled' });
    expect(revealCalls()).toEqual([CONSUME_DOWNLOAD_IP]);
  });

  it('refuse si le compteur est en panne (unavailable), signalé sans détail', async () => {
    auth.settings.limiterFailsOn = 'consume';

    const result = await revealItemMedia(dependencies, TEST_CONTEXT, PHOTO_TARGET);

    expect(result).toEqual({ outcome: 'unavailable' });
    expect(revealCalls()).toEqual([CONSUME_DOWNLOAD_IP]);
    expect(technicalEvents()).toEqual(['attempt_limiter_unavailable']);
  });
});

describe('revealItemMedia : issues de l’Edge Function', () => {
  it.each([
    ['not_found', { outcome: 'not_found' }],
    ['forbidden', { outcome: 'forbidden' }],
    ['throttled', { outcome: 'throttled' }],
    ['rejected', { outcome: 'rejected' }],
    ['unauthorized', { outcome: 'not_signed_in' }],
    ['failed', { outcome: 'unavailable' }],
  ] as const)('traduit %s sans télécharger', async (outcome, expected) => {
    grant = { outcome };

    const result = await revealItemMedia(dependencies, TEST_CONTEXT, PHOTO_TARGET);

    expect(result).toEqual(expected);
    expect(revealer.download).not.toHaveBeenCalled();
  });

  it('répond unavailable si le fichier ne peut pas être téléchargé', async () => {
    envelope = null;

    const result = await revealItemMedia(dependencies, TEST_CONTEXT, PHOTO_TARGET);

    expect(result).toEqual({ outcome: 'unavailable' });
  });

  it('livre le fichier tel quel (même flux, même taille)', async () => {
    const result = await revealItemMedia(dependencies, TEST_CONTEXT, PHOTO_TARGET);

    expect(result.outcome).toBe('delivered');
    if (result.outcome === 'delivered') {
      expect(result.envelope).toBe(envelope);
    }
  });
});
