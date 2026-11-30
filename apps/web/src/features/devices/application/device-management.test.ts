/**
 * Tests des cas d'usage de la gestion des appareils (étape 3d, ADR 0012) :
 * liste, réauthentification par le mot de passe sans nouvelle session, et
 * déconnexion d'un autre appareil (doublures, sans réseau ni base).
 *
 * Règles protégées :
 * - ordre des contrôles et refus fermé : sans session → `not_signed_in` ;
 *   compte MFA en `aal1` → `mfa_required` ; état MFA illisible →
 *   `unavailable` ; aucun autre port n'est appelé ensuite ;
 * - Zod strict AVANT tout compteur : un `userId` ou un `sessionId` glissé dans
 *   le corps est refusé ; identité et session viennent TOUJOURS du JWT ;
 * - réauthentification : compte MFA sans code → `code_required` sans rien
 *   compter ; compteurs `sign_in` (IP puis email du compte, lu par l'API
 *   admin et normalisé) AVANT l'ouverture de la session de preuve ; si MFA,
 *   `mfa_verify` puis réclamation du code (anti-rejeu) avant l'ouverture ;
 *   code rejoué, mot de passe ou code faux → `rejected`, `sign_in_failed`
 *   journalisé, aucun enregistrement en base ; compteur indisponible ou base
 *   qui refuse → `unavailable` (session de preuve fermée) ; succès →
 *   compteurs effacés ;
 * - déconnexion : `42501` → réauthentification demandée ; email
 *   `device_revoked` envoyé APRÈS l'acceptation de la base, jamais sinon ;
 *   email illisible → code technique fermé, déconnexion annoncée quand même.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import {
  KNOWN_FACTOR_ID,
  lockKey,
  TEST_CONTEXT,
  TEST_EMAIL,
  TEST_SESSION,
} from '../../auth/application/test-doubles';
import {
  listAccountDevices,
  reauthenticateWithPassword,
  revokeOtherDevice,
} from './device-management';
import {
  ACTIVE_DEVICES,
  createDeviceDoubles,
  OTHER_DEVICE_ID,
  PROOF_SESSION_ID,
  type DeviceDoubles,
} from './test-doubles';

/** Mot de passe saisi (jamais réel). */
const PASSWORD = 'une phrase de passe de test';
/** Code TOTP saisi. */
const CODE = '123456';
/** Sujet IP du contexte de test. */
const IP_SUBJECT = `ip:${TEST_CONTEXT.clientIp}`;
/** Réservations attendues sur les compteurs de connexion. */
const CONSUME_SIGN_IN_IP = `limiter.consume sign_in/ip/${IP_SUBJECT}`;
const CONSUME_SIGN_IN_EMAIL = `limiter.consume sign_in/identifier/email:${TEST_EMAIL}`;
/** Réservations attendues sur les compteurs de l'étape MFA. */
const CONSUME_MFA_IP = `limiter.consume mfa_verify/ip/${IP_SUBJECT}`;
const CONSUME_MFA_ACCOUNT = `limiter.consume mfa_verify/identifier/account:${TEST_SESSION.userId}`;
/** Effacements attendus après une preuve enregistrée. */
const CLEAR_SIGN_IN_EMAIL = `limiter.clear sign_in/email:${TEST_EMAIL}`;
const CLEAR_MFA_ACCOUNT = `limiter.clear mfa_verify/account:${TEST_SESSION.userId}`;
/** Appels des ports propres aux appareils (aucun ne doit suivre un refus commun). */
const DEVICE_PORT_CALLS = /^(devices\.|proof\.|reauthentications\.|limiter\.|mail |admin\.)/;

let doubles: DeviceDoubles;
let technicalOutput: MockInstance<typeof console.warn>[];

