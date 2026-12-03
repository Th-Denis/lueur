/**
 * Tests des cas d'usage des photos d'un calendrier (étape 5c-2, ADR 0017),
 * avec des doublures (aucun réseau, aucune base, aucun stockage).
 *
 * Règles protégées :
 * - contrôles communs, refus fermé : sans session → `not_signed_in` ; compte
 *   MFA en `aal1` → `mfa_required` ; état MFA illisible → `unavailable` ;
 *   aucun autre port appelé ensuite (ni lecture, ni compteur, ni corps lu) ;
 * - Zod strict (règle 13) AVANT tout compteur, toute lecture et toute
 *   écriture : une saisie invalide, ou une identité glissée dans le corps,
 *   donne `invalid_input` (ou `rejected` pour le dépôt) sans consommer le
 *   compteur ;
 * - compteur `calendar_change` par IP : consommé une fois AVANT chaque
 *   écriture, et, pour le retrait et le dépôt d'un fichier, AVANT même la
 *   lecture de l'item ; verrouillé → `throttled` ; en panne → `unavailable` ;
 *   jamais pour une lecture ;
 * - chaque `ItemWriteResult` traduit en issue fermée ; `failed` →
 *   `unavailable` ;
 * - purges (ADR 0017, D4) : planifiées APRÈS la réponse (`background`),
 *   jamais exécutées pendant ; remplacement confirmé (révision > 1) → purge
 *   des autres révisions avec `keep` = révision confirmée ; création
 *   confirmée (révision 1) ou échec → aucune purge ; lecture de l'item en
 *   panne → code technique anonyme, la confirmation reste `done` ; retrait :
 *   l'item est lu AVANT (son calendrier forme le chemin), `not_found` sans
 *   appel du writer, purge de TOUT (`null`) seulement après `done`, jamais
 *   pour une case figée ;
 * - dépôt d'un fichier (N6) : item absent, d'un autre compte, déjà prêt ou à
 *   une autre révision → même `rejected`, SANS lire le corps ; corps lu avec
 *   la taille annoncée pour plafond, jamais plus que le plafond du type
 *   (ADR 0037) : fichier principal à 25 Mio + 41 pour une photo et à 50 Mio
 *   + 41 pour une vidéo, miniature toujours à 25 Mio + 41 ; taille reçue différente → `rejected`
 *   sans dépôt ; fichier déjà présent → `conflict` (jamais remplacé) ; panne
 *   → `unavailable` ;
 * - compteur `media_upload` PAR COMPTE (étape 8a, ADR 0022, D4), sujet
 *   `account:<compte>` : consommé APRÈS le compteur IP et AVANT la lecture
 *   de l'item et du corps ; compte verrouillé (IP libre) → `throttled` sans
 *   lecture ni dépôt ; IP verrouillée → compteur du compte NON consommé ;
 *   `AttemptLimiterError` → `unavailable` et `attempt_limiter_unavailable` ;
 *   autre erreur propagée ;
 * - type de média (ADR 0037) : `photo` ou `video` transmis tel quel au
 *   writer, à la création comme au remplacement ; type absent au
 *   remplacement, photo ou miniature au-delà de 25 Mio + 41 → `invalid_input`
 *   sans compteur ni écriture ;
 * - lecture : identifiant non UUID v7 → `not_found` sans lecture ; items
 *   triés par date d'ouverture puis par identifiant.
 */
import { bytesToBase64Url, MAX_MEDIA_ENVELOPE_BYTES, MAX_VIDEO_ENVELOPE_BYTES } from '@lueur/core';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import {
  KNOWN_FACTOR_ID,
  lockKey,
  TEST_CONTEXT,
  TEST_SESSION,
} from '../../auth/application/test-doubles';
import {
  addItemKeys,
  confirmItemUpload,
  createItem,
  deleteItem,
  listItems,
  replaceItem,
  uploadItemMedia,
  type ReceivedMedia,
} from './item-management';
import { AttemptLimiterError } from '../../../server/security/attempt-limiter';
import type { ItemWriteResult } from './item-ports';
import {
  createItemDoubles,
  ITEM_ID,
  ownedItem,
  PENDING_ITEM,
  type ItemDoubles,
} from './item-test-doubles';
import { CALENDAR_ID, RECIPIENT_ID } from './test-doubles';

/** Sujet IP du contexte de test. */
const IP_SUBJECT = `ip:${TEST_CONTEXT.clientIp}`;
/** Réservation attendue sur le compteur des calendriers. */
const CONSUME_CALENDAR_IP = `limiter.consume calendar_change/ip/${IP_SUBJECT}`;
/** Compteur des dépôts par compte (étape 8a, ADR 0022, D4). */
const CONSUME_UPLOAD_ACCOUNT = `limiter.consume media_upload/identifier/account:${TEST_SESSION.userId}`;
/** Appels des ports propres aux photos (aucun ne doit suivre un refus commun). */
const ITEM_PORT_CALLS = /^(directory\.|writer\.|media\.|limiter\.|background\.|slots\.)/;
/** Autre calendrier (chemin des fichiers lu sur l'item, jamais deviné). */
const OTHER_CALENDAR_ID = '0190f0f0-0000-7000-8000-0000000000d9';

/**
 * Octets de test distincts par graine.
 *
 * @param length - Taille.
 * @param seed - Graine.
 * @returns Les octets.
 */
const bytes = (length: number, seed: number) =>
  Uint8Array.from({ length }, (_v, i) => (i * 5 + seed) % 256);

/** Champs d'une révision (empreintes et tailles). */
const MEDIA = {
  photoHash: bytesToBase64Url(bytes(32, 1)),
  thumbnailHash: bytesToBase64Url(bytes(32, 2)),
  photoSize: 1_041,
  thumbnailSize: 141,
};
/** Accès du propriétaire et d'un destinataire. */
const GRANTS = [
  {
    recipientId: TEST_SESSION.userId,
    wrappedKey: bytesToBase64Url(bytes(80, 3)),
    signature: bytesToBase64Url(bytes(64, 4)),
  },
  {
    recipientId: RECIPIENT_ID,
    wrappedKey: bytesToBase64Url(bytes(80, 5)),
    signature: bytesToBase64Url(bytes(64, 6)),
  },
];

