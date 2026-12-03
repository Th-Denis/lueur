/**
 * Tests des cas d'usage des réactions (ADR 0036), avec des doublures (aucun
 * réseau, aucune base).
 *
 * Règles protégées :
 * - contrôles communs, refus fermé : sans session → `not_signed_in` ; compte
 *   MFA en `aal1` → `mfa_required` ; état MFA illisible → `unavailable` ;
 *   aucun port des réactions ni compteur appelé ensuite ;
 * - Zod strict (règle 13) AVANT le compteur : une saisie invalide, une
 *   identité glissée dans le corps (`authorId`, `senderId`, `userId`) ou un
 *   contenu en clair (`comment`, `emoji`) donnent `invalid_input` SANS
 *   consommer le compteur ni écrire ;
 * - compteur `calendar_change` par IP : consommé une fois AVANT l'écriture ;
 *   verrouillé → `throttled` ; en panne → `unavailable` (sans écrire) ;
 *   jamais pour une lecture ;
 * - écriture et retrait (tombe signée : révision ≥ 2, signature de 64
 *   octets, aucun scellé) : la session vérifiée (jamais le corps) est passée
 *   au port avec l'entrée décodée ; chaque résultat traduit en issue
 *   fermée, `failed` → `unavailable` ;
 * - lectures : `readMine` `none` → `null`, panne → `unavailable` ;
 *   `listForSender` rendu tel quel, panne → `unavailable` ; identifiants
 *   revalidés (UUID v7) avant toute lecture.
 */
import { bytesToBase64Url, SEALED_ITEM_REACTION_BYTES } from '@lueur/core';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import {
  KNOWN_FACTOR_ID,
  lockKey,
  TEST_CONTEXT,
  TEST_SESSION,
} from '../../auth/application/test-doubles';
import type { ReactionWriteResult } from './ports';
import {
  listCalendarReactions,
  reactToItem,
  readMyReaction,
  removeItemReaction,
} from './reactions';
import {
  CALENDAR_ID,
  createReactionDoubles,
  ITEM_ID,
  storedReaction,
  type ReactionDoubles,
} from './test-doubles';

/** Sujet IP du contexte de test. */
const IP_SUBJECT = `ip:${TEST_CONTEXT.clientIp}`;
/** Réservation attendue sur le compteur des calendriers. */
const CONSUME_CALENDAR_IP = `limiter.consume calendar_change/ip/${IP_SUBJECT}`;
/** Appels des ports propres aux réactions, et du compteur. */
const REACTION_PORT_CALLS = /^(reactions\.|limiter\.)/;
/** Autre destinataire de test. */
const OTHER_ACCOUNT_ID = '0190f0f0-0000-7000-8000-0000000000c3';

/**
 * Octets de test distincts par graine, encodés en base64url.
 *
 * @param length - Taille.
 * @param seed - Graine.
 * @returns La chaîne.
 */
const encoded = (length: number, seed: number): string =>
  bytesToBase64Url(Uint8Array.from({ length }, (_v, i) => (i * 5 + seed) % 256));

/** Saisie valide de « réagir ». */
const REACT_INPUT = {
  itemId: ITEM_ID,
  revision: 1,
  sealedForSender: encoded(SEALED_ITEM_REACTION_BYTES, 1),
  sealedForAuthor: encoded(SEALED_ITEM_REACTION_BYTES, 2),
  signature: encoded(64, 3),
};
/** Saisie valide de « retirer ». */
const REMOVE_INPUT = { itemId: ITEM_ID, revision: 3, signature: encoded(64, 4) };

let doubles: ReactionDoubles;
let technicalOutput: MockInstance<typeof console.warn>[];