beforeEach(() => {
  doubles = createDeviceDoubles();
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
 * Vérifie que des appels apparaissent tous, dans cet ordre, dans le journal.
 *
 * @param calls - Journal des appels.
 * @param expected - Appels attendus, dans l'ordre.
 */
function expectInOrder(calls: readonly string[], expected: readonly string[]): void {
  const indexes = expected.map((call) => calls.indexOf(call));
  expect(
    indexes.every((index) => index >= 0),
    `appels : ${calls.join(' | ')}`,
  ).toBe(true);
  expect([...indexes].sort((left, right) => left - right)).toEqual(indexes);
}

/** Compte avec MFA (facteur connu) et session `aal2`. */
function useMfaAccount(): void {
  doubles.auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];
  doubles.auth.settings.currentSession = { ...TEST_SESSION, assuranceLevel: 'aal2' };
}

/** Les trois opérations, appelées avec une entrée valide. */
const OPERATIONS = [
  ['listAccountDevices', () => listAccountDevices(doubles.dependencies)],
  [
    'reauthenticateWithPassword',
    () =>
      reauthenticateWithPassword(doubles.dependencies, TEST_CONTEXT, {
        currentPassword: PASSWORD,
      }),
  ],
  [
    'revokeOtherDevice',
    () => revokeOtherDevice(doubles.dependencies, { deviceId: OTHER_DEVICE_ID }),
  ],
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
      expect(doubles.calls.filter((call) => DEVICE_PORT_CALLS.test(call))).toEqual([]);
      expect(doubles.auth.auditEntries).toEqual([]);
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
});

describe('listAccountDevices', () => {
  it('liste les appareils du compte avec le fuseau du profil', async () => {
    // Act
    const result = await listAccountDevices(doubles.dependencies);

    // Assert
    expect(result).toEqual({
      outcome: 'listed',
      devices: ACTIVE_DEVICES,
      timezone: 'Pacific/Kiritimati',
    });
    expect(doubles.devices.listActive).toHaveBeenCalledWith(TEST_SESSION);
    expect(doubles.devices.readTimezone).toHaveBeenCalledWith(TEST_SESSION);
  });

  it('se rabat sur le fuseau par défaut si le profil est illisible (affichage seulement)', async () => {
    // Arrange
    doubles.settings.timezone = null;

    // Act
    const result = await listAccountDevices(doubles.dependencies);

    // Assert
    expect(result).toEqual({
      outcome: 'listed',
      devices: ACTIVE_DEVICES,
      timezone: 'Europe/Paris',
    });
  });

  it('renvoie unavailable si les appareils ne peuvent pas être lus (jamais une liste vide)', async () => {
    // Arrange
    doubles.settings.devices = null;

    // Act
    const result = await listAccountDevices(doubles.dependencies);

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
  });

  it('accepte une session aal2 d’un compte MFA', async () => {
    // Arrange
    useMfaAccount();

    // Act
    const result = await listAccountDevices(doubles.dependencies);

    // Assert
    expect(result.outcome).toBe('listed');
  });
});

describe('reauthenticateWithPassword : validation de l’entrée', () => {
  it.each([
    ['vide', {}],
    ['mot de passe vide', { currentPassword: '' }],
    ['code mal formé', { currentPassword: PASSWORD, code: '12ab56' }],
    ['identité glissée dans le corps (userId)', { currentPassword: PASSWORD, userId: 'x' }],
    [
      'session glissée dans le corps (sessionId)',
      { currentPassword: PASSWORD, sessionId: PROOF_SESSION_ID },
    ],
    ['email glissé dans le corps', { currentPassword: PASSWORD, email: 'mallory@exemple.test' }],
    ['non objet', 'mot de passe'],
    ['null', null],
  ])('refuse une entrée invalide (%s) avant tout compteur', async (_label, input) => {
    // Act
    const result = await reauthenticateWithPassword(doubles.dependencies, TEST_CONTEXT, input);

    // Assert
    expect(result).toEqual({ outcome: 'invalid_input' });
    expect(doubles.calls.filter((call) => DEVICE_PORT_CALLS.test(call))).toEqual([]);
  });
});

