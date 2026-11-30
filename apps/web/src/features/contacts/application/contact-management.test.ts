/**
 * Tests des cas d'usage des contacts et invitations (étape 4b, ADR 0013), avec
 * des doublures (aucun réseau, aucune base, aucun `after()` réel).
 *
 * Règles protégées :
 * - contrôles communs, refus fermé : sans session → `not_signed_in` ; compte
 *   MFA en `aal1` → `mfa_required` ; état MFA illisible → `unavailable` ;
 *   aucun autre port appelé ensuite ;
 * - Zod strict (règle 13) AVANT tout compteur et toute écriture ; identité et
 *   session toujours tirées du JWT, jamais du corps ;
 * - invitation : compteur `contact_invitation` par IP consommé AVANT la base,
 *   sur le sujet de l'IP de la requête ; IP verrouillée → `throttled` ;
 *   compteur indisponible → `unavailable` (refus fermé) ; chaque résultat de
 *   la base traduit en issue fermée ;
 * - non-énumération (règle 12, relecture 4a N1) : MÊME issue `processed`, que
 *   la base désigne un compte à prévenir ou non ; durée CONSTANTE
 *   (`CONTACT_INVITATION_RESPONSE_MS`) dans tous les cas, refus et exception
 *   compris ; l'email de synthèse est PLANIFIÉ après la réponse, jamais envoyé
 *   pendant ;
 * - tâche planifiée : adresse lue par l'API admin pour le compte désigné par
 *   la base ; adresse introuvable ou erreur → code technique anonyme, jamais
 *   d'exception ni de détail (règle 5) ;
 * - acceptation, refus, retrait : Zod strict, puis compteur `contact_change`
 *   par IP AVANT la base (verrouillé → `throttled`, en panne → `unavailable`),
 *   mapping des résultats de la base, aucun email (ADR 0013) ;
 * - vérification signée (4c) : mêmes contrôles que le retrait ; la signature
 *   est transmise DÉCODÉE (64 octets) au writer, jamais journalisée ; aucun
 *   état « vérifié » accepté du client.
 */
import { bytesToBase64Url } from '@lueur/core';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import {
  KNOWN_FACTOR_ID,
  lockKey,
  TEST_CONTEXT,
  TEST_EMAIL,
  TEST_SESSION,
} from '../../auth/application/test-doubles';
import {
  acceptInvitation,
  CONTACT_INVITATION_RESPONSE_MS,
  declineInvitation,
  inviteContact,
  listContacts,
  removeContact,
  verifyContact,
} from './contact-management';
import type { ContactWriteResult } from './ports';
import {
  CONTACT_USER_ID,
  createContactDoubles,
  INVITATION_ID,
  NOTIFIED_USER_ID,
  type ContactDoubles,
} from './test-doubles';

/** Sujet IP du contexte de test. */
const IP_SUBJECT = `ip:${TEST_CONTEXT.clientIp}`;
/** Réservation attendue sur le compteur des invitations. */
const CONSUME_INVITATION_IP = `limiter.consume contact_invitation/ip/${IP_SUBJECT}`;
/** Appels des ports propres aux contacts (aucun ne doit suivre un refus commun). */
const CONTACT_PORT_CALLS = /^(directory\.|writer\.|background\.|limiter\.|mail |admin\.)/;
/** Cible d'invitation d'un test (jamais réelle) : ne doit apparaître dans aucun log. */
const TARGET_EMAIL = 'bea.martin@exemple.test';

let doubles: ContactDoubles;
let technicalOutput: MockInstance<typeof console.warn>[];