/** Saisies valides des écritures. */
const CREATE_INPUT = {
  calendarId: CALENDAR_ID,
  itemId: ITEM_ID,
  revealLocal: '2026-12-01T08:00:00',
  mediaType: 'photo',
  ...MEDIA,
  grants: GRANTS,
};
const REPLACE_INPUT = {
  itemId: ITEM_ID,
  revision: 2,
  mediaType: 'photo',
  ...MEDIA,
  grants: GRANTS,
};
const CONFIRM_INPUT = { itemId: ITEM_ID, revision: 1 };
const DELETE_INPUT = { itemId: ITEM_ID };
const ADD_KEYS_INPUT = {
  calendarId: CALENDAR_ID,
  recipientId: RECIPIENT_ID,
  keys: [
    {
      itemId: ITEM_ID,
      revision: 1,
      wrappedKey: bytesToBase64Url(bytes(80, 7)),
      signature: bytesToBase64Url(bytes(64, 8)),
    },
  ],
};
/** Adresse valide d'un dépôt (révision en texte, comme dans le chemin). */
const PHOTO_TARGET = { itemId: ITEM_ID, revision: '1', part: 'photo' };

let doubles: ItemDoubles;
let technicalOutput: MockInstance<typeof console.warn>[];

beforeEach(() => {
  doubles = createItemDoubles();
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
 * Corps reçu de test : note ses lectures dans le journal commun.
 *
 * @param body - Octets renvoyés (`null` : dépassement ou corps absent).
 * @returns Le corps et sa fonction de lecture espionnée.
 */
function receivedMedia(body: Uint8Array | null): ReceivedMedia & {
  read: MockInstance<ReceivedMedia['read']>;
} {
  return {
    read: vi.fn((maxBytes: number) => {
      doubles.calls.push(`body.read ${String(maxBytes)}`);
      return Promise.resolve(body);
    }),
  };
}

/** Écriture : nom, appel avec une saisie donnée, saisie valide, appel attendu au writer. */
type WriteCase = readonly [
  string,
  (input: unknown) => ReturnType<typeof createItem>,
  Record<string, unknown>,
  string,
];

/** Les cinq écritures. */
const WRITES: readonly WriteCase[] = [
  [
    'createItem',
    (input) => createItem(doubles.dependencies, TEST_CONTEXT, input),
    CREATE_INPUT,
    'writer.createItem',
  ],
  [
    'replaceItem',
    (input) => replaceItem(doubles.dependencies, TEST_CONTEXT, input),
    REPLACE_INPUT,
    'writer.replaceItem',
  ],
  [
    'confirmItemUpload',
    (input) => confirmItemUpload(doubles.dependencies, TEST_CONTEXT, input),
    CONFIRM_INPUT,
    'writer.confirmUpload',
  ],
  [
    'deleteItem',
    (input) => deleteItem(doubles.dependencies, TEST_CONTEXT, input),
    DELETE_INPUT,
    'writer.deleteItem',
  ],
  [
    'addItemKeys',
    (input) => addItemKeys(doubles.dependencies, TEST_CONTEXT, input),
    ADD_KEYS_INPUT,
    'writer.addItemKeys',
  ],
];

/** Toutes les opérations, appelées avec une entrée valide. */
const OPERATIONS = [
  ['listItems', () => listItems(doubles.dependencies, CALENDAR_ID)],
  [
    'uploadItemMedia',
    () =>
      uploadItemMedia(
        doubles.dependencies,
        TEST_CONTEXT,
        PHOTO_TARGET,
        receivedMedia(bytes(1_041, 0)),
      ),
  ],
  ...WRITES.map(([name, run, input]) => [name, () => run(input)] as const),
] as const;

describe('contrôles communs (session, étape MFA)', () => {
  it.each(OPERATIONS)(
    '%s refuse sans session, sans appeler aucun autre port ni lire le corps',
    async (_name, run) => {
      // Arrange
      doubles.auth.settings.currentSession = null;

      // Act
      const result = await run();

      // Assert
      expect(result).toEqual({ outcome: 'not_signed_in' });
      expect(doubles.calls).toEqual(['auth.getVerifiedSession']);
    },
  );

  it.each(OPERATIONS)(
    '%s refuse un compte MFA en aal1 (mfa_required), sans appeler aucun autre port',
    async (_name, run) => {
      // Arrange
      doubles.auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];

      // Act
      const result = await run();

      // Assert
      expect(result).toEqual({ outcome: 'mfa_required' });
      expect(
        doubles.calls.filter((call) => ITEM_PORT_CALLS.test(call) || call.startsWith('body.')),
      ).toEqual([]);
    },
  );

  it.each(OPERATIONS)(
    '%s refuse (unavailable) si l’état de la MFA est illisible : refus fermé',
    async (_name, run) => {
      // Arrange
      doubles.auth.settings.totpFactors = null;

      // Act
      const result = await run();

      // Assert
      expect(result).toEqual({ outcome: 'unavailable' });
      expect(doubles.calls).toEqual(['auth.getVerifiedSession', 'auth.listTotpFactors']);
    },
  );

  it.each(OPERATIONS)('%s est permise à un compte MFA en aal2', async (_name, run) => {
    // Arrange
    doubles.auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];
    doubles.auth.settings.currentSession = { ...TEST_SESSION, assuranceLevel: 'aal2' };

    // Act
    const result = await run();

    // Assert
    expect(['listed', 'stored', 'done']).toContain(result.outcome);
  });
});

