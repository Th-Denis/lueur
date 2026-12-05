/**
 * Tests du cas d'usage « case vue » du destinataire (ADR 0038, D1), avec des
 * doublures (aucun réseau, aucune base).
 *
 * Règles protégées :
 * - point d'entrée appelable par POST : session puis étape MFA vérifiées
 *   AVANT toute validation, tout compteur ou écriture ; sans session →
 *   `not_signed_in`, compte MFA en `aal1` → `mfa_required`, état MFA
 *   illisible → `unavailable` ; aucun marquage dans ces cas ;
 * - Zod (règle 13) : toute entrée hors schéma (vide, plus de 250, doublon,
 *   identifiant qui n'est pas un UUID v7) → `invalid_input`, sans consommer
 *   le compteur ni écrire ;
 * - limitation de débit (règle 13) : une tentative `item_view` comptée par
 *   COMPTE (empreinte du compte de la session, jamais l'IP ni une valeur de
 *   l'entrée), avant l'écriture ; compte verrouillé → `throttled` sans
 *   écriture ; compteur en panne → `unavailable` et
 *   `attempt_limiter_unavailable`, sans écriture ;
 * - le marquage se fait avec la session VÉRIFIÉE (jamais un compte venu de
 *   l'entrée) et les identifiants validés ;
 * - issues fermées : `done`, `forbidden` (appareil non vérifié) rendus tels
 *   quels ; `failed` devient `unavailable`.
 *
 * La décision « case ouverte pour ce compte, pas l'expéditeur » appartient à
 * la base (`public.mark_items_seen`, pgTAP 049).
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import {
  createAuthDoubles,
  KNOWN_FACTOR_ID,
  lockKey,
  TEST_SESSION,
  type AuthDoubles,
  type Mocked,
} from '../../auth/application/test-doubles';
import { markItemsSeen, type ItemViewDependencies } from './item-views';
import type { ItemViewWriter } from './received-ports';

/** Items de test (UUID v7). */
const ITEM_ID = '0190f0f0-0000-7000-8000-0000000000e1';
const OTHER_ITEM_ID = '0190f0f0-0000-7000-8000-0000000000e2';
/** Appel attendu du compteur : par compte, sur le compte de la session. */
const CONSUME_ITEM_VIEW = `limiter.consume item_view/identifier/account:${TEST_SESSION.userId}`;

let auth: AuthDoubles;
let markResult: 'done' | 'forbidden' | 'failed';
let views: Mocked<ItemViewWriter>;
let dependencies: ItemViewDependencies;
let output: MockInstance<typeof console.warn>[];

