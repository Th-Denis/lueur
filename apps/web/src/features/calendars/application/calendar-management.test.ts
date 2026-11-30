/**
 * Tests des cas d'usage des calendriers et de leurs destinataires (étape
 * 5c-1, ADR 0016), avec des doublures (aucun réseau, aucune base).
 *
 * Règles protégées :
 * - contrôles communs, refus fermé : sans session → `not_signed_in` ; compte
 *   MFA en `aal1` → `mfa_required` ; état MFA illisible → `unavailable` ;
 *   aucun autre port appelé ensuite ;
 * - Zod strict (règle 13) AVANT tout compteur et toute écriture : une saisie
 *   invalide, ou une identité glissée dans le corps (`ownerId`, `userId`,
 *   `sessionId`), donne `invalid_input` sans consommer le compteur ni appeler
 *   la base ;
 * - identité et session toujours tirées de la session vérifiée (JWT), jamais
 *   du corps ; octets transmis DÉCODÉS au writer ;
 * - compteur `calendar_change` par IP (ADR 0016, D6) : consommé une fois AVANT
 *   chaque écriture, sur le sujet de l'IP de la requête ; jamais pour une
 *   lecture ; verrouillé → `throttled` ; en panne → `unavailable` (refus
 *   fermé), code technique anonyme ;
 * - chaque résultat du writer traduit en issue fermée ; `failed` →
 *   `unavailable` ;
 * - lectures : identifiant non UUID v7 → `not_found` SANS lecture (même issue
 *   qu'un calendrier absent ou d'un autre compte, protection IDOR) ; panne →
 *   `unavailable` ; calendriers du plus récent au plus ancien, contacts triés
 *   par pseudo.
 */
import { bytesToBase64Url } from '@lueur/core';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import {
  KNOWN_FACTOR_ID,
  lockKey,
  TEST_CONTEXT,
  TEST_SESSION,
} from '../../auth/application/test-doubles';
import {
  addCalendarRecipient,
  createCalendar,
  deleteCalendar,
  listCalendars,
  readCalendar,
  removeCalendarRecipient,
  renameCalendar,
} from './calendar-management';
import type { CalendarWriteResult } from './ports';
import {
  CALENDAR_ID,
  CALENDARS,
  createCalendarDoubles,
  DETAIL,
  RECIPIENT_ID,
  type CalendarDoubles,
} from './test-doubles';

/** Sujet IP du contexte de test. */
const IP_SUBJECT = `ip:${TEST_CONTEXT.clientIp}`;
/** Réservation attendue sur le compteur des calendriers. */
const CONSUME_CALENDAR_IP = `limiter.consume calendar_change/ip/${IP_SUBJECT}`;
/** Appels des ports propres aux calendriers (aucun ne doit suivre un refus commun). */
const CALENDAR_PORT_CALLS = /^(directory\.|writer\.|contacts\.|limiter\.)/;
/** Second destinataire, pour vérifier l'ordre des copies. */
const OTHER_RECIPIENT_ID = '0190f0f0-0000-7000-8000-0000000000c4';

/** Octets de test : copie scellée (304) et signature (64), distincts par graine. */
const sealedBytes = (seed: number) => Uint8Array.from({ length: 304 }, (_v, i) => (i + seed) % 256);
const signatureBytes = (seed: number) =>
  Uint8Array.from({ length: 64 }, (_v, i) => (i * 3 + seed) % 256);
const SEALED = bytesToBase64Url(sealedBytes(0));
const SIGNATURE = bytesToBase64Url(signatureBytes(0));

/** Saisies valides des cinq écritures. */
const CREATE_INPUT = { calendarId: CALENDAR_ID, sealedTitle: SEALED, titleSignature: SIGNATURE };
const RENAME_INPUT = {
  calendarId: CALENDAR_ID,
  titleRevision: 2,
  sealedTitle: SEALED,
  titleSignature: SIGNATURE,
  recipients: [
    {
      recipientId: RECIPIENT_ID,
      sealedTitle: bytesToBase64Url(sealedBytes(1)),
      titleSignature: bytesToBase64Url(signatureBytes(1)),
    },
    {
      recipientId: OTHER_RECIPIENT_ID,
      sealedTitle: bytesToBase64Url(sealedBytes(2)),
      titleSignature: bytesToBase64Url(signatureBytes(2)),
    },
  ],
};
const DELETE_INPUT = { calendarId: CALENDAR_ID };
const ADD_INPUT = {
  calendarId: CALENDAR_ID,
  recipientId: RECIPIENT_ID,
  titleRevision: 1,
  sealedTitle: SEALED,
  titleSignature: SIGNATURE,
};
const REMOVE_INPUT = { calendarId: CALENDAR_ID, recipientId: RECIPIENT_ID };