beforeEach(() => {
  doubles = createContactDoubles();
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
 * Tout ce qui a été écrit dans le journal technique, brut.
 *
 * @returns Les lignes, concaténées.
 */
function rawTechnicalOutput(): string {
  return technicalOutput
    .flatMap((spy) => spy.mock.calls.map((call) => call.map(String).join(' ')))
    .join('\n');
}

/**
 * Durée totale attendue par la réponse (horloge simulée).
 *
 * @returns La somme des attentes demandées.
 */
function totalSleep(): number {
  return doubles.auth.sleeps.reduce((sum, milliseconds) => sum + milliseconds, 0);
}

/** Compte avec MFA (facteur connu) et session `aal2`. */
function useMfaAccount(): void {
  doubles.auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];
  doubles.auth.settings.currentSession = { ...TEST_SESSION, assuranceLevel: 'aal2' };
}

/** Jeu de clés du contact vérifié (UUID de test). */
const KEY_ID = '0190f0f0-0000-7000-8000-0000000000f1';
/** Signature de test (64 octets), en clair puis en base64url. */
const SIGNATURE_BYTES = Uint8Array.from({ length: 64 }, (_value, index) => index);
const SIGNATURE = bytesToBase64Url(SIGNATURE_BYTES);
/** Saisie valide d'une vérification. */
const VERIFICATION_INPUT = { contactId: CONTACT_USER_ID, keyId: KEY_ID, signature: SIGNATURE };

/** Les six opérations, appelées avec une entrée valide. */
const OPERATIONS = [
  ['listContacts', () => listContacts(doubles.dependencies)],
  ['inviteContact', () => inviteContact(doubles.dependencies, TEST_CONTEXT, { target: 'bea' })],
  [
    'acceptInvitation',
    () => acceptInvitation(doubles.dependencies, TEST_CONTEXT, { invitationId: INVITATION_ID }),
  ],
  [
    'declineInvitation',
    () => declineInvitation(doubles.dependencies, TEST_CONTEXT, { invitationId: INVITATION_ID }),
  ],
  [
    'removeContact',
    () => removeContact(doubles.dependencies, TEST_CONTEXT, { contactId: CONTACT_USER_ID }),
  ],
  ['verifyContact', () => verifyContact(doubles.dependencies, TEST_CONTEXT, VERIFICATION_INPUT)],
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
      expect(doubles.calls.filter((call) => !call.startsWith('timing.'))).toEqual([
        'auth.getVerifiedSession',
      ]);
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
      expect(doubles.calls.filter((call) => CONTACT_PORT_CALLS.test(call))).toEqual([]);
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
      expect(doubles.calls.filter((call) => !call.startsWith('timing.'))).toEqual([
        'auth.getVerifiedSession',
        'auth.listTotpFactors',
      ]);
    },
  );

  it.each(OPERATIONS)('%s est permise à un compte MFA en aal2', async (_name, run) => {
    // Arrange
    useMfaAccount();

    // Act
    const result = await run();

    // Assert
    expect(['listed', 'processed', 'done']).toContain(result.outcome);
  });
});

describe('listContacts', () => {
  it('lit la vue du compte de la session et la trie par pseudo', async () => {
    // Act
    const result = await listContacts(doubles.dependencies);

    // Assert
    expect(result).toEqual({
      outcome: 'listed',
      contacts: [
        {
          userId: '0190f0f0-0000-7000-8000-0000000000c4',
          pseudo: 'bea',
          keys: null,
          verification: null,
        },
        { userId: CONTACT_USER_ID, pseudo: 'zoe', keys: null, verification: null },
      ],
      invitations: [
        { id: '0190f0f0-0000-7000-8000-0000000000e2', inviterPseudo: 'claire' },
        { id: INVITATION_ID, inviterPseudo: 'marc' },
      ],
    });
    expect(doubles.directory.readOverview).toHaveBeenCalledExactlyOnceWith(TEST_SESSION);
  });

  it('renvoie unavailable si la base ne répond pas', async () => {
    // Arrange
    doubles.settings.overview = null;

    // Act + Assert
    await expect(listContacts(doubles.dependencies)).resolves.toEqual({ outcome: 'unavailable' });
  });
});