describe('reauthenticateWithPassword : compte sans MFA', () => {
  it('compte l’essai (IP puis email du compte) AVANT d’ouvrir la session de preuve, puis enregistre la preuve', async () => {
    // Act
    const result = await reauthenticateWithPassword(doubles.dependencies, TEST_CONTEXT, {
      currentPassword: PASSWORD,
    });

    // Assert : ordre des contrôles.
    expect(result).toEqual({ outcome: 'reauthenticated' });
    expectInOrder(doubles.calls, [
      'auth.getVerifiedSession',
      'admin.getEmail',
      CONSUME_SIGN_IN_IP,
      CONSUME_SIGN_IN_EMAIL,
      'proof.open',
      'reauthentications.record',
      CLEAR_SIGN_IN_EMAIL,
    ]);
    // Aucun compteur MFA pour un compte sans MFA.
    expect(doubles.calls.some((call) => call.includes('mfa_verify'))).toBe(false);
    expect(doubles.calls).not.toContain('mfa.claimTotpCode');
    // Assert : identité et session tirées du JWT.
    expect(doubles.auth.administration.getEmail).toHaveBeenCalledWith(TEST_SESSION.userId);
    expect(doubles.proofSessions.open).toHaveBeenCalledWith(TEST_EMAIL, PASSWORD, null);
    expect(doubles.reauthentications.record).toHaveBeenCalledWith(
      TEST_SESSION.userId,
      TEST_SESSION.sessionId,
      PROOF_SESSION_ID,
    );
    expect(doubles.discard).not.toHaveBeenCalled();
  });

  it('normalise l’email lu par l’API admin, comme à la connexion (même compteur)', async () => {
    // Arrange
    doubles.auth.settings.email = '  Alice@Exemple.TEST ';

    // Act
    await reauthenticateWithPassword(doubles.dependencies, TEST_CONTEXT, {
      currentPassword: PASSWORD,
    });

    // Assert
    expect(doubles.calls).toContain(CONSUME_SIGN_IN_EMAIL);
    expect(doubles.proofSessions.open).toHaveBeenCalledWith(TEST_EMAIL, PASSWORD, null);
  });

  it('ignore un code fourni pour un compte sans MFA (le serveur décide seul)', async () => {
    // Act
    const result = await reauthenticateWithPassword(doubles.dependencies, TEST_CONTEXT, {
      currentPassword: PASSWORD,
      code: CODE,
    });

    // Assert
    expect(result).toEqual({ outcome: 'reauthenticated' });
    expect(doubles.proofSessions.open).toHaveBeenCalledWith(TEST_EMAIL, PASSWORD, null);
    expect(doubles.calls).not.toContain('mfa.claimTotpCode');
  });

  it('mot de passe faux : rejected, sign_in_failed journalisé, rien enregistré en base', async () => {
    // Arrange
    doubles.settings.proofOutcome = 'rejected';

    // Act
    const result = await reauthenticateWithPassword(doubles.dependencies, TEST_CONTEXT, {
      currentPassword: PASSWORD,
    });

    // Assert
    expect(result).toEqual({ outcome: 'rejected' });
    expect(doubles.auth.auditEntries).toEqual([
      {
        event: 'sign_in_failed',
        actorId: null,
        targetId: TEST_SESSION.userId,
        ipHash: new TextEncoder().encode(`audit-ip:${TEST_CONTEXT.clientIp}`),
      },
    ]);
    expect(doubles.reauthentications.record).not.toHaveBeenCalled();
    // L'échec ne remet pas le compteur à zéro.
    expect(doubles.calls.some((call) => call.startsWith('limiter.clear'))).toBe(false);
  });

  it.each([
    ['IP', lockKey('sign_in', 'ip', IP_SUBJECT)],
    ['email du compte', lockKey('sign_in', 'identifier', `email:${TEST_EMAIL}`)],
  ])('verrou sur %s : throttled sans ouvrir de session de preuve', async (_label, key) => {
    // Arrange
    doubles.auth.settings.locked.add(key);

    // Act
    const result = await reauthenticateWithPassword(doubles.dependencies, TEST_CONTEXT, {
      currentPassword: PASSWORD,
    });

    // Assert
    expect(result).toEqual({ outcome: 'throttled' });
    expect(doubles.proofSessions.open).not.toHaveBeenCalled();
    expect(doubles.reauthentications.record).not.toHaveBeenCalled();
  });

  it('journalise le déclenchement du verrou (sign_in_throttled), puis laisse passer l’essai', async () => {
    // Arrange
    doubles.auth.settings.lockTriggered.add(
      lockKey('sign_in', 'identifier', `email:${TEST_EMAIL}`),
    );

    // Act
    await reauthenticateWithPassword(doubles.dependencies, TEST_CONTEXT, {
      currentPassword: PASSWORD,
    });

    // Assert
    expectInOrder(doubles.calls, [CONSUME_SIGN_IN_EMAIL, 'audit sign_in_throttled', 'proof.open']);
  });

  it('compteur indisponible : unavailable, aucune session de preuve ouverte (refus fermé)', async () => {
    // Arrange
    doubles.auth.settings.limiterFailsOn = 'consume';

    // Act
    const result = await reauthenticateWithPassword(doubles.dependencies, TEST_CONTEXT, {
      currentPassword: PASSWORD,
    });

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.proofSessions.open).not.toHaveBeenCalled();
  });

  it('email du compte illisible : unavailable avant tout compteur', async () => {
    // Arrange
    doubles.auth.settings.email = null;

    // Act
    const result = await reauthenticateWithPassword(doubles.dependencies, TEST_CONTEXT, {
      currentPassword: PASSWORD,
    });

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    // Aucun compteur de l'action ; seul celui de l'alerte (ADR 0023, D1).
    expect(
      doubles.calls.some(
        (call) => call.startsWith('limiter.') && !call.includes('security_email/'),
      ),
    ).toBe(false);
    expect(doubles.proofSessions.open).not.toHaveBeenCalled();
  });

  it('Supabase Auth en panne : unavailable, sans journal d’échec ni enregistrement', async () => {
    // Arrange
    doubles.settings.proofOutcome = 'unavailable';

    // Act
    const result = await reauthenticateWithPassword(doubles.dependencies, TEST_CONTEXT, {
      currentPassword: PASSWORD,
    });

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.auth.auditEntries).toEqual([]);
    expect(doubles.reauthentications.record).not.toHaveBeenCalled();
  });

  it.each(['refused', 'failed'] as const)(
    'base qui répond %s : session de preuve fermée, unavailable, compteurs gardés',
    async (recordResult) => {
      // Arrange
      doubles.settings.recordResult = recordResult;

      // Act
      const result = await reauthenticateWithPassword(doubles.dependencies, TEST_CONTEXT, {
        currentPassword: PASSWORD,
      });

      // Assert
      expect(result).toEqual({ outcome: 'unavailable' });
      expect(doubles.discard).toHaveBeenCalledOnce();
      expectInOrder(doubles.calls, ['reauthentications.record', 'proof.discard']);
      expect(doubles.calls.some((call) => call.startsWith('limiter.clear'))).toBe(false);
    },
  );

  it('effacement du compteur en panne après la preuve : reauthenticated quand même, code technique fermé', async () => {
    // Arrange
    doubles.auth.settings.limiterFailsOn = 'clear';

    // Act
    const result = await reauthenticateWithPassword(doubles.dependencies, TEST_CONTEXT, {
      currentPassword: PASSWORD,
    });

    // Assert
    expect(result).toEqual({ outcome: 'reauthenticated' });
    expect(technicalEvents()).toEqual(['attempt_limiter_unavailable']);
  });

  it('propage une erreur inattendue d’un port (pas un refus silencieux)', async () => {
    // Arrange
    doubles.proofSessions.open.mockRejectedValueOnce(new Error('inattendue'));

    // Act + Assert
    await expect(
      reauthenticateWithPassword(doubles.dependencies, TEST_CONTEXT, {
        currentPassword: PASSWORD,
      }),
    ).rejects.toThrow('inattendue');
  });
});