let doubles: CalendarDoubles;
let technicalOutput: MockInstance<typeof console.warn>[];

beforeEach(() => {
  doubles = createCalendarDoubles();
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

/** Compte avec MFA (facteur connu) et session `aal2`. */
function useMfaAccount(): void {
  doubles.auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];
  doubles.auth.settings.currentSession = { ...TEST_SESSION, assuranceLevel: 'aal2' };
}

/** Écriture : nom, appel avec une saisie donnée, saisie valide, appel attendu au writer. */
type WriteCase = readonly [
  string,
  (input: unknown) => ReturnType<typeof createCalendar>,
  Record<string, unknown>,
  string,
];

/** Les cinq écritures. */
const WRITES: readonly WriteCase[] = [
  [
    'createCalendar',
    (input) => createCalendar(doubles.dependencies, TEST_CONTEXT, input),
    CREATE_INPUT,
    `writer.createCalendar ${CALENDAR_ID}`,
  ],
  [
    'renameCalendar',
    (input) => renameCalendar(doubles.dependencies, TEST_CONTEXT, input),
    RENAME_INPUT,
    `writer.renameCalendar ${CALENDAR_ID}`,
  ],
  [
    'deleteCalendar',
    (input) => deleteCalendar(doubles.dependencies, TEST_CONTEXT, input),
    DELETE_INPUT,
    `writer.deleteCalendar ${CALENDAR_ID}`,
  ],
  [
    'addCalendarRecipient',
    (input) => addCalendarRecipient(doubles.dependencies, TEST_CONTEXT, input),
    ADD_INPUT,
    `writer.addRecipient ${CALENDAR_ID} ${RECIPIENT_ID}`,
  ],
  [
    'removeCalendarRecipient',
    (input) => removeCalendarRecipient(doubles.dependencies, TEST_CONTEXT, input),
    REMOVE_INPUT,
    `writer.removeRecipient ${CALENDAR_ID} ${RECIPIENT_ID}`,
  ],
];

/** Les sept opérations, appelées avec une entrée valide. */
const OPERATIONS = [
  ['listCalendars', () => listCalendars(doubles.dependencies)],
  ['readCalendar', () => readCalendar(doubles.dependencies, CALENDAR_ID)],
  ...WRITES.map(([name, run, input]) => [name, () => run(input)] as const),
] as const;

describe('contrôles communs (session, étape MFA)', () => {
  it.each(OPERATIONS)(
    '%s refuse sans session, sans appeler aucun autre port',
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
      // Arrange : facteur connu, session restée en aal1 (mot de passe seul).
      doubles.auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];

      // Act
      const result = await run();

      // Assert
      expect(result).toEqual({ outcome: 'mfa_required' });
      expect(doubles.calls.filter((call) => CALENDAR_PORT_CALLS.test(call))).toEqual([]);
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
    useMfaAccount();

    // Act
    const result = await run();

    // Assert
    expect(['listed', 'found', 'done']).toContain(result.outcome);
  });
});