describe('inviteContact : validation et compteur par IP', () => {
  it.each([
    ['cible vide', { target: '' }],
    ['pseudo mal formé', { target: 'b' }],
    ['email mal formé', { target: 'bea@' }],
    ['cible absente', {}],
    ['corps non objet', 'bea'],
    ['identité glissée dans le corps', { target: 'bea', inviterId: TEST_SESSION.userId }],
    ['session glissée dans le corps', { target: 'bea', sessionId: TEST_SESSION.sessionId }],
  ])('refuse une saisie invalide (%s) sans compter ni écrire', async (_label, input: unknown) => {
    // Act
    const result = await inviteContact(doubles.dependencies, TEST_CONTEXT, input);

    // Assert
    expect(result).toEqual({ outcome: 'invalid_input' });
    expect(doubles.calls.filter((call) => /^(limiter\.|writer\.)/.test(call))).toEqual([]);
  });

  it('consomme le compteur de l’IP de la requête AVANT d’appeler la base', async () => {
    // Act
    await inviteContact(doubles.dependencies, TEST_CONTEXT, { target: 'bea' });

    // Assert
    const consume = doubles.calls.indexOf(CONSUME_INVITATION_IP);
    const send = doubles.calls.indexOf('writer.sendInvitation pseudo:bea');
    expect(consume, `appels : ${doubles.calls.join(' | ')}`).toBeGreaterThanOrEqual(0);
    expect(send).toBeGreaterThan(consume);
    expect(doubles.calls.filter((call) => call.startsWith('limiter.'))).toEqual([
      CONSUME_INVITATION_IP,
    ]);
  });

  it('transmet à la base la cible normalisée (« Bea » → bea) avec la session du JWT', async () => {
    // Act
    await inviteContact(doubles.dependencies, TEST_CONTEXT, { target: '  Bea ' });

    // Assert
    expect(doubles.writer.sendInvitation).toHaveBeenCalledExactlyOnceWith(TEST_SESSION, {
      kind: 'pseudo',
      pseudo: 'bea',
    });
  });

  it('transmet un email normalisé (minuscules, sans espaces)', async () => {
    // Act
    await inviteContact(doubles.dependencies, TEST_CONTEXT, {
      target: ' Bea.Martin@Exemple.TEST ',
    });

    // Assert
    expect(doubles.writer.sendInvitation).toHaveBeenCalledExactlyOnceWith(TEST_SESSION, {
      kind: 'email',
      email: TARGET_EMAIL,
    });
  });

  it('refuse (throttled) quand l’IP a épuisé son quota, sans appeler la base', async () => {
    // Arrange
    doubles.auth.settings.locked.add(lockKey('contact_invitation', 'ip', IP_SUBJECT));

    // Act
    const result = await inviteContact(doubles.dependencies, TEST_CONTEXT, { target: 'bea' });

    // Assert
    expect(result).toEqual({ outcome: 'throttled' });
    expect(doubles.writer.sendInvitation).not.toHaveBeenCalled();
    expect(doubles.background.schedule).not.toHaveBeenCalled();
  });

  it('refuse (unavailable) si le compteur ne répond pas : refus fermé, base jamais appelée', async () => {
    // Arrange
    doubles.auth.settings.limiterFailsOn = 'consume';

    // Act
    const result = await inviteContact(doubles.dependencies, TEST_CONTEXT, { target: 'bea' });

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.writer.sendInvitation).not.toHaveBeenCalled();
    expect(technicalEvents()).toEqual(['attempt_limiter_unavailable']);
  });

  it('laisse remonter une erreur inattendue du compteur (après la durée constante)', async () => {
    // Arrange
    vi.spyOn(doubles.auth.dependencies.limiter, 'consume').mockRejectedValue(
      new Error('inattendue'),
    );

    // Act + Assert
    await expect(
      inviteContact(doubles.dependencies, TEST_CONTEXT, { target: 'bea' }),
    ).rejects.toThrow('inattendue');
    expect(doubles.writer.sendInvitation).not.toHaveBeenCalled();
    expect(totalSleep()).toBe(CONTACT_INVITATION_RESPONSE_MS);
  });
});