beforeEach(() => {
  doubles = createReactionDoubles();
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

/** Écritures : nom, appel avec une saisie, saisie valide, appel attendu au port. */
const WRITES = [
  [
    'reactToItem',
    (input: unknown) => reactToItem(doubles.dependencies, TEST_CONTEXT, input),
    REACT_INPUT,
    `reactions.write ${ITEM_ID} 1`,
  ],
  [
    'removeItemReaction',
    (input: unknown) => removeItemReaction(doubles.dependencies, TEST_CONTEXT, input),
    REMOVE_INPUT,
    `reactions.remove ${ITEM_ID} 3`,
  ],
] as const;

/** Toutes les opérations, avec une entrée valide. */
const OPERATIONS = [
  ...WRITES.map(([name, run, input]) => [name, () => run(input)] as const),
  ['readMyReaction', () => readMyReaction(doubles.dependencies, ITEM_ID)] as const,
  [
    'listCalendarReactions',
    () => listCalendarReactions(doubles.dependencies, CALENDAR_ID),
  ] as const,
];

describe('contrôles communs (session, étape MFA)', () => {
  it.each(OPERATIONS)('%s refuse sans session, sans appeler aucun autre port', async (_n, run) => {
    // Arrange
    doubles.auth.settings.currentSession = null;

    // Act
    const result = await run();

    // Assert
    expect(result).toEqual({ outcome: 'not_signed_in' });
    expect(doubles.calls).toEqual(['auth.getVerifiedSession']);
  });

  it.each(OPERATIONS)('%s refuse un compte MFA en aal1 (mfa_required)', async (_n, run) => {
    // Arrange
    doubles.auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];

    // Act
    const result = await run();

    // Assert
    expect(result).toEqual({ outcome: 'mfa_required' });
    expect(doubles.calls.filter((call) => REACTION_PORT_CALLS.test(call))).toEqual([]);
  });

  it.each(OPERATIONS)('%s refuse (unavailable) si l’état MFA est illisible', async (_n, run) => {
    // Arrange
    doubles.auth.settings.totpFactors = null;

    // Act
    const result = await run();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.calls).toEqual(['auth.getVerifiedSession', 'auth.listTotpFactors']);
  });

  it.each(OPERATIONS)('%s est permise à un compte MFA en aal2', async (_n, run) => {
    // Arrange
    doubles.auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];
    doubles.auth.settings.currentSession = { ...TEST_SESSION, assuranceLevel: 'aal2' };

    // Act
    const result = await run();

    // Assert
    expect(['done', 'found', 'listed']).toContain(result.outcome);
  });
});

describe('écritures : validation Zod avant le compteur', () => {
  /** Saisies invalides communes. */
  const COMMON_INVALID: readonly [string, (valid: Record<string, unknown>) => unknown][] = [
    ['corps null', () => null],
    ['corps non objet', () => 'réaction'],
    [
      'item non UUID v7',
      (valid) => ({ ...valid, itemId: OTHER_ACCOUNT_ID.replace('7000', '4000') }),
    ],
    ['auteur glissé dans le corps', (valid) => ({ ...valid, authorId: OTHER_ACCOUNT_ID })],
    ['expéditeur glissé dans le corps', (valid) => ({ ...valid, senderId: OTHER_ACCOUNT_ID })],
    ['identité glissée dans le corps', (valid) => ({ ...valid, userId: TEST_SESSION.userId })],
    ['session glissée dans le corps', (valid) => ({ ...valid, sessionId: TEST_SESSION.sessionId })],
  ];

  const CASES = WRITES.flatMap(([name, run, valid]) =>
    COMMON_INVALID.map(([label, build]) => [name, label, run, build(valid)] as const),
  );

  it.each(CASES)(
    '%s refuse une saisie invalide (%s) sans consommer le compteur ni écrire',
    async (_name, _label, run, input) => {
      // Act
      const result = await run(input);

      // Assert
      expect(result).toEqual({ outcome: 'invalid_input' });
      expect(doubles.calls.filter((call) => REACTION_PORT_CALLS.test(call))).toEqual([]);
    },
  );

  it.each([
    ['mot en clair', { comment: 'merci' }],
    ['emoji en clair', { emoji: '❤️' }],
    ['révision 0', { revision: 0 }],
    ['révision 2^31', { revision: 2_147_483_648 }],
    ['scellé de 2 095 octets', { sealedForSender: encoded(2095, 1) }],
    ['scellé de l’auteur de 2 097 octets', { sealedForAuthor: encoded(2097, 1) }],
    ['signature de 63 octets', { signature: encoded(63, 1) }],
  ])('reactToItem refuse %s sans consommer le compteur ni écrire', async (_label, override) => {
    // Act
    const result = await reactToItem(doubles.dependencies, TEST_CONTEXT, {
      ...REACT_INPUT,
      ...override,
    });

    // Assert
    expect(result).toEqual({ outcome: 'invalid_input' });
    expect(doubles.calls.filter((call) => REACTION_PORT_CALLS.test(call))).toEqual([]);
  });
});