describe('reauthenticateWithPassword : compte avec MFA', () => {
  beforeEach(() => {
    useMfaAccount();
  });

  it('exige le code (code_required) sans consommer aucun compteur ni lire l’email', async () => {
    // Act
    const result = await reauthenticateWithPassword(doubles.dependencies, TEST_CONTEXT, {
      currentPassword: PASSWORD,
    });

    // Assert
    expect(result).toEqual({ outcome: 'code_required' });
    expect(doubles.calls.some((call) => call.startsWith('limiter.'))).toBe(false);
    expect(doubles.calls).not.toContain('admin.getEmail');
    expect(doubles.proofSessions.open).not.toHaveBeenCalled();
  });

  it('compte sign_in, puis mfa_verify, puis réclame le code, AVANT d’ouvrir la session de preuve avec le TOTP', async () => {
    // Act
    const result = await reauthenticateWithPassword(doubles.dependencies, TEST_CONTEXT, {
      currentPassword: PASSWORD,
      code: CODE,
    });

    // Assert
    expect(result).toEqual({ outcome: 'reauthenticated' });
    expectInOrder(doubles.calls, [
      CONSUME_SIGN_IN_IP,
      CONSUME_SIGN_IN_EMAIL,
      CONSUME_MFA_IP,
      CONSUME_MFA_ACCOUNT,
      'mfa.claimTotpCode',
      `proof.open totp:${KNOWN_FACTOR_ID}`,
      'reauthentications.record',
      CLEAR_SIGN_IN_EMAIL,
      CLEAR_MFA_ACCOUNT,
    ]);
    expect(doubles.proofSessions.open).toHaveBeenCalledWith(TEST_EMAIL, PASSWORD, {
      factorId: KNOWN_FACTOR_ID,
      code: CODE,
    });
    // Code réclamé pour le compte du JWT.
    expect(doubles.auth.mfa.claimTotpCode).toHaveBeenCalledWith(
      TEST_SESSION.userId,
      new TextEncoder().encode(`totp:${TEST_SESSION.userId}:${CODE}`),
    );
  });

  it('code rejoué : rejected et sign_in_failed, sans présenter le code à Supabase Auth', async () => {
    // Arrange
    doubles.auth.settings.claimResult = 'replayed';

    // Act
    const result = await reauthenticateWithPassword(doubles.dependencies, TEST_CONTEXT, {
      currentPassword: PASSWORD,
      code: CODE,
    });

    // Assert
    expect(result).toEqual({ outcome: 'rejected' });
    expect(doubles.proofSessions.open).not.toHaveBeenCalled();
    expect(doubles.reauthentications.record).not.toHaveBeenCalled();
    expect(doubles.auth.auditEntries.map((entry) => entry.event)).toEqual(['sign_in_failed']);
  });

  it('registre anti-rejeu indisponible : unavailable, aucun appel à Supabase Auth', async () => {
    // Arrange
    doubles.auth.settings.claimResult = 'failed';

    // Act
    const result = await reauthenticateWithPassword(doubles.dependencies, TEST_CONTEXT, {
      currentPassword: PASSWORD,
      code: CODE,
    });

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.proofSessions.open).not.toHaveBeenCalled();
  });

  it.each([
    ['IP', lockKey('mfa_verify', 'ip', IP_SUBJECT)],
    ['compte', lockKey('mfa_verify', 'identifier', `account:${TEST_SESSION.userId}`)],
  ])('verrou MFA sur %s : throttled, code ni réclamé ni présenté', async (_label, key) => {
    // Arrange
    doubles.auth.settings.locked.add(key);

    // Act
    const result = await reauthenticateWithPassword(doubles.dependencies, TEST_CONTEXT, {
      currentPassword: PASSWORD,
      code: CODE,
    });

    // Assert
    expect(result).toEqual({ outcome: 'throttled' });
    expect(doubles.calls).not.toContain('mfa.claimTotpCode');
    expect(doubles.proofSessions.open).not.toHaveBeenCalled();
  });

  it('mot de passe ou code faux : rejected, compteurs gardés, rien enregistré', async () => {
    // Arrange
    doubles.settings.proofOutcome = 'rejected';

    // Act
    const result = await reauthenticateWithPassword(doubles.dependencies, TEST_CONTEXT, {
      currentPassword: PASSWORD,
      code: CODE,
    });

    // Assert
    expect(result).toEqual({ outcome: 'rejected' });
    expect(doubles.auth.auditEntries.map((entry) => entry.event)).toEqual(['sign_in_failed']);
    expect(doubles.reauthentications.record).not.toHaveBeenCalled();
    expect(doubles.calls.some((call) => call.startsWith('limiter.clear'))).toBe(false);
  });

  it('base qui refuse la session de preuve : session fermée, unavailable', async () => {
    // Arrange
    doubles.settings.recordResult = 'refused';

    // Act
    const result = await reauthenticateWithPassword(doubles.dependencies, TEST_CONTEXT, {
      currentPassword: PASSWORD,
      code: CODE,
    });

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.discard).toHaveBeenCalledOnce();
    expect(doubles.calls).not.toContain(CLEAR_MFA_ACCOUNT);
  });
});