describe('inviteContact : résultats de la base', () => {
  it.each([
    ['forbidden', { outcome: 'forbidden' }],
    ['throttled', { outcome: 'throttled' }],
    ['failed', { outcome: 'unavailable' }],
  ] as const)(
    'traduit le résultat %s de la base, sans planifier d’email',
    async (base, expected) => {
      // Arrange
      doubles.settings.sendResult = { outcome: base };

      // Act
      const result = await inviteContact(doubles.dependencies, TEST_CONTEXT, { target: 'bea' });

      // Assert
      expect(result).toEqual(expected);
      expect(doubles.background.schedule).not.toHaveBeenCalled();
    },
  );

  it('renvoie EXACTEMENT la même réponse que la base désigne un compte à prévenir ou non', async () => {
    // Arrange : compte existant (email à envoyer).
    const existing = await inviteContact(doubles.dependencies, TEST_CONTEXT, { target: 'bea' });
    const existingSleeps = [...doubles.auth.sleeps];

    // Arrange : cas silencieux (compte inexistant, soi-même, déjà contact…).
    const silent = createContactDoubles();
    silent.settings.sendResult = { outcome: 'processed', notifyUserId: null };

    // Act
    const unknown = await inviteContact(silent.dependencies, TEST_CONTEXT, { target: 'bea' });

    // Assert : mêmes réponse, sérialisation et durée ; aucun identifiant du
    // compte visé dans la réponse.
    expect(existing).toEqual({ outcome: 'processed' });
    expect(unknown).toEqual(existing);
    expect(JSON.stringify(unknown)).toBe(JSON.stringify(existing));
    expect(JSON.stringify(existing)).not.toContain(NOTIFIED_USER_ID);
    expect(silent.auth.sleeps).toEqual(existingSleeps);
    expect(doubles.background.schedule).toHaveBeenCalledOnce();
    expect(silent.background.schedule).not.toHaveBeenCalled();
  });

  it('ne journalise ni la cible, ni le compte à prévenir', async () => {
    // Act
    await inviteContact(doubles.dependencies, TEST_CONTEXT, { target: TARGET_EMAIL });
    await doubles.runScheduledTasks();

    // Assert
    const output = rawTechnicalOutput();
    expect(output).not.toContain(TARGET_EMAIL);
    expect(output).not.toContain(NOTIFIED_USER_ID);
    expect(output).not.toContain(TEST_EMAIL);
  });
});

describe('inviteContact : durée constante', () => {
  /** Cas dont la réponse doit durer exactement la durée constante. */
  const CASES: readonly [string, (d: ContactDoubles) => void, unknown][] = [
    ['sans session', (d) => (d.auth.settings.currentSession = null), { target: 'bea' }],
    [
      'MFA exigée',
      (d) => (d.auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }]),
      { target: 'bea' },
    ],
    ['saisie invalide', () => undefined, { target: '' }],
    [
      'IP verrouillée',
      (d) => d.auth.settings.locked.add(lockKey('contact_invitation', 'ip', IP_SUBJECT)),
      { target: 'bea' },
    ],
    ['compteur en panne', (d) => (d.auth.settings.limiterFailsOn = 'consume'), { target: 'bea' }],
    [
      'refus de la base',
      (d) => (d.settings.sendResult = { outcome: 'forbidden' }),
      { target: 'bea' },
    ],
    ['panne de la base', (d) => (d.settings.sendResult = { outcome: 'failed' }), { target: 'bea' }],
    [
      'compte inexistant (cas silencieux)',
      (d) => (d.settings.sendResult = { outcome: 'processed', notifyUserId: null }),
      { target: 'bea' },
    ],
    ['invitation créée, email à envoyer', () => undefined, { target: 'bea' }],
  ];

  it.each(CASES)('attend la durée constante (%s)', async (_label, arrange, input) => {
    // Arrange
    arrange(doubles);

    // Act
    await inviteContact(doubles.dependencies, TEST_CONTEXT, input);

    // Assert
    expect(totalSleep()).toBe(CONTACT_INVITATION_RESPONSE_MS);
  });

  it('attend la durée constante avant de laisser remonter une exception de la base', async () => {
    // Arrange
    doubles.settings.sendThrows = new Error('panne inattendue');

    // Act + Assert
    await expect(
      inviteContact(doubles.dependencies, TEST_CONTEXT, { target: 'bea' }),
    ).rejects.toThrow('panne inattendue');
    expect(totalSleep()).toBe(CONTACT_INVITATION_RESPONSE_MS);
  });

  it('n’attend que le reste de la durée quand le traitement a pris du temps', async () => {
    // Arrange : la base met 300 ms à répondre.
    doubles.writer.sendInvitation.mockImplementationOnce(() => {
      doubles.auth.advanceClock(300);
      return Promise.resolve({ outcome: 'processed', notifyUserId: null });
    });

    // Act
    await inviteContact(doubles.dependencies, TEST_CONTEXT, { target: 'bea' });

    // Assert
    expect(doubles.auth.sleeps).toEqual([CONTACT_INVITATION_RESPONSE_MS - 300]);
  });

  it('signale un dépassement de la durée (elle redevient mesurable)', async () => {
    // Arrange
    doubles.writer.sendInvitation.mockImplementationOnce(() => {
      doubles.auth.advanceClock(CONTACT_INVITATION_RESPONSE_MS + 1);
      return Promise.resolve({ outcome: 'processed', notifyUserId: null });
    });

    // Act
    await inviteContact(doubles.dependencies, TEST_CONTEXT, { target: 'bea' });

    // Assert
    expect(doubles.auth.sleeps).toEqual([]);
    expect(doubles.calls).toContain('timing.floorExceeded');
  });
});