describe('écritures : validation Zod avant tout compteur', () => {
  /** Saisies invalides communes, déclinées pour chaque écriture. */
  const INVALID_VARIANTS: readonly [string, (valid: Record<string, unknown>) => unknown][] = [
    ['corps non objet', () => 'photo'],
    ['corps null', () => null],
    ['item non UUID v7', (valid) => ({ ...valid, itemId: 'pas-un-uuid' })],
    ['expéditeur glissé dans le corps', (valid) => ({ ...valid, senderId: TEST_SESSION.userId })],
    ['identité glissée dans le corps', (valid) => ({ ...valid, userId: TEST_SESSION.userId })],
    ['session glissée dans le corps', (valid) => ({ ...valid, sessionId: TEST_SESSION.sessionId })],
  ];

  const CASES = WRITES.flatMap(([name, run, valid]) =>
    INVALID_VARIANTS.map(([label, build]) => [name, label, run, build(valid)] as const),
  );

  it.each(CASES)(
    '%s refuse une saisie invalide (%s) sans compter, lire ni écrire',
    async (_name, _label, run, input) => {
      // Act
      const result = await run(input);

      // Assert
      expect(result).toEqual({ outcome: 'invalid_input' });
      expect(doubles.calls.filter((call) => ITEM_PORT_CALLS.test(call))).toEqual([]);
    },
  );

  it.each([
    [
      'createItem (date avec fuseau)',
      () =>
        createItem(doubles.dependencies, TEST_CONTEXT, {
          ...CREATE_INPUT,
          revealLocal: '2026-12-01T08:00:00Z',
        }),
    ],
    [
      'createItem (accès en double)',
      () =>
        createItem(doubles.dependencies, TEST_CONTEXT, {
          ...CREATE_INPUT,
          grants: [GRANTS[0], GRANTS[0]],
        }),
    ],
    [
      'replaceItem (révision 1)',
      () => replaceItem(doubles.dependencies, TEST_CONTEXT, { ...REPLACE_INPUT, revision: 1 }),
    ],
    [
      'confirmItemUpload (révision 0)',
      () => confirmItemUpload(doubles.dependencies, TEST_CONTEXT, { itemId: ITEM_ID, revision: 0 }),
    ],
    [
      'addItemKeys (aucun accès)',
      () => addItemKeys(doubles.dependencies, TEST_CONTEXT, { ...ADD_KEYS_INPUT, keys: [] }),
    ],
  ] as const)('%s : forme refusée, sans compter ni écrire', async (_label, run) => {
    // Act
    const result = await run();

    // Assert
    expect(result).toEqual({ outcome: 'invalid_input' });
    expect(doubles.calls.filter((call) => ITEM_PORT_CALLS.test(call))).toEqual([]);
  });
});

describe('écritures : compteur calendar_change par IP', () => {
  it.each(WRITES)(
    '%s consomme une fois le compteur de l’IP AVANT toute lecture et toute écriture',
    async (_name, run, valid, writerCall) => {
      // Act
      const result = await run(valid);

      // Assert
      expect(result).toEqual({ outcome: 'done' });
      const consume = doubles.calls.indexOf(CONSUME_CALENDAR_IP);
      const firstPortCall = doubles.calls.findIndex((call) => /^(directory\.|writer\.)/.test(call));
      expect(consume, `appels : ${doubles.calls.join(' | ')}`).toBeGreaterThanOrEqual(0);
      expect(firstPortCall).toBeGreaterThan(consume);
      expect(doubles.calls).toContain(writerCall);
      expect(doubles.calls.filter((call) => call.startsWith('limiter.'))).toEqual([
        CONSUME_CALENDAR_IP,
      ]);
    },
  );

  it.each(WRITES)(
    '%s refuse (throttled) quand l’IP a épuisé son quota, sans lire ni écrire',
    async (_name, run, valid) => {
      // Arrange
      doubles.auth.settings.locked.add(lockKey('calendar_change', 'ip', IP_SUBJECT));

      // Act
      const result = await run(valid);

      // Assert
      expect(result).toEqual({ outcome: 'throttled' });
      expect(
        doubles.calls.filter((call) => /^(directory\.|writer\.|background\.)/.test(call)),
      ).toEqual([]);
    },
  );

  it.each(WRITES)(
    '%s refuse (unavailable) si le compteur ne répond pas : refus fermé, base jamais appelée',
    async (_name, run, valid) => {
      // Arrange
      doubles.auth.settings.limiterFailsOn = 'consume';

      // Act
      const result = await run(valid);

      // Assert
      expect(result).toEqual({ outcome: 'unavailable' });
      expect(doubles.calls.filter((call) => /^(directory\.|writer\.)/.test(call))).toEqual([]);
      expect(technicalEvents()).toEqual(['attempt_limiter_unavailable']);
    },
  );

  it('ne consomme jamais le compteur pour une lecture', async () => {
    // Act
    await listItems(doubles.dependencies, CALENDAR_ID);

    // Assert
    expect(doubles.calls.filter((call) => call.startsWith('limiter.'))).toEqual([]);
  });
});

describe('écritures : résultats de la base', () => {
  const RESULTS: readonly [ItemWriteResult, string][] = [
    ['done', 'done'],
    ['not_found', 'not_found'],
    ['forbidden', 'forbidden'],
    ['stale', 'stale'],
    ['frozen', 'frozen'],
    ['incomplete', 'incomplete'],
    ['limit_reached', 'limit_reached'],
    ['day_full', 'day_full'],
    ['invalid_input', 'invalid_input'],
    ['failed', 'unavailable'],
  ];

  const CASES = WRITES.flatMap(([name, run, valid]) =>
    RESULTS.map(([base, expected]) => [name, base, expected, run, valid] as const),
  );

  it.each(CASES)(
    '%s traduit le résultat %s de la base en %s',
    async (_name, base, expected, run, valid) => {
      // Arrange
      doubles.settings.writeResult = base;

      // Act
      const result = await run(valid);

      // Assert
      expect(result).toEqual({ outcome: expected });
    },
  );
});