describe('écritures : validation Zod avant tout compteur', () => {
  /** Saisies invalides communes, déclinées pour chaque écriture. */
  const INVALID_VARIANTS: readonly [string, (valid: Record<string, unknown>) => unknown][] = [
    ['corps non objet', () => 'calendrier'],
    ['corps null', () => null],
    ['identifiant non UUID v7', (valid) => ({ ...valid, calendarId: 'pas-un-uuid' })],
    ['propriétaire glissé dans le corps', (valid) => ({ ...valid, ownerId: TEST_SESSION.userId })],
    ['identité glissée dans le corps', (valid) => ({ ...valid, userId: TEST_SESSION.userId })],
    ['session glissée dans le corps', (valid) => ({ ...valid, sessionId: TEST_SESSION.sessionId })],
  ];

  const CASES = WRITES.flatMap(([name, run, valid]) =>
    INVALID_VARIANTS.map(([label, build]) => [name, label, run, build(valid)] as const),
  );

  it.each(CASES)(
    '%s refuse une saisie invalide (%s) sans compter ni écrire',
    async (_name, _label, run, input) => {
      // Act
      const result = await run(input);

      // Assert
      expect(result).toEqual({ outcome: 'invalid_input' });
      expect(doubles.calls.filter((call) => /^(limiter\.|writer\.)/.test(call))).toEqual([]);
    },
  );

  it.each([
    [
      'createCalendar',
      () =>
        createCalendar(doubles.dependencies, TEST_CONTEXT, {
          ...CREATE_INPUT,
          sealedTitle: SIGNATURE,
        }),
    ],
    [
      'renameCalendar (doublon de destinataire)',
      () =>
        renameCalendar(doubles.dependencies, TEST_CONTEXT, {
          ...RENAME_INPUT,
          recipients: [RENAME_INPUT.recipients[0], RENAME_INPUT.recipients[0]],
        }),
    ],
    [
      'renameCalendar (révision non entière)',
      () =>
        renameCalendar(doubles.dependencies, TEST_CONTEXT, { ...RENAME_INPUT, titleRevision: 1.5 }),
    ],
    [
      'addCalendarRecipient (signature de 63 octets)',
      () =>
        addCalendarRecipient(doubles.dependencies, TEST_CONTEXT, {
          ...ADD_INPUT,
          titleSignature: bytesToBase64Url(new Uint8Array(63)),
        }),
    ],
    [
      'removeCalendarRecipient (destinataire absent)',
      () =>
        removeCalendarRecipient(doubles.dependencies, TEST_CONTEXT, { calendarId: CALENDAR_ID }),
    ],
  ] as const)('%s : forme refusée, sans compter ni écrire', async (_label, run) => {
    // Act
    const result = await run();

    // Assert
    expect(result).toEqual({ outcome: 'invalid_input' });
    expect(doubles.calls.filter((call) => /^(limiter\.|writer\.)/.test(call))).toEqual([]);
  });
});

describe('écritures : compteur calendar_change par IP', () => {
  it.each(WRITES)(
    '%s consomme une fois le compteur de l’IP de la requête AVANT d’écrire',
    async (_name, run, valid, writerCall) => {
      // Act
      const result = await run(valid);

      // Assert
      expect(result).toEqual({ outcome: 'done' });
      const consume = doubles.calls.indexOf(CONSUME_CALENDAR_IP);
      const write = doubles.calls.indexOf(writerCall);
      expect(consume, `appels : ${doubles.calls.join(' | ')}`).toBeGreaterThanOrEqual(0);
      expect(write).toBeGreaterThan(consume);
      expect(doubles.calls.filter((call) => call.startsWith('limiter.'))).toEqual([
        CONSUME_CALENDAR_IP,
      ]);
    },
  );

  it.each(WRITES)(
    '%s refuse (throttled) quand l’IP a épuisé son quota, sans écrire',
    async (_name, run, valid) => {
      // Arrange
      doubles.auth.settings.locked.add(lockKey('calendar_change', 'ip', IP_SUBJECT));

      // Act
      const result = await run(valid);

      // Assert
      expect(result).toEqual({ outcome: 'throttled' });
      expect(doubles.calls.filter((call) => call.startsWith('writer.'))).toEqual([]);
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
      expect(doubles.calls.filter((call) => call.startsWith('writer.'))).toEqual([]);
      expect(technicalEvents()).toEqual(['attempt_limiter_unavailable']);
    },
  );

  it('laisse remonter une erreur inattendue du compteur, sans écrire', async () => {
    // Arrange
    vi.spyOn(doubles.auth.dependencies.limiter, 'consume').mockRejectedValue(
      new Error('inattendue'),
    );

    // Act + Assert
    await expect(createCalendar(doubles.dependencies, TEST_CONTEXT, CREATE_INPUT)).rejects.toThrow(
      'inattendue',
    );
    expect(doubles.writer.createCalendar).not.toHaveBeenCalled();
  });

  it('ne consomme jamais le compteur pour une lecture', async () => {
    // Act
    await listCalendars(doubles.dependencies);
    await readCalendar(doubles.dependencies, CALENDAR_ID);

    // Assert
    expect(doubles.calls.filter((call) => call.startsWith('limiter.'))).toEqual([]);
  });

  it('ne lit pas le compteur d’une autre action (contact_change)', async () => {
    // Arrange : seul le compteur des contacts est verrouillé.
    doubles.auth.settings.locked.add(lockKey('contact_change', 'ip', IP_SUBJECT));

    // Act
    const result = await deleteCalendar(doubles.dependencies, TEST_CONTEXT, DELETE_INPUT);

    // Assert
    expect(result).toEqual({ outcome: 'done' });
  });
});