describe('revokeOtherDevice', () => {
  it('déconnecte l’appareil sous la session du JWT, puis prévient le titulaire APRÈS la base', async () => {
    // Act
    const result = await revokeOtherDevice(doubles.dependencies, { deviceId: OTHER_DEVICE_ID });

    // Assert
    expect(result).toEqual({ outcome: 'revoked' });
    expect(doubles.devices.revokeOther).toHaveBeenCalledWith(TEST_SESSION, OTHER_DEVICE_ID);
    expectInOrder(doubles.calls, ['devices.revokeOther', 'admin.getEmail', 'mail device_revoked']);
    expect(doubles.auth.administration.getEmail).toHaveBeenCalledWith(TEST_SESSION.userId);
    expect(doubles.auth.sentMails).toEqual([{ to: TEST_EMAIL, notice: 'device_revoked' }]);
  });

  it.each([
    ['vide', {}],
    ['texte libre', { deviceId: 'tous' }],
    ['injection de filtre', { deviceId: `${OTHER_DEVICE_ID},user_id.neq.x` }],
    ['identité glissée dans le corps', { deviceId: OTHER_DEVICE_ID, userId: TEST_SESSION.userId }],
    ['session glissée dans le corps', { deviceId: OTHER_DEVICE_ID, sessionId: PROOF_SESSION_ID }],
    ['null', null],
  ])('refuse une entrée invalide (%s) sans toucher à la base', async (_label, input) => {
    // Act
    const result = await revokeOtherDevice(doubles.dependencies, input);

    // Assert
    expect(result).toEqual({ outcome: 'invalid_input' });
    expect(doubles.devices.revokeOther).not.toHaveBeenCalled();
    expect(doubles.auth.sentMails).toEqual([]);
  });

  it.each([
    ['not_found', { outcome: 'not_found' }],
    ['reauthentication_required', { outcome: 'reauthentication_required' }],
    ['failed', { outcome: 'unavailable' }],
  ] as const)('base qui répond %s : aucun email envoyé', async (revokeResult, expected) => {
    // Arrange
    doubles.settings.revokeResult = revokeResult;

    // Act
    const result = await revokeOtherDevice(doubles.dependencies, { deviceId: OTHER_DEVICE_ID });

    // Assert
    expect(result).toEqual(expected);
    expect(doubles.auth.sentMails).toEqual([]);
    expect(doubles.calls).not.toContain('admin.getEmail');
  });

  it('plafond de l’alerte atteint : revoked quand même, aucun email (ADR 0023, D1)', async () => {
    // Arrange
    const alertSubject = `account:${TEST_SESSION.userId}:device_revoked`;
    doubles.auth.settings.locked.add(lockKey('security_email', 'identifier', alertSubject));

    // Act
    const result = await revokeOtherDevice(doubles.dependencies, { deviceId: OTHER_DEVICE_ID });

    // Assert : la déconnexion est faite ; le compteur est consulté après la
    // base, et rien ne part.
    expect(result).toEqual({ outcome: 'revoked' });
    expectInOrder(doubles.calls, [
      'devices.revokeOther',
      'admin.getEmail',
      `limiter.consume security_email/identifier/${alertSubject}`,
    ]);
    expect(doubles.calls.some((call) => call.startsWith('mail '))).toBe(false);
    expect(doubles.auth.sentMails).toEqual([]);
    expect(technicalEvents()).toEqual(['security_mail_capped']);
  });

  it('compteur de l’alerte en panne : revoked et email envoyé quand même (échec ouvert)', async () => {
    // Arrange : seul le compteur de l'alerte est appelé dans ce parcours.
    doubles.auth.settings.limiterFailsOn = 'consume';

    // Act
    const result = await revokeOtherDevice(doubles.dependencies, { deviceId: OTHER_DEVICE_ID });

    // Assert
    expect(result).toEqual({ outcome: 'revoked' });
    expect(doubles.auth.sentMails).toEqual([{ to: TEST_EMAIL, notice: 'device_revoked' }]);
    expect(technicalEvents()).toEqual(['attempt_limiter_unavailable']);
  });

  it('email illisible : revoked quand même, code technique security_mail_unavailable sans donnée', async () => {
    // Arrange
    doubles.auth.settings.email = null;

    // Act
    const result = await revokeOtherDevice(doubles.dependencies, { deviceId: OTHER_DEVICE_ID });

    // Assert
    expect(result).toEqual({ outcome: 'revoked' });
    expect(doubles.auth.sentMails).toEqual([]);
    expect(technicalEvents()).toEqual(['security_mail_unavailable']);
    const written = technicalOutput.flatMap((spy) => spy.mock.calls.map(String)).join('\n');
    expect(written).not.toContain(OTHER_DEVICE_ID);
    expect(written).not.toContain(TEST_SESSION.userId);
  });

  it('n’exige aucun compteur ni mot de passe : la base décide seule de la fraîcheur', async () => {
    // Act
    await revokeOtherDevice(doubles.dependencies, { deviceId: OTHER_DEVICE_ID });

    // Assert
    // Aucun compteur de l'action ; seul celui de l'alerte (ADR 0023, D1).
    expect(
      doubles.calls.some(
        (call) => call.startsWith('limiter.') && !call.includes('security_email/'),
      ),
    ).toBe(false);
    expect(doubles.proofSessions.open).not.toHaveBeenCalled();
  });
});