describe('écritures : identité tirée de la session, octets décodés', () => {
  it('createItem transmet la session, la date, les champs décodés et les accès dans l’ordre', async () => {
    // Act
    await createItem(doubles.dependencies, TEST_CONTEXT, CREATE_INPUT);

    // Assert
    expect(doubles.writer.createItem).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION,
      CALENDAR_ID,
      ITEM_ID,
      '2026-12-01T08:00:00',
      {
        mediaType: 'photo',
        photoHash: bytes(32, 1),
        thumbnailHash: bytes(32, 2),
        photoSize: 1_041,
        thumbnailSize: 141,
      },
      [
        { recipientId: TEST_SESSION.userId, wrappedKey: bytes(80, 3), signature: bytes(64, 4) },
        { recipientId: RECIPIENT_ID, wrappedKey: bytes(80, 5), signature: bytes(64, 6) },
      ],
    );
  });

  it('replaceItem transmet la révision, les champs décodés et les accès', async () => {
    // Act
    await replaceItem(doubles.dependencies, TEST_CONTEXT, REPLACE_INPUT);

    // Assert
    expect(doubles.writer.replaceItem).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION,
      ITEM_ID,
      2,
      {
        mediaType: 'photo',
        photoHash: bytes(32, 1),
        thumbnailHash: bytes(32, 2),
        photoSize: 1_041,
        thumbnailSize: 141,
      },
      [
        { recipientId: TEST_SESSION.userId, wrappedKey: bytes(80, 3), signature: bytes(64, 4) },
        { recipientId: RECIPIENT_ID, wrappedKey: bytes(80, 5), signature: bytes(64, 6) },
      ],
    );
  });

  it.each([
    ['createItem', 'writer.createItem', CREATE_INPUT],
    ['replaceItem', 'writer.replaceItem', REPLACE_INPUT],
  ] as const)(
    '%s transmet le type video et accepte une vidéo de 50 Mio + 41 octets',
    async (name, _call, valid) => {
      // Arrange
      const input = { ...valid, mediaType: 'video', photoSize: MAX_VIDEO_ENVELOPE_BYTES };
      const run = name === 'createItem' ? createItem : replaceItem;

      // Act
      const result = await run(doubles.dependencies, TEST_CONTEXT, input);

      // Assert
      expect(result).toEqual({ outcome: 'done' });
      const writer = name === 'createItem' ? doubles.writer.createItem : doubles.writer.replaceItem;
      const media: unknown = writer.mock.calls[0]?.at(-2);
      expect(media).toMatchObject({ mediaType: 'video', photoSize: MAX_VIDEO_ENVELOPE_BYTES });
    },
  );

  it.each([
    ['createItem', CREATE_INPUT],
    ['replaceItem', REPLACE_INPUT],
  ] as const)(
    '%s refuse une photo de 25 Mio + 42 octets et une miniature de vidéo de 25 Mio + 42 octets, sans compter ni écrire',
    async (name, valid) => {
      // Arrange
      const run = name === 'createItem' ? createItem : replaceItem;
      const oversized = [
        { ...valid, mediaType: 'photo', photoSize: MAX_MEDIA_ENVELOPE_BYTES + 1 },
        { ...valid, mediaType: 'video', thumbnailSize: MAX_MEDIA_ENVELOPE_BYTES + 1 },
      ];

      // Act + Assert
      for (const input of oversized) {
        await expect(run(doubles.dependencies, TEST_CONTEXT, input)).resolves.toEqual({
          outcome: 'invalid_input',
        });
      }
      expect(doubles.calls.filter((call) => ITEM_PORT_CALLS.test(call))).toEqual([]);
    },
  );

  it('replaceItem refuse un remplacement sans type de média, sans compter ni écrire', async () => {
    // Arrange
    const withoutType = Object.fromEntries(
      Object.entries(REPLACE_INPUT).filter(([key]) => key !== 'mediaType'),
    );

    // Act
    const result = await replaceItem(doubles.dependencies, TEST_CONTEXT, withoutType);

    // Assert
    expect(result).toEqual({ outcome: 'invalid_input' });
    expect(doubles.calls.filter((call) => ITEM_PORT_CALLS.test(call))).toEqual([]);
  });

  it('addItemKeys transmet le calendrier, le destinataire et les accès décodés', async () => {
    // Act
    await addItemKeys(doubles.dependencies, TEST_CONTEXT, ADD_KEYS_INPUT);

    // Assert
    expect(doubles.writer.addItemKeys).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION,
      CALENDAR_ID,
      RECIPIENT_ID,
      [{ itemId: ITEM_ID, revision: 1, wrappedKey: bytes(80, 7), signature: bytes(64, 8) }],
    );
  });

  it('confirmItemUpload et deleteItem transmettent la session vérifiée', async () => {
    // Act
    await confirmItemUpload(doubles.dependencies, TEST_CONTEXT, CONFIRM_INPUT);
    await deleteItem(doubles.dependencies, TEST_CONTEXT, DELETE_INPUT);

    // Assert
    expect(doubles.writer.confirmUpload).toHaveBeenCalledExactlyOnceWith(TEST_SESSION, ITEM_ID, 1);
    expect(doubles.writer.deleteItem).toHaveBeenCalledExactlyOnceWith(TEST_SESSION, ITEM_ID);
    expect(doubles.directory.readOwned).toHaveBeenCalledExactlyOnceWith(TEST_SESSION, ITEM_ID);
  });
});

describe('confirmItemUpload : purge des révisions remplacées', () => {
  it('ne lit rien et ne purge rien après la confirmation d’une création (révision 1)', async () => {
    // Act
    const result = await confirmItemUpload(doubles.dependencies, TEST_CONTEXT, CONFIRM_INPUT);
    await doubles.runScheduledTasks();

    // Assert
    expect(result).toEqual({ outcome: 'done' });
    expect(doubles.directory.readOwned).not.toHaveBeenCalled();
    expect(doubles.background.schedule).not.toHaveBeenCalled();
    expect(doubles.media.purge).not.toHaveBeenCalled();
  });

  it('planifie après la réponse la purge des autres révisions, en gardant la révision confirmée', async () => {
    // Arrange : le calendrier du chemin vient de l'item lu.
    doubles.settings.item = {
      ...PENDING_ITEM,
      calendarId: OTHER_CALENDAR_ID,
      revision: 3,
      status: 'ready',
    };

    // Act
    const result = await confirmItemUpload(doubles.dependencies, TEST_CONTEXT, {
      itemId: ITEM_ID,
      revision: 3,
    });

    // Assert : rien n'est supprimé avant la réponse.
    expect(result).toEqual({ outcome: 'done' });
    expect(doubles.background.schedule).toHaveBeenCalledOnce();
    expect(doubles.media.purge).not.toHaveBeenCalled();
    expect(doubles.calls.indexOf('writer.confirmUpload')).toBeLessThan(
      doubles.calls.indexOf(`directory.readOwned ${ITEM_ID}`),
    );

    // Act : après la réponse.
    await doubles.runScheduledTasks();

    // Assert
    expect(doubles.media.purge).toHaveBeenCalledExactlyOnceWith(OTHER_CALENDAR_ID, ITEM_ID, 3);
  });

  it.each([
    'not_found',
    'forbidden',
    'stale',
    'frozen',
    'incomplete',
    'limit_reached',
    'day_full',
    'invalid_input',
    'failed',
  ] as const)('ne purge rien si la confirmation renvoie %s', async (base) => {
    // Arrange
    doubles.settings.writeResult = base;

    // Act
    await confirmItemUpload(doubles.dependencies, TEST_CONTEXT, { itemId: ITEM_ID, revision: 2 });
    await doubles.runScheduledTasks();

    // Assert
    expect(doubles.directory.readOwned).not.toHaveBeenCalled();
    expect(doubles.media.purge).not.toHaveBeenCalled();
  });

  it('ne planifie aucune purge si l’item a changé de révision entre-temps (N1)', async () => {
    // Arrange : confirmation de la révision 2, mais l'item est déjà en révision 3
    // (remplacement depuis un autre onglet) : purger « tout sauf 2 » effacerait la 3.
    doubles.settings.item = { ...PENDING_ITEM, revision: 3 };

    // Act
    const result = await confirmItemUpload(doubles.dependencies, TEST_CONTEXT, {
      itemId: ITEM_ID,
      revision: 2,
    });
    await doubles.runScheduledTasks();

    // Assert
    expect(result).toEqual({ outcome: 'done' });
    expect(doubles.background.schedule).not.toHaveBeenCalled();
    expect(doubles.media.purge).not.toHaveBeenCalled();
    expect(technicalEvents()).toEqual([]);
  });

  it.each([
    ['en panne', null],
    ['introuvable', 'not_found'],
  ] as const)(
    'confirme quand même si l’item est %s à la relecture, avec un code technique anonyme',
    async (_label, item) => {
      // Arrange
      doubles.settings.item = item;

      // Act
      const result = await confirmItemUpload(doubles.dependencies, TEST_CONTEXT, {
        itemId: ITEM_ID,
        revision: 2,
      });
      await doubles.runScheduledTasks();

      // Assert : la confirmation a réussi ; la purge est laissée à l'étape 8.
      expect(result).toEqual({ outcome: 'done' });
      expect(doubles.background.schedule).not.toHaveBeenCalled();
      expect(doubles.media.purge).not.toHaveBeenCalled();
      expect(technicalEvents()).toEqual(['media_purge_failed']);
      expect(JSON.stringify(technicalOutput.map((spy) => spy.mock.calls))).not.toContain(ITEM_ID);
    },
  );
});