describe('écritures : compteur calendar_change par IP', () => {
  it.each(WRITES)(
    '%s consomme une fois le compteur de l’IP AVANT l’écriture',
    async (_name, run, valid, storeCall) => {
      // Act
      const result = await run(valid);

      // Assert
      expect(result).toEqual({ outcome: 'done' });
      const consume = doubles.calls.indexOf(CONSUME_CALENDAR_IP);
      const write = doubles.calls.indexOf(storeCall);
      expect(consume, `appels : ${doubles.calls.join(' | ')}`).toBeGreaterThanOrEqual(0);
      expect(write).toBeGreaterThan(consume);
      expect(doubles.calls.filter((call) => call.startsWith('limiter.'))).toEqual([
        CONSUME_CALENDAR_IP,
      ]);
    },
  );

  it.each(WRITES)(
    '%s refuse (throttled) une IP au quota épuisé, sans écrire',
    async (_n, run, valid) => {
      // Arrange
      doubles.auth.settings.locked.add(lockKey('calendar_change', 'ip', IP_SUBJECT));

      // Act
      const result = await run(valid);

      // Assert
      expect(result).toEqual({ outcome: 'throttled' });
      expect(doubles.calls.filter((call) => call.startsWith('reactions.'))).toEqual([]);
    },
  );

  it.each(WRITES)(
    '%s refuse (unavailable) si le compteur ne répond pas, sans écrire',
    async (_n, run, valid) => {
      // Arrange
      doubles.auth.settings.limiterFailsOn = 'consume';

      // Act
      const result = await run(valid);

      // Assert
      expect(result).toEqual({ outcome: 'unavailable' });
      expect(doubles.calls.filter((call) => call.startsWith('reactions.'))).toEqual([]);
      expect(technicalEvents()).toEqual(['attempt_limiter_unavailable']);
    },
  );

  it.each([
    ['readMyReaction', () => readMyReaction(doubles.dependencies, ITEM_ID)],
    ['listCalendarReactions', () => listCalendarReactions(doubles.dependencies, CALENDAR_ID)],
  ])('%s ne consomme jamais le compteur', async (_n, run) => {
    // Act
    await run();

    // Assert
    expect(doubles.calls.filter((call) => call.startsWith('limiter.'))).toEqual([]);
  });
});

describe('reactToItem : écriture et traduction', () => {
  it('passe la session vérifiée et les octets décodés au port', async () => {
    // Act
    await reactToItem(doubles.dependencies, TEST_CONTEXT, REACT_INPUT);

    // Assert
    expect(doubles.store.write).toHaveBeenCalledTimes(1);
    const [session, input] = doubles.store.write.mock.calls[0] ?? [];
    expect(session).toEqual(TEST_SESSION);
    expect(input?.itemId).toBe(ITEM_ID);
    expect(input?.revision).toBe(1);
    expect(input?.sealedForSender).toBeInstanceOf(Uint8Array);
    expect(input?.sealedForSender).toHaveLength(SEALED_ITEM_REACTION_BYTES);
    expect(input?.signature).toHaveLength(64);
  });

  it.each<[ReactionWriteResult, string]>([
    ['done', 'done'],
    ['not_found', 'not_found'],
    ['forbidden', 'forbidden'],
    ['stale', 'stale'],
    ['invalid_input', 'invalid_input'],
    ['failed', 'unavailable'],
  ])('traduit le résultat %s en %s', async (writeResult, outcome) => {
    // Arrange
    doubles.settings.writeResult = writeResult;

    // Act
    const result = await reactToItem(doubles.dependencies, TEST_CONTEXT, REACT_INPUT);

    // Assert
    expect(result).toEqual({ outcome });
  });
});