describe('écritures : résultats de la base', () => {
  const RESULTS: readonly [CalendarWriteResult, string][] = [
    ['done', 'done'],
    ['not_found', 'not_found'],
    ['forbidden', 'forbidden'],
    ['stale', 'stale'],
    ['limit_reached', 'limit_reached'],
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
  it('createCalendar transmet la session vérifiée et la copie décodée', async () => {
    // Act
    await createCalendar(doubles.dependencies, TEST_CONTEXT, CREATE_INPUT);

    // Assert
    expect(doubles.writer.createCalendar).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION,
      CALENDAR_ID,
      {
        sealedTitle: sealedBytes(0),
        titleSignature: signatureBytes(0),
      },
    );
  });

  it('renameCalendar transmet la révision et les copies des destinataires dans l’ordre reçu', async () => {
    // Act
    await renameCalendar(doubles.dependencies, TEST_CONTEXT, RENAME_INPUT);

    // Assert
    expect(doubles.writer.renameCalendar).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION,
      CALENDAR_ID,
      2,
      { sealedTitle: sealedBytes(0), titleSignature: signatureBytes(0) },
      [
        {
          recipientId: RECIPIENT_ID,
          sealedTitle: sealedBytes(1),
          titleSignature: signatureBytes(1),
        },
        {
          recipientId: OTHER_RECIPIENT_ID,
          sealedTitle: sealedBytes(2),
          titleSignature: signatureBytes(2),
        },
      ],
    );
  });

  it('deleteCalendar transmet la session vérifiée et l’identifiant', async () => {
    // Act
    await deleteCalendar(doubles.dependencies, TEST_CONTEXT, DELETE_INPUT);

    // Assert
    expect(doubles.writer.deleteCalendar).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION,
      CALENDAR_ID,
    );
  });

  it('addCalendarRecipient transmet destinataire, révision et copie décodée', async () => {
    // Act
    await addCalendarRecipient(doubles.dependencies, TEST_CONTEXT, ADD_INPUT);

    // Assert
    expect(doubles.writer.addRecipient).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION,
      CALENDAR_ID,
      RECIPIENT_ID,
      1,
      { sealedTitle: sealedBytes(0), titleSignature: signatureBytes(0) },
    );
  });

  it('removeCalendarRecipient transmet la session vérifiée, le calendrier et le destinataire', async () => {
    // Act
    await removeCalendarRecipient(doubles.dependencies, TEST_CONTEXT, REMOVE_INPUT);

    // Assert
    expect(doubles.writer.removeRecipient).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION,
      CALENDAR_ID,
      RECIPIENT_ID,
    );
  });

  it('utilise la session d’un compte MFA telle que vérifiée (aal2), jamais une autre', async () => {
    // Arrange
    useMfaAccount();

    // Act
    await deleteCalendar(doubles.dependencies, TEST_CONTEXT, DELETE_INPUT);

    // Assert
    expect(doubles.writer.deleteCalendar).toHaveBeenCalledExactlyOnceWith(
      { ...TEST_SESSION, assuranceLevel: 'aal2' },
      CALENDAR_ID,
    );
  });
});