describe('deleteItem : lecture avant retrait, purge de tous les fichiers', () => {
  it('lit l’item APRÈS le compteur et AVANT le retrait, puis planifie la purge de tout', async () => {
    // Arrange
    doubles.settings.item = { ...PENDING_ITEM, calendarId: OTHER_CALENDAR_ID, status: 'ready' };

    // Act
    const result = await deleteItem(doubles.dependencies, TEST_CONTEXT, DELETE_INPUT);

    // Assert : ordre compteur → lecture → retrait → planification.
    expect(result).toEqual({ outcome: 'done' });
    expect(doubles.calls.filter((call) => ITEM_PORT_CALLS.test(call))).toEqual([
      CONSUME_CALENDAR_IP,
      `directory.readOwned ${ITEM_ID}`,
      'writer.deleteItem',
      'background.schedule',
    ]);
    expect(doubles.media.purge).not.toHaveBeenCalled();

    // Act : après la réponse.
    await doubles.runScheduledTasks();

    // Assert : tous les fichiers, chemin tiré de l'item lu.
    expect(doubles.media.purge).toHaveBeenCalledExactlyOnceWith(OTHER_CALENDAR_ID, ITEM_ID, null);
  });

  it('renvoie not_found sans appeler le writer pour un item absent ou d’un autre compte', async () => {
    // Arrange
    doubles.settings.item = 'not_found';

    // Act
    const result = await deleteItem(doubles.dependencies, TEST_CONTEXT, DELETE_INPUT);

    // Assert
    expect(result).toEqual({ outcome: 'not_found' });
    expect(doubles.writer.deleteItem).not.toHaveBeenCalled();
    expect(doubles.background.schedule).not.toHaveBeenCalled();
  });

  it('renvoie unavailable sans appeler le writer si l’item ne peut pas être lu', async () => {
    // Arrange
    doubles.settings.item = null;

    // Act
    const result = await deleteItem(doubles.dependencies, TEST_CONTEXT, DELETE_INPUT);

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.writer.deleteItem).not.toHaveBeenCalled();
  });

  it.each(['frozen', 'not_found', 'forbidden', 'stale', 'failed'] as const)(
    'ne purge rien si le retrait renvoie %s (une case figée garde ses fichiers)',
    async (base) => {
      // Arrange
      doubles.settings.writeResult = base;

      // Act
      await deleteItem(doubles.dependencies, TEST_CONTEXT, DELETE_INPUT);
      await doubles.runScheduledTasks();

      // Assert
      expect(doubles.background.schedule).not.toHaveBeenCalled();
      expect(doubles.media.purge).not.toHaveBeenCalled();
    },
  );
});