describe('inviteContact : email de synthèse après la réponse', () => {
  it('planifie l’email sans l’envoyer pendant la réponse', async () => {
    // Act
    const result = await inviteContact(doubles.dependencies, TEST_CONTEXT, { target: 'bea' });

    // Assert : réponse rendue, une tâche planifiée, rien d'envoyé ni lu.
    expect(result).toEqual({ outcome: 'processed' });
    expect(doubles.scheduledTasks).toHaveLength(1);
    expect(doubles.auth.sentMails).toEqual([]);
    expect(doubles.auth.administration.getEmail).not.toHaveBeenCalled();
  });

  it('envoie, une fois la tâche lancée, l’email au compte désigné par la base', async () => {
    // Arrange
    await inviteContact(doubles.dependencies, TEST_CONTEXT, { target: TARGET_EMAIL });

    // Act
    await doubles.runScheduledTasks();

    // Assert : adresse lue par l'API admin (jamais la saisie de l'invitant).
    expect(doubles.auth.administration.getEmail).toHaveBeenCalledExactlyOnceWith(NOTIFIED_USER_ID);
    expect(doubles.auth.sentMails).toEqual([
      { to: TEST_EMAIL, notice: 'contact_invitation_received' },
    ]);
    expect(technicalEvents()).toEqual([]);
  });

  it('n’envoie rien quand la base ne désigne aucun compte (cas silencieux ou email déjà parti)', async () => {
    // Arrange
    doubles.settings.sendResult = { outcome: 'processed', notifyUserId: null };

    // Act
    await inviteContact(doubles.dependencies, TEST_CONTEXT, { target: 'bea' });
    await doubles.runScheduledTasks();

    // Assert
    expect(doubles.background.schedule).not.toHaveBeenCalled();
    expect(doubles.auth.administration.getEmail).not.toHaveBeenCalled();
    expect(doubles.auth.sentMails).toEqual([]);
  });

  it('signale sans détail une adresse introuvable, sans lever', async () => {
    // Arrange
    doubles.auth.settings.email = null;
    await inviteContact(doubles.dependencies, TEST_CONTEXT, { target: 'bea' });

    // Act + Assert
    await expect(doubles.runScheduledTasks()).resolves.toBeUndefined();
    expect(doubles.auth.sentMails).toEqual([]);
    expect(technicalEvents()).toEqual(['security_mail_unavailable']);
  });

  it('signale sans détail une erreur de lecture de l’adresse, sans lever', async () => {
    // Arrange : le message de l'erreur cite l'adresse et le compte.
    doubles.settings.getEmailThrows = new Error(`échec pour ${TEST_EMAIL} (${NOTIFIED_USER_ID})`);
    await inviteContact(doubles.dependencies, TEST_CONTEXT, { target: 'bea' });

    // Act + Assert
    await expect(doubles.runScheduledTasks()).resolves.toBeUndefined();
    expect(doubles.auth.sentMails).toEqual([]);
    expect(technicalEvents()).toEqual(['security_mail_unavailable']);
    expect(rawTechnicalOutput()).not.toContain(TEST_EMAIL);
    expect(rawTechnicalOutput()).not.toContain(NOTIFIED_USER_ID);
  });

  it('ne lève pas si l’envoi lui-même lève', async () => {
    // Arrange
    vi.spyOn(doubles.auth.dependencies.mailer, 'send').mockRejectedValue(
      new Error(`550 <${TEST_EMAIL}>`),
    );
    await inviteContact(doubles.dependencies, TEST_CONTEXT, { target: 'bea' });

    // Act + Assert
    await expect(doubles.runScheduledTasks()).resolves.toBeUndefined();
    expect(technicalEvents()).toEqual(['security_mail_unavailable']);
    expect(rawTechnicalOutput()).not.toContain(TEST_EMAIL);
  });
});