describe('reauthenticateWithPassword : relecture de sécurité 3d', () => {
  /** Facteur vérifié enrôlé hors de notre parcours (inconnu du registre). */
  const UNKNOWN_FACTOR_ID = '0190f0f0-0000-7000-8000-0000000000e9';

  it('N1 : retire les facteurs vérifiés inconnus du registre AVANT d’ouvrir la session de preuve, puis aboutit sans code', async () => {
    // Arrange : compte sans MFA connue, mais un TOTP enrôlé directement auprès de GoTrue.
    doubles.auth.settings.totpFactors = [{ id: UNKNOWN_FACTOR_ID, verified: true }];
    doubles.auth.settings.unknownFactors = [UNKNOWN_FACTOR_ID];

    // Act
    const result = await reauthenticateWithPassword(doubles.dependencies, TEST_CONTEXT, {
      currentPassword: PASSWORD,
    });

    // Assert
    expect(result).toEqual({ outcome: 'reauthenticated' });
    expectInOrder(doubles.calls, ['admin.deleteFactor', 'proof.open']);
    expect(doubles.auth.administration.deleteFactor).toHaveBeenCalledWith(
      TEST_SESSION.userId,
      UNKNOWN_FACTOR_ID,
    );
    expect(doubles.auth.auditEntries.map((entry) => entry.event)).toContain('mfa_factor_removed');
    expect(doubles.proofSessions.open).toHaveBeenCalledWith(TEST_EMAIL, PASSWORD, null);
  });

  it('N1 : facteur inconnu impossible à retirer → unavailable, sans compteur ni session de preuve', async () => {
    // Arrange
    doubles.auth.settings.totpFactors = [{ id: UNKNOWN_FACTOR_ID, verified: true }];
    doubles.auth.settings.unknownFactors = [UNKNOWN_FACTOR_ID];
    doubles.auth.settings.deleteFactorResult = false;

    // Act
    const result = await reauthenticateWithPassword(doubles.dependencies, TEST_CONTEXT, {
      currentPassword: PASSWORD,
    });

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.calls).not.toContain('proof.open');
    expect(doubles.calls.some((call) => call.startsWith('limiter.consume'))).toBe(false);
  });

  it('N2 : une preuve enregistrée est journalisée sign_in_succeeded (acteur et cible : le compte du JWT)', async () => {
    // Act
    await reauthenticateWithPassword(doubles.dependencies, TEST_CONTEXT, {
      currentPassword: PASSWORD,
    });

    // Assert
    const succeeded = doubles.auth.auditEntries.filter(
      (entry) => entry.event === 'sign_in_succeeded',
    );
    expect(succeeded).toHaveLength(1);
    expect(succeeded[0]).toMatchObject({
      actorId: TEST_SESSION.userId,
      targetId: TEST_SESSION.userId,
    });
  });

  it('N2 : aucune ligne sign_in_succeeded quand la base refuse la preuve', async () => {
    // Arrange
    doubles.settings.recordResult = 'refused';

    // Act
    await reauthenticateWithPassword(doubles.dependencies, TEST_CONTEXT, {
      currentPassword: PASSWORD,
    });

    // Assert
    expect(doubles.auth.auditEntries.map((entry) => entry.event)).not.toContain(
      'sign_in_succeeded',
    );
  });
});

describe('reauthenticateWithPassword : erreur inattendue de la base', () => {
  it('ferme la session de preuve puis propage l’erreur', async () => {
    // Arrange
    const failure = new Error('panne inattendue');
    doubles.reauthentications.record.mockImplementationOnce(() => Promise.reject(failure));

    // Act + Assert
    await expect(
      reauthenticateWithPassword(doubles.dependencies, TEST_CONTEXT, {
        currentPassword: PASSWORD,
      }),
    ).rejects.toBe(failure);
    expect(doubles.calls).toContain('proof.discard');
  });
});