describe('uploadItemMedia : dépôt d’un fichier chiffré (N6)', () => {
  it('vérifie l’item, lit le corps avec la taille annoncée pour plafond, puis dépose', async () => {
    // Arrange
    const body = receivedMedia(bytes(PENDING_ITEM.photoSize, 9));

    // Act
    const result = await uploadItemMedia(doubles.dependencies, TEST_CONTEXT, PHOTO_TARGET, body);

    // Assert : ordre compteurs (IP, compte) → lecture de l'item → place → corps → dépôt → place rendue.
    expect(result).toEqual({ outcome: 'stored' });
    expect(
      doubles.calls.filter((call) => ITEM_PORT_CALLS.test(call) || call.startsWith('body.')),
    ).toEqual([
      CONSUME_CALENDAR_IP,
      CONSUME_UPLOAD_ACCOUNT,
      `directory.readOwned ${ITEM_ID}`,
      `slots.acquire ${TEST_SESSION.userId}`,
      `body.read ${String(PENDING_ITEM.photoSize)}`,
      `media.upload ${CALENDAR_ID}/${ITEM_ID}/1/photo`,
      'slots.release',
    ]);
    expect(doubles.heldSlots()).toBe(0);
    expect(doubles.media.upload).toHaveBeenCalledExactlyOnceWith(
      { calendarId: CALENDAR_ID, itemId: ITEM_ID, revision: 1, part: 'photo' },
      bytes(PENDING_ITEM.photoSize, 9),
    );
  });

  it('plafonne la lecture de la miniature à la taille annoncée pour la miniature', async () => {
    // Arrange
    const body = receivedMedia(bytes(PENDING_ITEM.thumbnailSize, 9));

    // Act
    const result = await uploadItemMedia(
      doubles.dependencies,
      TEST_CONTEXT,
      { ...PHOTO_TARGET, part: 'thumbnail' },
      body,
    );

    // Assert
    expect(result).toEqual({ outcome: 'stored' });
    expect(body.read).toHaveBeenCalledExactlyOnceWith(PENDING_ITEM.thumbnailSize);
    expect(doubles.media.upload.mock.calls[0]?.[0]).toEqual({
      calendarId: CALENDAR_ID,
      itemId: ITEM_ID,
      revision: 1,
      part: 'thumbnail',
    });
  });

  it('photo : fichier principal borné à 25 Mio + 41 octets, même annoncé plus grand', async () => {
    // Arrange : photo annoncée entre 25 et 50 Mio (la base l'interdit déjà).
    doubles.settings.item = {
      ...PENDING_ITEM,
      mediaType: 'photo',
      photoSize: MAX_MEDIA_ENVELOPE_BYTES + 10,
    };
    const body = receivedMedia(null);

    // Act
    const result = await uploadItemMedia(doubles.dependencies, TEST_CONTEXT, PHOTO_TARGET, body);

    // Assert
    expect(result).toEqual({ outcome: 'rejected' });
    expect(body.read).toHaveBeenCalledExactlyOnceWith(MAX_MEDIA_ENVELOPE_BYTES);
    expect(doubles.media.upload).not.toHaveBeenCalled();
  });

  it('vidéo : ne lit jamais plus que le plafond vidéo pour le fichier principal', async () => {
    // Arrange : taille annoncée incohérente (la base l'interdit déjà).
    doubles.settings.item = {
      ...PENDING_ITEM,
      mediaType: 'video',
      photoSize: MAX_VIDEO_ENVELOPE_BYTES + 10,
    };
    const body = receivedMedia(null);

    // Act
    const result = await uploadItemMedia(doubles.dependencies, TEST_CONTEXT, PHOTO_TARGET, body);

    // Assert
    expect(result).toEqual({ outcome: 'rejected' });
    expect(body.read).toHaveBeenCalledExactlyOnceWith(MAX_VIDEO_ENVELOPE_BYTES);
    expect(doubles.media.upload).not.toHaveBeenCalled();
  });

  it('vidéo : lit en entier un fichier principal de 50 Mio + 41 octets', async () => {
    // Arrange
    doubles.settings.item = {
      ...PENDING_ITEM,
      mediaType: 'video',
      photoSize: MAX_VIDEO_ENVELOPE_BYTES,
    };
    const body = receivedMedia(new Uint8Array(MAX_VIDEO_ENVELOPE_BYTES));

    // Act
    const result = await uploadItemMedia(doubles.dependencies, TEST_CONTEXT, PHOTO_TARGET, body);

    // Assert
    expect(result).toEqual({ outcome: 'stored' });
    expect(body.read).toHaveBeenCalledExactlyOnceWith(MAX_VIDEO_ENVELOPE_BYTES);
  });

  it('ne lit jamais plus de 25 Mio + 41 octets pour une miniature, même annoncée plus grande', async () => {
    // Arrange : miniature de vidéo annoncée incohérente (la base l'interdit déjà).
    doubles.settings.item = {
      ...PENDING_ITEM,
      mediaType: 'video',
      thumbnailSize: MAX_VIDEO_ENVELOPE_BYTES,
    };
    const body = receivedMedia(null);

    // Act
    const result = await uploadItemMedia(
      doubles.dependencies,
      TEST_CONTEXT,
      { ...PHOTO_TARGET, part: 'thumbnail' },
      body,
    );

    // Assert
    expect(result).toEqual({ outcome: 'rejected' });
    expect(body.read).toHaveBeenCalledExactlyOnceWith(MAX_MEDIA_ENVELOPE_BYTES);
    expect(doubles.media.upload).not.toHaveBeenCalled();
  });

  it.each([
    ['absent ou d’un autre compte', 'not_found' as const, PHOTO_TARGET],
    ['déjà prêt', { ...PENDING_ITEM, status: 'ready' as const }, PHOTO_TARGET],
    ['à une autre révision (plus récente)', { ...PENDING_ITEM, revision: 2 }, PHOTO_TARGET],
    ['à une autre révision (plus ancienne)', PENDING_ITEM, { ...PHOTO_TARGET, revision: '2' }],
  ])(
    'refuse un item %s par le même rejected, SANS lire le corps ni déposer',
    async (_label, item, target) => {
      // Arrange
      doubles.settings.item = item;
      const body = receivedMedia(bytes(PENDING_ITEM.photoSize, 9));

      // Act
      const result = await uploadItemMedia(doubles.dependencies, TEST_CONTEXT, target, body);

      // Assert
      expect(result).toEqual({ outcome: 'rejected' });
      expect(body.read).not.toHaveBeenCalled();
      expect(doubles.media.upload).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['plus court d’un octet', bytes(PENDING_ITEM.photoSize - 1, 9)],
    ['vide', new Uint8Array(0)],
    ['au-delà du plafond (null)', null],
  ])('refuse un corps %s, sans déposer', async (_label, received) => {
    // Act
    const result = await uploadItemMedia(
      doubles.dependencies,
      TEST_CONTEXT,
      PHOTO_TARGET,
      receivedMedia(received),
    );

    // Assert
    expect(result).toEqual({ outcome: 'rejected' });
    expect(doubles.media.upload).not.toHaveBeenCalled();
  });

  it.each([
    ['exists', 'conflict'],
    ['failed', 'unavailable'],
    ['stored', 'stored'],
  ] as const)('traduit le dépôt %s en %s', async (stored, expected) => {
    // Arrange
    doubles.settings.uploadResult = stored;

    // Act
    const result = await uploadItemMedia(
      doubles.dependencies,
      TEST_CONTEXT,
      PHOTO_TARGET,
      receivedMedia(bytes(PENDING_ITEM.photoSize, 9)),
    );

    // Assert
    expect(result).toEqual({ outcome: expected });
  });

  it('renvoie unavailable, sans lire le corps, si l’item ne peut pas être lu', async () => {
    // Arrange
    doubles.settings.item = null;
    const body = receivedMedia(bytes(PENDING_ITEM.photoSize, 9));

    // Act
    const result = await uploadItemMedia(doubles.dependencies, TEST_CONTEXT, PHOTO_TARGET, body);

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(body.read).not.toHaveBeenCalled();
  });

  it.each([
    ['révision « 01 »', { ...PHOTO_TARGET, revision: '01' }],
    ['révision 0', { ...PHOTO_TARGET, revision: '0' }],
    ['rôle inconnu', { ...PHOTO_TARGET, part: 'original' }],
    ['item mal formé', { ...PHOTO_TARGET, itemId: 'pas-un-uuid' }],
    ['adresse absente', undefined],
  ])(
    'refuse une adresse invalide (%s) sans compter, lire l’item ni le corps',
    async (_label, target) => {
      // Arrange
      const body = receivedMedia(bytes(PENDING_ITEM.photoSize, 9));

      // Act
      const result = await uploadItemMedia(doubles.dependencies, TEST_CONTEXT, target, body);

      // Assert
      expect(result).toEqual({ outcome: 'rejected' });
      expect(doubles.calls.filter((call) => ITEM_PORT_CALLS.test(call))).toEqual([]);
      expect(body.read).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['verrouillé', 'throttled'],
    ['en panne', 'unavailable'],
  ] as const)(
    'refuse (%s → %s) AVANT de lire l’item quand le compteur l’exige',
    async (state, expected) => {
      // Arrange
      if (state === 'verrouillé') {
        doubles.auth.settings.locked.add(lockKey('calendar_change', 'ip', IP_SUBJECT));
      } else {
        doubles.auth.settings.limiterFailsOn = 'consume';
      }
      const body = receivedMedia(bytes(PENDING_ITEM.photoSize, 9));

      // Act
      const result = await uploadItemMedia(doubles.dependencies, TEST_CONTEXT, PHOTO_TARGET, body);

      // Assert
      expect(result).toEqual({ outcome: expected });
      expect(doubles.directory.readOwned).not.toHaveBeenCalled();
      expect(body.read).not.toHaveBeenCalled();
      expect(doubles.media.upload).not.toHaveBeenCalled();
    },
  );
});