/** Réservation attendue sur le compteur des réponses et retraits. */
const CONSUME_CHANGE_IP = `limiter.consume contact_change/ip/${IP_SUBJECT}`;

/** Réglage du résultat de la fausse base pour une opération. */
type ChangeSetting = 'acceptResult' | 'declineResult' | 'removeResult';

/**
 * Accepter, refuser, retirer : nom, appel avec une saisie donnée, saisie
 * valide, réglage de la fausse base, méthode d'écriture et identifiant.
 */
const CHANGES = [
  [
    'acceptInvitation',
    (input: unknown) => acceptInvitation(doubles.dependencies, TEST_CONTEXT, input),
    { invitationId: INVITATION_ID },
    'acceptResult',
    'acceptInvitation',
    INVITATION_ID,
    'invitationId',
  ],
  [
    'declineInvitation',
    (input: unknown) => declineInvitation(doubles.dependencies, TEST_CONTEXT, input),
    { invitationId: INVITATION_ID },
    'declineResult',
    'declineInvitation',
    INVITATION_ID,
    'invitationId',
  ],
  [
    'removeContact',
    (input: unknown) => removeContact(doubles.dependencies, TEST_CONTEXT, input),
    { contactId: CONTACT_USER_ID },
    'removeResult',
    'removeContact',
    CONTACT_USER_ID,
    'contactId',
  ],
] as const satisfies readonly (readonly [
  string,
  (input: unknown) => Promise<unknown>,
  unknown,
  ChangeSetting,
  'acceptInvitation' | 'declineInvitation' | 'removeContact',
  string,
  string,
])[];