beforeEach(() => {
  auth = createAuthDoubles();
  markResult = 'done';
  views = {
    markSeen: vi.fn(() => {
      auth.calls.push('views.markSeen');
      return Promise.resolve(markResult);
    }),
  };
  dependencies = { auth: auth.dependencies, views };
  output = [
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
 * @returns Les événements.
 */
function technicalEvents(): string[] {
  return output.flatMap((spy) =>
    spy.mock.calls.map((call) => (JSON.parse(String(call[0])) as { event: string }).event),
  );
}

/**
 * Appels du compteur de tentatives.
 *
 * @returns Les appels `limiter.*`.
 */
function limiterCalls(): string[] {
  return auth.calls.filter((call) => call.startsWith('limiter.'));
}

describe('markItemsSeen : contrôles de session', () => {
  it('refuse sans session (not_signed_in), sans compteur ni marquage', async () => {
    // Arrange
    auth.settings.currentSession = null;

    // Act
    const result = await markItemsSeen(dependencies, [ITEM_ID]);

    // Assert
    expect(result).toEqual({ outcome: 'not_signed_in' });
    expect(limiterCalls()).toEqual([]);
    expect(views.markSeen).not.toHaveBeenCalled();
  });

  it('vérifie la session avant l’entrée : une entrée invalide sans session reste not_signed_in', async () => {
    // Arrange
    auth.settings.currentSession = null;

    // Act + Assert
    await expect(markItemsSeen(dependencies, 'pas-un-tableau')).resolves.toEqual({
      outcome: 'not_signed_in',
    });
  });

  it('refuse un compte MFA resté en aal1 (mfa_required), sans compteur ni marquage', async () => {
    // Arrange
    auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];

    // Act
    const result = await markItemsSeen(dependencies, [ITEM_ID]);

    // Assert
    expect(result).toEqual({ outcome: 'mfa_required' });
    expect(limiterCalls()).toEqual([]);
    expect(views.markSeen).not.toHaveBeenCalled();
  });

  it('refuse (unavailable) si l’état MFA est illisible, sans marquer', async () => {
    // Arrange
    auth.settings.totpFactors = null;

    // Act
    const result = await markItemsSeen(dependencies, [ITEM_ID]);

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(views.markSeen).not.toHaveBeenCalled();
  });

  it('accepte un compte MFA en aal2 et marque avec sa session', async () => {
    // Arrange
    const aal2 = { ...TEST_SESSION, assuranceLevel: 'aal2' as const };
    auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];
    auth.settings.currentSession = aal2;

    // Act
    const result = await markItemsSeen(dependencies, [ITEM_ID]);

    // Assert
    expect(result).toEqual({ outcome: 'done' });
    expect(views.markSeen).toHaveBeenCalledExactlyOnceWith(aal2, [ITEM_ID]);
  });
});

describe('markItemsSeen : validation de l’entrée (Zod)', () => {
  it.each([
    ['rien', undefined],
    ['null', null],
    ['un identifiant seul, hors tableau', ITEM_ID],
    ['un tableau vide', []],
    ['un doublon', [ITEM_ID, ITEM_ID]],
    ['un UUID v4', ['5f0c7d1e-2a3b-4c5d-8e9f-0a1b2c3d4e5f']],
    ['un filtre PostgREST glissé', [`${ITEM_ID},id.neq.x`]],
    [
      '251 identifiants',
      Array.from(
        { length: 251 },
        (_v, i) => `0190f0f0-0000-7000-8000-${i.toString(16).padStart(12, '0')}`,
      ),
    ],
    ['un compte glissé dans un objet', { userId: TEST_SESSION.userId, itemIds: [ITEM_ID] }],
  ])('refuse %s (invalid_input), sans consommer le compteur ni marquer', async (_label, input) => {
    // Act
    const result = await markItemsSeen(dependencies, input);

    // Assert
    expect(result).toEqual({ outcome: 'invalid_input' });
    expect(limiterCalls()).toEqual([]);
    expect(views.markSeen).not.toHaveBeenCalled();
  });
});

describe('markItemsSeen : limitation de débit (item_view, par compte)', () => {
  it('compte une tentative sur l’empreinte du compte de la session, avant le marquage', async () => {
    // Act
    await markItemsSeen(dependencies, [ITEM_ID]);

    // Assert : un seul compteur, par compte (jamais par IP), puis l'écriture.
    expect(limiterCalls()).toEqual([CONSUME_ITEM_VIEW]);
    expect(auth.calls.indexOf(CONSUME_ITEM_VIEW)).toBeLessThan(
      auth.calls.indexOf('views.markSeen'),
    );
  });

  it('refuse (throttled) un compte verrouillé, sans marquer', async () => {
    // Arrange
    auth.settings.locked.add(lockKey('item_view', 'identifier', `account:${TEST_SESSION.userId}`));

    // Act
    const result = await markItemsSeen(dependencies, [ITEM_ID]);

    // Assert
    expect(result).toEqual({ outcome: 'throttled' });
    expect(views.markSeen).not.toHaveBeenCalled();
  });

  it('ne bloque pas un compte parce qu’un AUTRE compte est verrouillé', async () => {
    // Arrange
    auth.settings.locked.add(
      lockKey('item_view', 'identifier', 'account:0190f0f0-0000-7000-8000-0000000000ff'),
    );

    // Act + Assert
    await expect(markItemsSeen(dependencies, [ITEM_ID])).resolves.toEqual({ outcome: 'done' });
  });

  it('refuse (unavailable) et le signale sans détail quand le compteur est en panne', async () => {
    // Arrange
    auth.settings.limiterFailsOn = 'consume';

    // Act
    const result = await markItemsSeen(dependencies, [ITEM_ID]);

    // Assert : refus fermé, aucune écriture.
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(technicalEvents()).toEqual(['attempt_limiter_unavailable']);
    expect(views.markSeen).not.toHaveBeenCalled();
  });

  it('laisse remonter une erreur inattendue du compteur, sans marquer', async () => {
    // Arrange : une erreur qui n'est pas une panne connue du compteur.
    vi.spyOn(auth.dependencies.limiter, 'consume').mockRejectedValue(new TypeError('bogue'));

    // Act + Assert
    await expect(markItemsSeen(dependencies, [ITEM_ID])).rejects.toBeInstanceOf(TypeError);
    expect(views.markSeen).not.toHaveBeenCalled();
  });
});

describe('markItemsSeen : marquage et issues', () => {
  it('marque les identifiants validés avec la session vérifiée', async () => {
    // Act
    const result = await markItemsSeen(dependencies, [ITEM_ID, OTHER_ITEM_ID]);

    // Assert
    expect(result).toEqual({ outcome: 'done' });
    expect(views.markSeen).toHaveBeenCalledExactlyOnceWith(TEST_SESSION, [ITEM_ID, OTHER_ITEM_ID]);
    expect(auth.calls[0]).toBe('auth.getVerifiedSession');
    expect(auth.calls.at(-1)).toBe('views.markSeen');
  });

  it('rend forbidden tel quel (session sans appareil vérifié)', async () => {
    // Arrange
    markResult = 'forbidden';

    // Act + Assert
    await expect(markItemsSeen(dependencies, [ITEM_ID])).resolves.toEqual({
      outcome: 'forbidden',
    });
  });

  it('transforme une panne (failed) en unavailable, sans détail', async () => {
    // Arrange
    markResult = 'failed';

    // Act + Assert
    await expect(markItemsSeen(dependencies, [ITEM_ID])).resolves.toEqual({
      outcome: 'unavailable',
    });
  });
});