describe('uploadItemMedia : compteur media_upload par compte (ADR 0022, D4)', () => {
  it('consomme media_upload par compte, après l’IP et avant toute lecture', async () => {
    // Act
    await uploadItemMedia(
      doubles.dependencies,
      TEST_CONTEXT,
      PHOTO_TARGET,
      receivedMedia(bytes(PENDING_ITEM.photoSize, 9)),
    );

    // Assert : le sujet est l'empreinte du compte de la session, jamais l'IP.
    const limiterCalls = doubles.calls.filter((call) => call.startsWith('limiter.'));
    expect(limiterCalls).toEqual([CONSUME_CALENDAR_IP, CONSUME_UPLOAD_ACCOUNT]);
  });

  it('refuse (throttled) un compte verrouillé dont l’IP est libre, sans lire l’item, le corps ni déposer', async () => {
    // Arrange
    doubles.auth.settings.locked.add(
      lockKey('media_upload', 'identifier', `account:${TEST_SESSION.userId}`),
    );
    const body = receivedMedia(bytes(PENDING_ITEM.photoSize, 9));

    // Act
    const result = await uploadItemMedia(doubles.dependencies, TEST_CONTEXT, PHOTO_TARGET, body);

    // Assert
    expect(result).toEqual({ outcome: 'throttled' });
    expect(doubles.directory.readOwned).not.toHaveBeenCalled();
    expect(doubles.uploadSlots.acquire).not.toHaveBeenCalled();
    expect(body.read).not.toHaveBeenCalled();
    expect(doubles.media.upload).not.toHaveBeenCalled();
  });

  it('ne consomme pas media_upload quand l’IP est déjà verrouillée', async () => {
    // Arrange
    doubles.auth.settings.locked.add(lockKey('calendar_change', 'ip', IP_SUBJECT));

    // Act
    const result = await uploadItemMedia(
      doubles.dependencies,
      TEST_CONTEXT,
      PHOTO_TARGET,
      receivedMedia(bytes(PENDING_ITEM.photoSize, 9)),
    );

    // Assert : un refus par IP ne doit pas user le quota du compte.
    expect(result).toEqual({ outcome: 'throttled' });
    expect(doubles.calls).not.toContain(CONSUME_UPLOAD_ACCOUNT);
  });

  it('refuse (unavailable) et le signale sans détail quand le compteur du compte est en panne', async () => {
    // Arrange : le compteur par IP répond, celui du compte lève.
    const { limiter } = doubles.dependencies.auth;
    const consume = limiter.consume.bind(limiter);
    vi.spyOn(limiter, 'consume').mockImplementation(async (action, kind, subject) => {
      const consumption = await consume(action, kind, subject);
      if (action === 'media_upload') {
        throw new AttemptLimiterError();
      }
      return consumption;
    });
    const body = receivedMedia(bytes(PENDING_ITEM.photoSize, 9));

    // Act
    const result = await uploadItemMedia(doubles.dependencies, TEST_CONTEXT, PHOTO_TARGET, body);

    // Assert : refus fermé, aucun accès à l'item ni au corps.
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(technicalEvents()).toEqual(['attempt_limiter_unavailable']);
    expect(doubles.directory.readOwned).not.toHaveBeenCalled();
    expect(body.read).not.toHaveBeenCalled();
    expect(doubles.media.upload).not.toHaveBeenCalled();
  });

  it('propage toute autre erreur du compteur du compte', async () => {
    // Arrange
    const { limiter } = doubles.dependencies.auth;
    const consume = limiter.consume.bind(limiter);
    vi.spyOn(limiter, 'consume').mockImplementation(async (action, kind, subject) => {
      const consumption = await consume(action, kind, subject);
      if (action === 'media_upload') {
        throw new TypeError('inattendu');
      }
      return consumption;
    });
    const body = receivedMedia(bytes(PENDING_ITEM.photoSize, 9));

    // Act + Assert
    await expect(
      uploadItemMedia(doubles.dependencies, TEST_CONTEXT, PHOTO_TARGET, body),
    ).rejects.toThrow('inattendu');
    expect(body.read).not.toHaveBeenCalled();
    expect(doubles.media.upload).not.toHaveBeenCalled();
  });
});