describe('removeItemReaction : tombe signée et traduction', () => {
  it('passe la session vérifiée, la révision et la signature décodée au port', async () => {
    // Act
    await removeItemReaction(doubles.dependencies, TEST_CONTEXT, REMOVE_INPUT);

    // Assert
    expect(doubles.store.remove).toHaveBeenCalledTimes(1);
    const [session, input] = doubles.store.remove.mock.calls[0] ?? [];
    expect(session).toEqual(TEST_SESSION);
    expect(input?.itemId).toBe(ITEM_ID);
    expect(input?.revision).toBe(3);
    expect(input?.signature).toBeInstanceOf(Uint8Array);
    expect(input?.signature).toHaveLength(64);
  });

  it.each([
    ['révision 1 (une tombe suit toujours une réaction)', { revision: 1 }],
    ['révision 0', { revision: 0 }],
    ['révision 2^31', { revision: 2_147_483_648 }],
    ['révision absente', { revision: undefined }],
    ['signature absente', { signature: undefined }],
    ['signature de 63 octets', { signature: encoded(63, 4) }],
    ['scellé glissé dans le corps', { sealedForSender: encoded(SEALED_ITEM_REACTION_BYTES, 1) }],
  ])('refuse %s sans consommer le compteur ni écrire', async (_label, override) => {
    // Act
    const result = await removeItemReaction(doubles.dependencies, TEST_CONTEXT, {
      ...REMOVE_INPUT,
      ...override,
    });

    // Assert
    expect(result).toEqual({ outcome: 'invalid_input' });
    expect(doubles.calls.filter((call) => REACTION_PORT_CALLS.test(call))).toEqual([]);
  });

  it.each<[ReactionWriteResult, string]>([
    ['done', 'done'],
    ['not_found', 'not_found'],
    ['forbidden', 'forbidden'],
    ['stale', 'stale'],
    ['invalid_input', 'invalid_input'],
    ['failed', 'unavailable'],
  ])('traduit le résultat %s en %s', async (removeResult, outcome) => {
    // Arrange
    doubles.settings.removeResult = removeResult;

    // Act
    const result = await removeItemReaction(doubles.dependencies, TEST_CONTEXT, REMOVE_INPUT);

    // Assert
    expect(result).toEqual({ outcome });
  });
});

describe('readMyReaction', () => {
  it('rend null quand il n’y a pas de réaction (none)', async () => {
    // Act
    const result = await readMyReaction(doubles.dependencies, ITEM_ID);

    // Assert
    expect(result).toEqual({ outcome: 'found', reaction: null });
    expect(doubles.store.readMine).toHaveBeenCalledWith(TEST_SESSION, ITEM_ID);
  });

  it('rend ma réaction telle que lue', async () => {
    // Arrange
    const mine = storedReaction(TEST_SESSION.userId);
    doubles.settings.mine = mine;

    // Act
    const result = await readMyReaction(doubles.dependencies, ITEM_ID);

    // Assert
    expect(result).toEqual({ outcome: 'found', reaction: mine });
  });

  it('rend unavailable si la base ne répond pas', async () => {
    // Arrange
    doubles.settings.mine = null;

    // Act & Assert
    expect(await readMyReaction(doubles.dependencies, ITEM_ID)).toEqual({ outcome: 'unavailable' });
  });

  it.each([
    ['non UUID', 'pas-un-uuid'],
    ['UUID v4', '5f0c7d1e-2a3b-4c5d-8e9f-0a1b2c3d4e5f'],
    ['objet', { itemId: ITEM_ID }],
  ])('refuse un identifiant %s sans rien lire', async (_label, itemId) => {
    // Act
    const result = await readMyReaction(doubles.dependencies, itemId);

    // Assert
    expect(result).toEqual({ outcome: 'invalid_input' });
    expect(doubles.calls.filter((call) => call.startsWith('reactions.'))).toEqual([]);
  });
});

describe('listCalendarReactions', () => {
  it('rend les réactions lues pour la session', async () => {
    // Arrange
    const list = [storedReaction(OTHER_ACCOUNT_ID)];
    doubles.settings.list = list;

    // Act
    const result = await listCalendarReactions(doubles.dependencies, CALENDAR_ID);

    // Assert
    expect(result).toEqual({ outcome: 'listed', reactions: list });
    expect(doubles.store.listForSender).toHaveBeenCalledWith(TEST_SESSION, CALENDAR_ID);
  });

  it('rend une liste vide sans la confondre avec une panne', async () => {
    expect(await listCalendarReactions(doubles.dependencies, CALENDAR_ID)).toEqual({
      outcome: 'listed',
      reactions: [],
    });
  });

  it('rend unavailable si la base ne répond pas', async () => {
    // Arrange
    doubles.settings.list = null;

    // Act & Assert
    expect(await listCalendarReactions(doubles.dependencies, CALENDAR_ID)).toEqual({
      outcome: 'unavailable',
    });
  });

  it('refuse un calendrier mal formé sans rien lire', async () => {
    // Act
    const result = await listCalendarReactions(doubles.dependencies, 'pas-un-uuid');

    // Assert
    expect(result).toEqual({ outcome: 'invalid_input' });
    expect(doubles.calls.filter((call) => call.startsWith('reactions.'))).toEqual([]);
  });
});