describe('listCalendars', () => {
  it('lit les calendriers du compte de la session, du plus récent au plus ancien', async () => {
    // Act
    const result = await listCalendars(doubles.dependencies);

    // Assert
    expect(result).toEqual({
      outcome: 'listed',
      calendars: [CALENDARS[1], CALENDARS[2], CALENDARS[0]],
    });
    expect(doubles.directory.listOwned).toHaveBeenCalledExactlyOnceWith(TEST_SESSION);
  });

  it('renvoie une liste vide telle quelle', async () => {
    // Arrange
    doubles.settings.list = [];

    // Act + Assert
    await expect(listCalendars(doubles.dependencies)).resolves.toEqual({
      outcome: 'listed',
      calendars: [],
    });
  });

  it('renvoie unavailable si la base ne répond pas', async () => {
    // Arrange
    doubles.settings.list = null;

    // Act + Assert
    await expect(listCalendars(doubles.dependencies)).resolves.toEqual({ outcome: 'unavailable' });
  });
});

describe('readCalendar', () => {
  it('lit le calendrier et les contacts du compte de la session, contacts triés par pseudo', async () => {
    // Act
    const result = await readCalendar(doubles.dependencies, CALENDAR_ID);

    // Assert
    expect(result).toEqual({
      outcome: 'found',
      detail: DETAIL,
      contacts: [
        {
          userId: '0190f0f0-0000-7000-8000-0000000000c4',
          pseudo: 'bea',
          keys: null,
          verification: null,
        },
        { userId: RECIPIENT_ID, pseudo: 'zoe', keys: null, verification: null },
      ],
    });
    expect(doubles.directory.readOwned).toHaveBeenCalledExactlyOnceWith(TEST_SESSION, CALENDAR_ID);
    expect(doubles.contacts.readOverview).toHaveBeenCalledExactlyOnceWith(TEST_SESSION);
  });

  it.each([
    ['mal formé', 'pas-un-identifiant'],
    ['UUID v4', '5f0c7d1e-2a3b-4c5d-8e9f-0a1b2c3d4e5f'],
    ['majuscules', CALENDAR_ID.toUpperCase()],
    ['injection de filtre', `${CALENDAR_ID},owner_id.neq.x`],
    ['non textuel', 42],
    ['absent', undefined],
  ])(
    'renvoie not_found pour un identifiant %s, sans aucune lecture',
    async (_label, calendarId: unknown) => {
      // Act
      const result = await readCalendar(doubles.dependencies, calendarId);

      // Assert
      expect(result).toEqual({ outcome: 'not_found' });
      expect(doubles.calls.filter((call) => /^(directory\.|contacts\.)/.test(call))).toEqual([]);
    },
  );

  it('renvoie la même issue not_found pour un calendrier absent ou d’un autre compte', async () => {
    // Arrange
    doubles.settings.detail = 'not_found';

    // Act
    const absent = await readCalendar(doubles.dependencies, CALENDAR_ID);
    const malformed = await readCalendar(doubles.dependencies, 'pas-un-identifiant');

    // Assert : aucune distinction (IDOR).
    expect(absent).toEqual({ outcome: 'not_found' });
    expect(JSON.stringify(absent)).toBe(JSON.stringify(malformed));
  });

  it('renvoie unavailable si le calendrier ne peut pas être lu', async () => {
    // Arrange
    doubles.settings.detail = null;

    // Act + Assert
    await expect(readCalendar(doubles.dependencies, CALENDAR_ID)).resolves.toEqual({
      outcome: 'unavailable',
    });
  });

  it('renvoie unavailable si les contacts ne peuvent pas être lus', async () => {
    // Arrange
    doubles.settings.overview = null;

    // Act + Assert
    await expect(readCalendar(doubles.dependencies, CALENDAR_ID)).resolves.toEqual({
      outcome: 'unavailable',
    });
  });

  it('préfère unavailable à not_found quand les contacts sont en panne (refus fermé)', async () => {
    // Arrange
    doubles.settings.detail = 'not_found';
    doubles.settings.overview = null;

    // Act + Assert
    await expect(readCalendar(doubles.dependencies, CALENDAR_ID)).resolves.toEqual({
      outcome: 'unavailable',
    });
  });
});