describe.each(CHANGES)('%s', (_name, run, validInput, setting, method, targetId, field) => {
  it('transmet l’identifiant avec la session du JWT et renvoie done', async () => {
    // Act
    const result = await run(validInput);

    // Assert
    expect(result).toEqual({ outcome: 'done' });
    expect(doubles.writer[method]).toHaveBeenCalledExactlyOnceWith(TEST_SESSION, targetId);
  });

  it.each([
    ['non UUID', { [field]: 'toutes' }],
    ['injection de filtre PostgREST', { [field]: `${targetId},owner_id.neq.x` }],
    ['absente', {}],
    ['identité glissée dans le corps', { [field]: targetId, userId: TEST_SESSION.userId }],
    ['corps nul', null],
  ])('refuse une saisie invalide (%s) sans compter ni écrire', async (_label, input: unknown) => {
    // Act
    const result = await run(input);

    // Assert
    expect(result).toEqual({ outcome: 'invalid_input' });
    expect(doubles.calls.filter((call) => /^(limiter\.|writer\.)/.test(call))).toEqual([]);
  });

  it('consomme le compteur contact_change de l’IP AVANT d’appeler la base', async () => {
    // Act
    await run(validInput);

    // Assert
    const consume = doubles.calls.indexOf(CONSUME_CHANGE_IP);
    const write = doubles.calls.findIndex((call) => call.startsWith(`writer.${method}`));
    expect(consume, `appels : ${doubles.calls.join(' | ')}`).toBeGreaterThanOrEqual(0);
    expect(write).toBeGreaterThan(consume);
    expect(doubles.calls.filter((call) => call.startsWith('limiter.'))).toEqual([
      CONSUME_CHANGE_IP,
    ]);
  });

  it('refuse (throttled) quand l’IP a épuisé son quota, sans appeler la base', async () => {
    // Arrange
    doubles.auth.settings.locked.add(lockKey('contact_change', 'ip', IP_SUBJECT));

    // Act
    const result = await run(validInput);

    // Assert
    expect(result).toEqual({ outcome: 'throttled' });
    expect(doubles.writer[method]).not.toHaveBeenCalled();
  });

  it('refuse (unavailable) si le compteur ne répond pas : refus fermé, base jamais appelée', async () => {
    // Arrange
    doubles.auth.settings.limiterFailsOn = 'consume';

    // Act
    const result = await run(validInput);

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.writer[method]).not.toHaveBeenCalled();
    expect(technicalEvents()).toEqual(['attempt_limiter_unavailable']);
  });

  it('laisse remonter une erreur inattendue du compteur, sans appeler la base', async () => {
    // Arrange
    vi.spyOn(doubles.auth.dependencies.limiter, 'consume').mockRejectedValue(
      new Error('inattendue'),
    );

    // Act + Assert
    await expect(run(validInput)).rejects.toThrow('inattendue');
    expect(doubles.writer[method]).not.toHaveBeenCalled();
  });

  it.each([
    ['not_found', { outcome: 'not_found' }],
    ['forbidden', { outcome: 'forbidden' }],
    ['failed', { outcome: 'unavailable' }],
  ] as const)('traduit le résultat %s de la base', async (base, expected) => {
    // Arrange
    doubles.settings[setting] = base satisfies ContactWriteResult;

    // Act
    const result = await run(validInput);

    // Assert
    expect(result).toEqual(expected);
  });

  it('n’envoie aucun email et ne planifie rien (ADR 0013)', async () => {
    // Act
    await run(validInput);

    // Assert
    expect(doubles.background.schedule).not.toHaveBeenCalled();
    expect(doubles.auth.sentMails).toEqual([]);
    expect(doubles.auth.administration.getEmail).not.toHaveBeenCalled();
  });
});