describe('uploadItemMedia : places d’envoi simultanées (N2)', () => {
  it('refuse (throttled) sans lire le corps ni déposer quand aucune place n’est libre', async () => {
    // Arrange
    doubles.settings.slotAvailable = false;
    const body = receivedMedia(bytes(PENDING_ITEM.photoSize, 9));

    // Act
    const result = await uploadItemMedia(doubles.dependencies, TEST_CONTEXT, PHOTO_TARGET, body);

    // Assert
    expect(result).toEqual({ outcome: 'throttled' });
    expect(doubles.uploadSlots.acquire).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION.userId,
      PENDING_ITEM.photoSize,
    );
    expect(body.read).not.toHaveBeenCalled();
    expect(doubles.media.upload).not.toHaveBeenCalled();
  });

  it.each([
    ['item absent', 'not_found' as const],
    ['item déjà prêt', { ...PENDING_ITEM, status: 'ready' as const }],
    ['item illisible', null],
  ])('ne prend aucune place pour un %s', async (_label, item) => {
    // Arrange
    doubles.settings.item = item;

    // Act
    await uploadItemMedia(
      doubles.dependencies,
      TEST_CONTEXT,
      PHOTO_TARGET,
      receivedMedia(bytes(PENDING_ITEM.photoSize, 9)),
    );

    // Assert
    expect(doubles.uploadSlots.acquire).not.toHaveBeenCalled();
  });

  it.each([
    ['taille refusée', () => receivedMedia(bytes(3, 9)), 'stored' as const],
    ['dépôt en panne', () => receivedMedia(bytes(PENDING_ITEM.photoSize, 9)), 'failed' as const],
    [
      'fichier déjà présent',
      () => receivedMedia(bytes(PENDING_ITEM.photoSize, 9)),
      'exists' as const,
    ],
  ])('rend la place après un %s', async (_label, body, uploadResult) => {
    // Arrange
    doubles.settings.uploadResult = uploadResult;

    // Act
    await uploadItemMedia(doubles.dependencies, TEST_CONTEXT, PHOTO_TARGET, body());

    // Assert
    expect(doubles.calls.filter((call) => call === 'slots.release')).toHaveLength(1);
    expect(doubles.heldSlots()).toBe(0);
  });

  it('rend la place même si la lecture du corps lève (connexion coupée)', async () => {
    // Arrange
    const body: ReceivedMedia = { read: () => Promise.reject(new Error('connexion coupée')) };

    // Act + Assert
    await expect(
      uploadItemMedia(doubles.dependencies, TEST_CONTEXT, PHOTO_TARGET, body),
    ).rejects.toThrow('connexion coupée');
    expect(doubles.heldSlots()).toBe(0);
  });

  it('rend la place même si le dépôt lève', async () => {
    // Arrange
    doubles.media.upload.mockRejectedValueOnce(new Error('stockage'));

    // Act + Assert
    await expect(
      uploadItemMedia(
        doubles.dependencies,
        TEST_CONTEXT,
        PHOTO_TARGET,
        receivedMedia(bytes(PENDING_ITEM.photoSize, 9)),
      ),
    ).rejects.toThrow('stockage');
    expect(doubles.heldSlots()).toBe(0);
  });

  it.each([
    ['photo, fichier principal annoncé petit', 'photo', 'photo', 1_041, 1_041],
    [
      'photo, fichier principal annoncé au-delà de 25 Mio + 41',
      'photo',
      'photo',
      MAX_MEDIA_ENVELOPE_BYTES + 10,
      MAX_MEDIA_ENVELOPE_BYTES,
    ],
    [
      'vidéo, fichier principal de 50 Mio + 41',
      'video',
      'photo',
      MAX_VIDEO_ENVELOPE_BYTES,
      MAX_VIDEO_ENVELOPE_BYTES,
    ],
    [
      'vidéo, fichier principal annoncé au-delà de 50 Mio + 41',
      'video',
      'photo',
      MAX_VIDEO_ENVELOPE_BYTES + 10,
      MAX_VIDEO_ENVELOPE_BYTES,
    ],
    ['vidéo, miniature annoncée petite', 'video', 'thumbnail', 141, 141],
    [
      'vidéo, miniature annoncée au-delà de 25 Mio + 41',
      'video',
      'thumbnail',
      MAX_VIDEO_ENVELOPE_BYTES,
      MAX_MEDIA_ENVELOPE_BYTES,
    ],
    [
      'photo, miniature annoncée au-delà de 25 Mio + 41',
      'photo',
      'thumbnail',
      MAX_MEDIA_ENVELOPE_BYTES + 1,
      MAX_MEDIA_ENVELOPE_BYTES,
    ],
  ] as const)(
    'réserve dans le budget mémoire la même borne que la lecture (%s)',
    async (_label, mediaType, part, announced, expectedLimit) => {
      // Arrange : taille annoncée pour le fichier visé ; corps absent.
      doubles.settings.item = {
        ...PENDING_ITEM,
        mediaType,
        ...(part === 'photo' ? { photoSize: announced } : { thumbnailSize: announced }),
      };
      const body = receivedMedia(null);

      // Act
      await uploadItemMedia(doubles.dependencies, TEST_CONTEXT, { ...PHOTO_TARGET, part }, body);

      // Assert : acquire(compte, min(taille annoncée, plafond du type ou du rôle)).
      expect(doubles.uploadSlots.acquire).toHaveBeenCalledExactlyOnceWith(
        TEST_SESSION.userId,
        expectedLimit,
      );
      expect(body.read).toHaveBeenCalledExactlyOnceWith(expectedLimit);
      expect(doubles.heldSlots()).toBe(0);
    },
  );
});

describe('listItems', () => {
  it('trie les items par date d’ouverture, puis par identifiant', async () => {
    // Arrange : volontairement dans le désordre.
    const late = ownedItem('0190f0f0-0000-7000-8000-0000000000e3', '2026-12-24T18:00:00');
    const earlyB = ownedItem('0190f0f0-0000-7000-8000-0000000000e2', '2026-12-01T08:00:00');
    const earlyA = ownedItem('0190f0f0-0000-7000-8000-0000000000e1', '2026-12-01T08:00:00');
    const first = ownedItem('0190f0f0-0000-7000-8000-0000000000e9', '2026-11-30T23:59:59');
    doubles.settings.list = [late, earlyB, first, earlyA];

    // Act
    const result = await listItems(doubles.dependencies, CALENDAR_ID);

    // Assert
    expect(result).toEqual({ outcome: 'listed', items: [first, earlyA, earlyB, late] });
    expect(doubles.directory.listOwned).toHaveBeenCalledExactlyOnceWith(TEST_SESSION, CALENDAR_ID);
  });

  it.each([
    ['mal formé', 'pas-un-identifiant'],
    ['UUID v4', '5f0c7d1e-2a3b-4c5d-8e9f-0a1b2c3d4e5f'],
    ['majuscules', CALENDAR_ID.toUpperCase()],
    ['injection de filtre', `${CALENDAR_ID},sender_id.neq.x`],
    ['non textuel', 42],
  ])(
    'renvoie not_found pour un identifiant %s, sans aucune lecture',
    async (_label, calendarId: unknown) => {
      // Act
      const result = await listItems(doubles.dependencies, calendarId);

      // Assert
      expect(result).toEqual({ outcome: 'not_found' });
      expect(doubles.directory.listOwned).not.toHaveBeenCalled();
    },
  );

  it('renvoie unavailable si la base ne répond pas', async () => {
    // Arrange
    doubles.settings.list = null;

    // Act + Assert
    await expect(listItems(doubles.dependencies, CALENDAR_ID)).resolves.toEqual({
      outcome: 'unavailable',
    });
  });
});