describe('verifyContact (étape 4c)', () => {
  /**
   * Appelle le cas d'usage avec une saisie donnée.
   *
   * @param input - Saisie (non validée).
   * @returns L'issue.
   */
  const run = (input: unknown) => verifyContact(doubles.dependencies, TEST_CONTEXT, input);

  it('transmet au writer la session du JWT, le contact, le jeu et la signature DÉCODÉE ; renvoie done', async () => {
    // Act
    const result = await run(VERIFICATION_INPUT);

    // Assert : la signature arrive en octets (64), jamais en texte.
    expect(result).toEqual({ outcome: 'done' });
    expect(doubles.writer.verifyContact).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION,
      CONTACT_USER_ID,
      KEY_ID,
      SIGNATURE_BYTES,
    );
    const signature = vi.mocked(doubles.writer.verifyContact).mock.calls[0]?.[3];
    expect(signature).toBeInstanceOf(Uint8Array);
  });

  it.each([
    ['contactId non UUID', { ...VERIFICATION_INPUT, contactId: 'toutes' }],
    [
      'injection de filtre PostgREST',
      { ...VERIFICATION_INPUT, contactId: `${CONTACT_USER_ID},owner_id.neq.x` },
    ],
    ['keyId non UUID', { ...VERIFICATION_INPUT, keyId: 'actif' }],
    ['signature trop courte', { ...VERIFICATION_INPUT, signature: SIGNATURE.slice(0, 80) }],
    ['signature démesurée', { ...VERIFICATION_INPUT, signature: 'A'.repeat(10_000) }],
    ['signature absente', { contactId: CONTACT_USER_ID, keyId: KEY_ID }],
    ['identité glissée dans le corps', { ...VERIFICATION_INPUT, userId: TEST_SESSION.userId }],
    ['état « vérifié » fourni par le client', { ...VERIFICATION_INPUT, verified: true }],
    ['corps nul', null],
  ])('refuse une saisie invalide (%s) sans compter ni écrire', async (_label, input: unknown) => {
    // Act
    const result = await run(input);

    // Assert
    expect(result).toEqual({ outcome: 'invalid_input' });
    expect(doubles.calls.filter((call) => /^(limiter\.|writer\.)/.test(call))).toEqual([]);
  });

  it('consomme le compteur contact_change de l’IP AVANT d’appeler la base', async () => {
    // Act
    await run(VERIFICATION_INPUT);

    // Assert
    const consume = doubles.calls.indexOf(CONSUME_CHANGE_IP);
    const write = doubles.calls.indexOf(`writer.verifyContact ${CONTACT_USER_ID} ${KEY_ID}`);
    expect(consume, `appels : ${doubles.calls.join(' | ')}`).toBeGreaterThanOrEqual(0);
    expect(write).toBeGreaterThan(consume);
    expect(doubles.calls.filter((call) => call.startsWith('limiter.'))).toEqual([
      CONSUME_CHANGE_IP,
    ]);
  });

  it('refuse (throttled) quand l’IP a épuisé son quota, sans appeler la base', async () => {
    // Arrange
    doubles.auth.settings.locked.add(lockKey('contact_change', 'ip', IP_SUBJECT));

    // Act
    const result = await run(VERIFICATION_INPUT);

    // Assert
    expect(result).toEqual({ outcome: 'throttled' });
    expect(doubles.writer.verifyContact).not.toHaveBeenCalled();
  });

  it('refuse (unavailable) si le compteur ne répond pas : refus fermé, base jamais appelée', async () => {
    // Arrange
    doubles.auth.settings.limiterFailsOn = 'consume';

    // Act
    const result = await run(VERIFICATION_INPUT);

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.writer.verifyContact).not.toHaveBeenCalled();
    expect(technicalEvents()).toEqual(['attempt_limiter_unavailable']);
  });

  it('laisse remonter une erreur inattendue du compteur, sans appeler la base', async () => {
    // Arrange
    vi.spyOn(doubles.auth.dependencies.limiter, 'consume').mockRejectedValue(
      new Error('inattendue'),
    );

    // Act + Assert
    await expect(run(VERIFICATION_INPUT)).rejects.toThrow('inattendue');
    expect(doubles.writer.verifyContact).not.toHaveBeenCalled();
  });

  it.each([
    ['not_found (pas un contact, IDOR, ou jeu qui n’est plus actif)', 'not_found', 'not_found'],
    ['forbidden', 'forbidden', 'forbidden'],
    ['failed', 'failed', 'unavailable'],
  ] as const)('traduit le résultat %s de la base', async (_label, base, expected) => {
    // Arrange
    doubles.settings.verifyResult = base satisfies ContactWriteResult;

    // Act
    const result = await run(VERIFICATION_INPUT);

    // Assert
    expect(result).toEqual({ outcome: expected });
  });

  it('ne journalise ni la signature, ni le contact, ni le jeu de clés (règle 5)', async () => {
    // Arrange : panne de la base, cas le plus bavard.
    doubles.settings.verifyResult = 'failed';

    // Act
    await run(VERIFICATION_INPUT);

    // Assert
    const output = rawTechnicalOutput();
    expect(output).not.toContain(SIGNATURE);
    expect(output).not.toContain(CONTACT_USER_ID);
    expect(output).not.toContain(KEY_ID);
  });

  it('n’envoie aucun email et ne planifie rien (ADR 0013)', async () => {
    // Act
    await run(VERIFICATION_INPUT);

    // Assert
    expect(doubles.background.schedule).not.toHaveBeenCalled();
    expect(doubles.auth.sentMails).toEqual([]);
  });
});
