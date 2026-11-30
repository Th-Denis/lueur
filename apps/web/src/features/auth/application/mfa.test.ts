/**
 * Tests des cas d'usage de la MFA TOTP (étape 3b-2), avec les doublures de
 * test-doubles.ts : aucun réseau, aucune base, heure du serveur fixe.
 *
 * Règles protégées (ADR 0008 et 0010, specs 7 bis) :
 * - fraîcheur : activer ou retirer la MFA exige un PREMIER facteur (liste
 *   fermée) de moins de 10 minutes ; un code TOTP ou un lien de
 *   réinitialisation ne « rajeunit » pas la session ; une date dans le futur
 *   au-delà d'une minute n'est pas une preuve ;
 * - seuls les facteurs enrôlés par notre parcours protègent le compte : un
 *   facteur vérifié inconnu du registre est supprimé, journalisé et signalé
 *   par UN email ; si la suppression échoue, refus fermé ;
 * - chaque code (TOTP ou de secours) est réservé pour l'IP puis pour le
 *   compte (`mfa_verify`) AVANT toute vérification ; compteur indisponible :
 *   refus fermé ; verrou journalisé à son déclenchement seulement ;
 * - un code de secours : consommé, puis TOTP retiré par l'API admin, journal,
 *   email au titulaire, session renouvelée ;
 * - activation : le facteur du formulaire doit être un facteur NON vérifié du
 *   compte ; les codes de secours ne sortent qu'une fois enregistrés, sinon le
 *   facteur tout juste vérifié est retiré (échec du retrait signalé, D6) ;
 * - `checkSecondFactor` (D3) : aal2, ou aucun facteur connu, sinon refus ;
 * - un échec de l'effacement du compteur après un succès ne transforme pas
 *   ce succès en échec (D2) ; un retrait partiel de facteurs inconnus est
 *   quand même signalé au titulaire (D5).
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import {
  checkSecondFactor,
  confirmTotpEnrollment,
  disableTotp,
  evaluateMfaGate,
  FIRST_FACTOR_FRESHNESS_MS,
  hasRecentFirstFactor,
  readMfaState,
  redeemRecoveryCodeAtSignIn,
  startTotpEnrollment,
  verifyTotpAtSignIn,
} from './mfa';
import type { AuthenticationMethod, VerifiedSession } from './ports';
import {
  createAuthDoubles,
  describeSubject,
  KNOWN_FACTOR_ID,
  lockKey,
  MALFORMED_RECOVERY_CODE,
  PENDING_FACTOR_ID,
  TEST_CONTEXT,
  TEST_EMAIL,
  TEST_SESSION,
  UNKNOWN_FACTOR_ID,
  type AuthDoubles,
} from './test-doubles';

/** Heure du serveur des tests. */
const NOW = TEST_CONTEXT.now;
/** Sujets des compteurs MFA, tels que relus par `describeSubject`. */
const IP_SUBJECT = `ip:${TEST_CONTEXT.clientIp}`;
const ACCOUNT_SUBJECT = `account:${TEST_SESSION.userId}`;
/** Réservations attendues, dans le journal des appels. */
const CONSUME_IP = `limiter.consume mfa_verify/ip/${IP_SUBJECT}`;
const CONSUME_ACCOUNT = `limiter.consume mfa_verify/identifier/${ACCOUNT_SUBJECT}`;
const CLEAR_ACCOUNT = `limiter.clear mfa_verify/${ACCOUNT_SUBJECT}`;
/** Empreinte d'IP attendue dans le journal de sécurité. */
const AUDIT_IP_HASH = new TextEncoder().encode(`audit-ip:${TEST_CONTEXT.clientIp}`);
/** Code TOTP bien formé. */
const TOTP_CODE = '123456';
/** Code de secours bien formé (la vraie forme est vérifiée par packages/crypto). */
const RECOVERY_CODE = '7K3M-QX9D-T2HB';

/**
 * Date relative à l'heure du serveur.
 *
 * @param offsetMs - Décalage en millisecondes (négatif : passé).
 * @returns La date.
 */
function at(offsetMs: number): Date {
  return new Date(NOW.getTime() + offsetMs);
}

/**
 * Session de test avec des méthodes et un niveau d'assurance donnés.
 *
 * @param methods - Claim `amr`.
 * @param assuranceLevel - Claim `aal`.
 * @returns La session.
 */
function sessionWith(
  methods: readonly AuthenticationMethod[],
  assuranceLevel: 'aal1' | 'aal2' = 'aal1',
): VerifiedSession {
  return { ...TEST_SESSION, authenticationMethods: methods, assuranceLevel };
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

/**
 * Appels du compteur de tentatives seulement.
 *
 * @param doubles - Doublures.
 * @returns Les appels `limiter.*`.
 */
function limiterCalls(doubles: AuthDoubles): string[] {
  return doubles.calls.filter((call) => call.startsWith('limiter.'));
}

let doubles: AuthDoubles;

beforeEach(() => {
  doubles = createAuthDoubles();
});

describe('hasRecentFirstFactor', () => {
  it.each(['password', 'otp', 'magiclink', 'oauth', 'sso/saml'])(
    'accepte un premier facteur %j tout juste utilisé',
    (method) => {
      expect(hasRecentFirstFactor(sessionWith([{ method, at: NOW }]), NOW)).toBe(true);
    },
  );

  it.each(['totp', 'recovery', 'Password', 'webauthn', 'anonymous', ''])(
    'refuse la méthode %j, hors de la liste fermée des premiers facteurs',
    (method) => {
      expect(hasRecentFirstFactor(sessionWith([{ method, at: NOW }]), NOW)).toBe(false);
    },
  );

  it('accepte un premier facteur d’exactement 10 minutes', () => {
    // Arrange
    const session = sessionWith([{ method: 'password', at: at(-FIRST_FACTOR_FRESHNESS_MS) }]);

    // Assert
    expect(hasRecentFirstFactor(session, NOW)).toBe(true);
  });

  it('refuse un premier facteur de 10 minutes et 1 milliseconde', () => {
    // Arrange
    const session = sessionWith([{ method: 'password', at: at(-FIRST_FACTOR_FRESHNESS_MS - 1) }]);

    // Assert
    expect(hasRecentFirstFactor(session, NOW)).toBe(false);
  });

  it('fixe la fraîcheur exigée à 10 minutes', () => {
    expect(FIRST_FACTOR_FRESHNESS_MS).toBe(600_000);
  });

  it('tolère une minute d’avance d’horloge au plus', () => {
    expect(hasRecentFirstFactor(sessionWith([{ method: 'password', at: at(60_000) }]), NOW)).toBe(
      true,
    );
    expect(hasRecentFirstFactor(sessionWith([{ method: 'password', at: at(60_001) }]), NOW)).toBe(
      false,
    );
  });

  it('refuse une date d’authentification située loin dans le futur', () => {
    // Arrange : sans la borne, « maintenant moins le futur » serait négatif,
    // donc toujours inférieur à 10 minutes.
    const session = sessionWith([{ method: 'password', at: new Date('2099-01-01T00:00:00Z') }]);

    // Assert
    expect(hasRecentFirstFactor(session, NOW)).toBe(false);
  });

  it('ne se laisse pas rajeunir par un code TOTP récent après un mot de passe ancien', () => {
    // Arrange
    const session = sessionWith(
      [
        { method: 'password', at: at(-60 * 60_000) },
        { method: 'totp', at: NOW },
      ],
      'aal2',
    );

    // Assert
    expect(hasRecentFirstFactor(session, NOW)).toBe(false);
  });

  it('accepte si l’un des premiers facteurs est récent', () => {
    // Arrange
    const session = sessionWith([
      { method: 'password', at: at(-60 * 60_000) },
      { method: 'magiclink', at: at(-60_000) },
    ]);

    // Assert
    expect(hasRecentFirstFactor(session, NOW)).toBe(true);
  });

  it('refuse une session sans méthode', () => {
    expect(hasRecentFirstFactor(sessionWith([]), NOW)).toBe(false);
  });
});

describe('readMfaState', () => {
  it('renvoie null sans interroger le registre quand Supabase Auth est en panne', async () => {
    // Arrange
    doubles.settings.totpFactors = null;

    // Act
    const state = await readMfaState(doubles.dependencies, TEST_SESSION);

    // Assert
    expect(state).toBeNull();
    expect(doubles.mfa.unknownVerifiedFactors).not.toHaveBeenCalled();
  });

  it('n’interroge pas le registre quand aucun facteur n’est vérifié', async () => {
    // Arrange
    doubles.settings.totpFactors = [{ id: PENDING_FACTOR_ID, verified: false }];

    // Act
    const state = await readMfaState(doubles.dependencies, TEST_SESSION);

    // Assert
    expect(state).toEqual({
      knownFactorId: null,
      unknownFactorIds: [],
      unverifiedFactorIds: [PENDING_FACTOR_ID],
    });
    expect(doubles.mfa.unknownVerifiedFactors).not.toHaveBeenCalled();
  });

  it('classe les facteurs en connu, inconnu du registre et non vérifié', async () => {
    // Arrange
    doubles.settings.totpFactors = [
      { id: UNKNOWN_FACTOR_ID, verified: true },
      { id: KNOWN_FACTOR_ID, verified: true },
      { id: PENDING_FACTOR_ID, verified: false },
    ];
    doubles.settings.unknownFactors = [UNKNOWN_FACTOR_ID];

    // Act
    const state = await readMfaState(doubles.dependencies, TEST_SESSION);

    // Assert : le registre est interrogé pour le compte de la session.
    expect(state).toEqual({
      knownFactorId: KNOWN_FACTOR_ID,
      unknownFactorIds: [UNKNOWN_FACTOR_ID],
      unverifiedFactorIds: [PENDING_FACTOR_ID],
    });
    expect(doubles.mfa.unknownVerifiedFactors).toHaveBeenCalledExactlyOnceWith(TEST_SESSION.userId);
  });

  it('ne traite jamais un facteur inconnu du registre comme connu', async () => {
    // Arrange
    doubles.settings.totpFactors = [{ id: UNKNOWN_FACTOR_ID, verified: true }];
    doubles.settings.unknownFactors = [UNKNOWN_FACTOR_ID];

    // Act
    const state = await readMfaState(doubles.dependencies, TEST_SESSION);

    // Assert
    expect(state?.knownFactorId).toBeNull();
  });

  it('renvoie null quand le registre est indisponible', async () => {
    // Arrange
    doubles.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];
    doubles.settings.unknownFactors = null;

    // Act + Assert
    expect(await readMfaState(doubles.dependencies, TEST_SESSION)).toBeNull();
  });
});

describe('evaluateMfaGate', () => {
  it('n’exige rien d’un compte sans facteur', async () => {
    // Act
    const gate = await evaluateMfaGate(doubles.dependencies, TEST_CONTEXT, TEST_SESSION);

    // Assert
    expect(gate).toBe('not_required');
    expect(doubles.administration.deleteFactor).not.toHaveBeenCalled();
    expect(doubles.sentMails).toEqual([]);
  });

  it('exige l’étape MFA d’une session aal1 dont le compte a un facteur connu', async () => {
    // Arrange
    doubles.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];

    // Act + Assert
    expect(await evaluateMfaGate(doubles.dependencies, TEST_CONTEXT, TEST_SESSION)).toBe(
      'required',
    );
  });

  it('n’exige plus l’étape MFA d’une session déjà aal2', async () => {
    // Arrange
    doubles.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];
    const session = sessionWith(TEST_SESSION.authenticationMethods, 'aal2');

    // Act + Assert
    expect(await evaluateMfaGate(doubles.dependencies, TEST_CONTEXT, session)).toBe('not_required');
  });

  it('supprime un facteur inconnu, le journalise sans acteur et prévient le titulaire', async () => {
    // Arrange : seul facteur du compte, ajouté hors du parcours.
    doubles.settings.totpFactors = [{ id: UNKNOWN_FACTOR_ID, verified: true }];
    doubles.settings.unknownFactors = [UNKNOWN_FACTOR_ID];

    // Act
    const gate = await evaluateMfaGate(doubles.dependencies, TEST_CONTEXT, TEST_SESSION);

    // Assert : il ne protège pas le compte, et ne bloque pas son titulaire.
    expect(gate).toBe('not_required');
    expect(doubles.administration.deleteFactor).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION.userId,
      UNKNOWN_FACTOR_ID,
    );
    expect(doubles.auditEntries).toEqual([
      {
        event: 'mfa_factor_removed',
        actorId: null,
        targetId: TEST_SESSION.userId,
        ipHash: AUDIT_IP_HASH,
      },
    ]);
    expect(doubles.sentMails).toEqual([{ to: TEST_EMAIL, notice: 'unknown_mfa_factor_removed' }]);
    expectInOrder(doubles.calls, [
      'admin.deleteFactor',
      'audit mfa_factor_removed',
      'admin.getEmail',
      'mail unknown_mfa_factor_removed',
    ]);
  });

  it('n’envoie qu’UN email pour plusieurs facteurs inconnus, et garde l’étape MFA du facteur connu', async () => {
    // Arrange
    const secondUnknown = '0190f0f0-0000-7000-8000-0000000000f4';
    doubles.settings.totpFactors = [
      { id: UNKNOWN_FACTOR_ID, verified: true },
      { id: KNOWN_FACTOR_ID, verified: true },
      { id: secondUnknown, verified: true },
    ];
    doubles.settings.unknownFactors = [UNKNOWN_FACTOR_ID, secondUnknown];

    // Act
    const gate = await evaluateMfaGate(doubles.dependencies, TEST_CONTEXT, TEST_SESSION);

    // Assert
    expect(gate).toBe('required');
    expect(doubles.administration.deleteFactor.mock.calls.map(([, id]) => id)).toEqual([
      UNKNOWN_FACTOR_ID,
      secondUnknown,
    ]);
    expect(doubles.auditEntries.map((entry) => entry.event)).toEqual([
      'mfa_factor_removed',
      'mfa_factor_removed',
    ]);
    expect(doubles.sentMails).toHaveLength(1);
    expect(doubles.administration.deleteFactor).not.toHaveBeenCalledWith(
      expect.anything(),
      KNOWN_FACTOR_ID,
    );
  });

  it('refuse (indisponible) quand la suppression d’un facteur inconnu échoue, sans journal ni email', async () => {
    // Arrange
    doubles.settings.totpFactors = [{ id: UNKNOWN_FACTOR_ID, verified: true }];
    doubles.settings.unknownFactors = [UNKNOWN_FACTOR_ID];
    doubles.settings.deleteFactorResult = false;

    // Act
    const gate = await evaluateMfaGate(doubles.dependencies, TEST_CONTEXT, TEST_SESSION);

    // Assert
    expect(gate).toBe('unavailable');
    expect(doubles.auditEntries).toEqual([]);
    expect(doubles.sentMails).toEqual([]);
  });

  it('supprime le facteur sans email quand l’adresse du titulaire est illisible', async () => {
    // Arrange
    doubles.settings.totpFactors = [{ id: UNKNOWN_FACTOR_ID, verified: true }];
    doubles.settings.unknownFactors = [UNKNOWN_FACTOR_ID];
    doubles.settings.email = null;

    // Act
    const gate = await evaluateMfaGate(doubles.dependencies, TEST_CONTEXT, TEST_SESSION);

    // Assert
    expect(gate).toBe('not_required');
    expect(doubles.auditEntries).toHaveLength(1);
    expect(doubles.sentMails).toEqual([]);
  });

  it.each([
    [
      'Supabase Auth',
      (d: AuthDoubles) => {
        d.settings.totpFactors = null;
      },
    ],
    [
      'le registre',
      (d: AuthDoubles) => {
        d.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];
        d.settings.unknownFactors = null;
      },
    ],
  ] as const)('refuse (indisponible) quand %s ne répond pas', async (_name, arrange) => {
    // Arrange
    arrange(doubles);

    // Act + Assert
    expect(await evaluateMfaGate(doubles.dependencies, TEST_CONTEXT, TEST_SESSION)).toBe(
      'unavailable',
    );
  });
});

describe('verifyTotpAtSignIn', () => {
  beforeEach(() => {
    doubles.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];
  });

  it('refuse sans session, sans rien lire ni compter', async () => {
    // Arrange
    doubles.settings.currentSession = null;

    // Act
    const result = await verifyTotpAtSignIn(doubles.dependencies, TEST_CONTEXT, {
      code: TOTP_CODE,
    });

    // Assert
    expect(result).toEqual({ outcome: 'not_signed_in' });
    expect(doubles.calls).toEqual(['auth.getVerifiedSession']);
  });

  it.each<unknown>(['12345', '1234567', 'abcdef', '12a456', '', 123456, null, '1'.repeat(17)])(
    'refuse la saisie %j par Zod, sans compter ni vérifier',
    async (code) => {
      // Act
      const result = await verifyTotpAtSignIn(doubles.dependencies, TEST_CONTEXT, { code });

      // Assert
      expect(result).toEqual({ outcome: 'invalid_input' });
      expect(limiterCalls(doubles)).toEqual([]);
      expect(doubles.authProvider.verifyTotp).not.toHaveBeenCalled();
    },
  );

  it('réserve l’IP puis le compte AVANT de vérifier le code du facteur connu', async () => {
    // Act
    await verifyTotpAtSignIn(doubles.dependencies, TEST_CONTEXT, { code: '123 456' });

    // Assert : espaces retirés, facteur connu uniquement.
    expectInOrder(doubles.calls, [CONSUME_IP, CONSUME_ACCOUNT, 'auth.verifyTotp']);
    expect(doubles.authProvider.verifyTotp).toHaveBeenCalledExactlyOnceWith(
      KNOWN_FACTOR_ID,
      TOTP_CODE,
    );
  });

  it('vérifie le facteur connu, jamais un facteur inconnu du registre', async () => {
    // Arrange
    doubles.settings.totpFactors = [
      { id: UNKNOWN_FACTOR_ID, verified: true },
      { id: KNOWN_FACTOR_ID, verified: true },
    ];
    doubles.settings.unknownFactors = [UNKNOWN_FACTOR_ID];

    // Act
    await verifyTotpAtSignIn(doubles.dependencies, TEST_CONTEXT, { code: TOTP_CODE });

    // Assert
    expect(doubles.authProvider.verifyTotp).toHaveBeenCalledExactlyOnceWith(
      KNOWN_FACTOR_ID,
      TOTP_CODE,
    );
  });

  it('refuse une IP verrouillée sans réserver le compte ni vérifier le code', async () => {
    // Arrange
    doubles.settings.locked.add(lockKey('mfa_verify', 'ip', IP_SUBJECT));

    // Act
    const result = await verifyTotpAtSignIn(doubles.dependencies, TEST_CONTEXT, {
      code: TOTP_CODE,
    });

    // Assert : et pas de ligne de journal par refus (pas d'inondation).
    expect(result).toEqual({ outcome: 'throttled' });
    expect(doubles.calls).not.toContain(CONSUME_ACCOUNT);
    expect(doubles.authProvider.verifyTotp).not.toHaveBeenCalled();
    expect(doubles.auditEntries).toEqual([]);
  });

  it('refuse un compte verrouillé, même avec le bon code', async () => {
    // Arrange
    doubles.settings.locked.add(lockKey('mfa_verify', 'identifier', ACCOUNT_SUBJECT));

    // Act
    const result = await verifyTotpAtSignIn(doubles.dependencies, TEST_CONTEXT, {
      code: TOTP_CODE,
    });

    // Assert
    expect(result).toEqual({ outcome: 'throttled' });
    expect(doubles.authProvider.verifyTotp).not.toHaveBeenCalled();
  });

  it.each([
    ['ip', IP_SUBJECT],
    ['identifier', ACCOUNT_SUBJECT],
  ] as const)(
    'journalise sign_in_throttled au déclenchement du verrou %s, puis vérifie la tentative permise',
    async (kind, subject) => {
      // Arrange
      doubles.settings.lockTriggered.add(lockKey('mfa_verify', kind, subject));

      // Act
      const result = await verifyTotpAtSignIn(doubles.dependencies, TEST_CONTEXT, {
        code: TOTP_CODE,
      });

      // Assert
      expect(result.outcome).toBe('verified');
      expect(doubles.auditEntries).toEqual([
        {
          event: 'sign_in_throttled',
          actorId: null,
          targetId: TEST_SESSION.userId,
          ipHash: AUDIT_IP_HASH,
        },
      ]);
    },
  );

  it('refuse (refus fermé) quand le compteur est indisponible, sans vérifier le code', async () => {
    // Arrange
    doubles.settings.limiterFailsOn = 'consume';

    // Act
    const result = await verifyTotpAtSignIn(doubles.dependencies, TEST_CONTEXT, {
      code: TOTP_CODE,
    });

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.authProvider.verifyTotp).not.toHaveBeenCalled();
  });

  it('journalise un code faux en sign_in_failed sans acteur, sans effacer le compteur', async () => {
    // Arrange
    doubles.settings.verifyTotpResult = 'rejected';

    // Act
    const result = await verifyTotpAtSignIn(doubles.dependencies, TEST_CONTEXT, {
      code: TOTP_CODE,
    });

    // Assert
    expect(result).toEqual({ outcome: 'rejected' });
    expect(doubles.auditEntries).toEqual([
      {
        event: 'sign_in_failed',
        actorId: null,
        targetId: TEST_SESSION.userId,
        ipHash: AUDIT_IP_HASH,
      },
    ]);
    expect(doubles.calls).not.toContain(CLEAR_ACCOUNT);
  });

  it('ne journalise pas d’échec pour une panne de Supabase Auth', async () => {
    // Arrange
    doubles.settings.verifyTotpResult = 'unavailable';

    // Act
    const result = await verifyTotpAtSignIn(doubles.dependencies, TEST_CONTEXT, {
      code: TOTP_CODE,
    });

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.auditEntries).toEqual([]);
    expect(doubles.calls).not.toContain(CLEAR_ACCOUNT);
  });

  it('efface le compteur du compte après un code accepté', async () => {
    // Act
    const result = await verifyTotpAtSignIn(doubles.dependencies, TEST_CONTEXT, {
      code: TOTP_CODE,
    });

    // Assert : seul le compteur du compte est effacé (pas celui de l'IP).
    expect(result).toEqual({ outcome: 'verified', needsPseudo: false });
    expectInOrder(doubles.calls, ['auth.verifyTotp', CLEAR_ACCOUNT]);
    expect(limiterCalls(doubles)).toEqual([CONSUME_IP, CONSUME_ACCOUNT, CLEAR_ACCOUNT]);
  });

  it('signale un pseudo à choisir après un code accepté', async () => {
    // Arrange
    doubles.settings.pseudo = null;

    // Act + Assert
    expect(
      await verifyTotpAtSignIn(doubles.dependencies, TEST_CONTEXT, { code: TOTP_CODE }),
    ).toEqual({ outcome: 'verified', needsPseudo: true });
  });

  it.each([
    [
      'le compte n’a aucun facteur connu',
      (d: AuthDoubles) => {
        d.settings.totpFactors = [];
      },
    ],
    [
      'la session est déjà aal2',
      (d: AuthDoubles) => {
        d.settings.currentSession = sessionWith(TEST_SESSION.authenticationMethods, 'aal2');
      },
    ],
  ] as const)('répond not_required, sans rien compter, quand %s', async (_name, arrange) => {
    // Arrange
    arrange(doubles);

    // Act
    const result = await verifyTotpAtSignIn(doubles.dependencies, TEST_CONTEXT, {
      code: TOTP_CODE,
    });

    // Assert
    expect(result).toEqual({ outcome: 'not_required' });
    expect(limiterCalls(doubles)).toEqual([]);
    expect(doubles.authProvider.verifyTotp).not.toHaveBeenCalled();
  });

  it('refuse (indisponible) quand l’état de la MFA est illisible', async () => {
    // Arrange
    doubles.settings.totpFactors = null;

    // Act + Assert
    expect(
      await verifyTotpAtSignIn(doubles.dependencies, TEST_CONTEXT, { code: TOTP_CODE }),
    ).toEqual({ outcome: 'unavailable' });
    expect(limiterCalls(doubles)).toEqual([]);
  });

  it('laisse remonter une erreur qui ne vient pas du compteur', async () => {
    // Arrange
    doubles.dependencies.limiter.consume = () => Promise.reject(new TypeError('inattendu'));

    // Act + Assert
    await expect(
      verifyTotpAtSignIn(doubles.dependencies, TEST_CONTEXT, { code: TOTP_CODE }),
    ).rejects.toThrow(TypeError);
  });
});

describe('redeemRecoveryCodeAtSignIn', () => {
  beforeEach(() => {
    doubles.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];
  });

  it('refuse sans session', async () => {
    // Arrange
    doubles.settings.currentSession = null;

    // Act + Assert
    expect(
      await redeemRecoveryCodeAtSignIn(doubles.dependencies, TEST_CONTEXT, {
        code: RECOVERY_CODE,
      }),
    ).toEqual({ outcome: 'not_signed_in' });
  });

  it('refuse un premier facteur de plus de 10 minutes, sans rien compter ni consommer', async () => {
    // Arrange
    doubles.settings.currentSession = sessionWith([
      { method: 'password', at: at(-FIRST_FACTOR_FRESHNESS_MS - 1) },
    ]);

    // Act
    const result = await redeemRecoveryCodeAtSignIn(doubles.dependencies, TEST_CONTEXT, {
      code: RECOVERY_CODE,
    });

    // Assert
    expect(result).toEqual({ outcome: 'not_signed_in' });
    expect(limiterCalls(doubles)).toEqual([]);
    expect(doubles.mfa.consumeRecoveryCode).not.toHaveBeenCalled();
  });

  it.each(['password', 'otp', 'magiclink', 'recovery'])(
    'accepte une session récente ouverte par %j',
    async (method) => {
      // Arrange
      doubles.settings.currentSession = sessionWith([{ method, at: at(-60_000) }]);

      // Act + Assert
      expect(
        await redeemRecoveryCodeAtSignIn(doubles.dependencies, TEST_CONTEXT, {
          code: RECOVERY_CODE,
        }),
      ).toEqual({ outcome: 'recovered' });
    },
  );

  it('refuse une session dont seule la méthode totp est récente', async () => {
    // Arrange
    doubles.settings.currentSession = sessionWith([
      { method: 'password', at: at(-60 * 60_000) },
      { method: 'totp', at: NOW },
    ]);

    // Act + Assert
    expect(
      await redeemRecoveryCodeAtSignIn(doubles.dependencies, TEST_CONTEXT, {
        code: RECOVERY_CODE,
      }),
    ).toEqual({ outcome: 'not_signed_in' });
  });

  it.each<unknown>(['', 'x'.repeat(33), 42, null])(
    'refuse la saisie %j par Zod, sans compter',
    async (code) => {
      // Act
      const result = await redeemRecoveryCodeAtSignIn(doubles.dependencies, TEST_CONTEXT, {
        code,
      });

      // Assert
      expect(result).toEqual({ outcome: 'invalid_input' });
      expect(limiterCalls(doubles)).toEqual([]);
    },
  );

  it('compte une saisie mal formée comme un code faux, sans interroger le registre', async () => {
    // Act
    const result = await redeemRecoveryCodeAtSignIn(doubles.dependencies, TEST_CONTEXT, {
      code: MALFORMED_RECOVERY_CODE,
    });

    // Assert : la tentative a été réservée, puis refusée et journalisée.
    expect(result).toEqual({ outcome: 'rejected' });
    expect(limiterCalls(doubles)).toEqual([CONSUME_IP, CONSUME_ACCOUNT]);
    expect(doubles.mfa.consumeRecoveryCode).not.toHaveBeenCalled();
    expect(doubles.auditEntries).toEqual([
      expect.objectContaining({
        event: 'sign_in_failed',
        actorId: null,
        targetId: TEST_SESSION.userId,
      }),
    ]);
  });

  it('consomme le code, retire le TOTP, journalise, prévient le titulaire puis renouvelle la session', async () => {
    // Act
    const result = await redeemRecoveryCodeAtSignIn(doubles.dependencies, TEST_CONTEXT, {
      code: RECOVERY_CODE,
    });

    // Assert
    expect(result).toEqual({ outcome: 'recovered' });
    expectInOrder(doubles.calls, [
      CONSUME_IP,
      CONSUME_ACCOUNT,
      'mfa.consumeRecoveryCode',
      'admin.deleteFactor',
      'audit mfa_factor_removed',
      'mail mfa_recovery_code_used',
      CLEAR_ACCOUNT,
      'auth.refreshSession',
    ]);
    const [userId, codeHash] = doubles.mfa.consumeRecoveryCode.mock.calls[0] ?? [];
    expect(userId).toBe(TEST_SESSION.userId);
    expect(describeSubject(codeHash ?? null)).toBe(
      `recovery:${TEST_SESSION.userId}:${RECOVERY_CODE}`,
    );
    expect(doubles.administration.deleteFactor).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION.userId,
      KNOWN_FACTOR_ID,
    );
    expect(doubles.auditEntries).toEqual([
      {
        event: 'mfa_factor_removed',
        actorId: TEST_SESSION.userId,
        targetId: TEST_SESSION.userId,
        ipHash: AUDIT_IP_HASH,
      },
    ]);
    expect(doubles.sentMails).toEqual([{ to: TEST_EMAIL, notice: 'mfa_recovery_code_used' }]);
  });

  it('retire le facteur que le code protège, tel que renvoyé par le registre', async () => {
    // Arrange
    const registryFactor = '0190f0f0-0000-7000-8000-0000000000f9';
    doubles.settings.consumeResult = { outcome: 'consumed', factorId: registryFactor };

    // Act
    await redeemRecoveryCodeAtSignIn(doubles.dependencies, TEST_CONTEXT, { code: RECOVERY_CODE });

    // Assert
    expect(doubles.administration.deleteFactor).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION.userId,
      registryFactor,
    );
  });

  it('refuse un code inconnu ou déjà servi, journalisé, sans retirer le TOTP', async () => {
    // Arrange
    doubles.settings.consumeResult = { outcome: 'not_found' };

    // Act
    const result = await redeemRecoveryCodeAtSignIn(doubles.dependencies, TEST_CONTEXT, {
      code: RECOVERY_CODE,
    });

    // Assert
    expect(result).toEqual({ outcome: 'rejected' });
    expect(doubles.auditEntries.map((entry) => entry.event)).toEqual(['sign_in_failed']);
    expect(doubles.administration.deleteFactor).not.toHaveBeenCalled();
    expect(doubles.sentMails).toEqual([]);
    expect(doubles.calls).not.toContain(CLEAR_ACCOUNT);
  });

  it('répond indisponible quand le registre échoue, sans retirer le TOTP ni journaliser d’échec', async () => {
    // Arrange
    doubles.settings.consumeResult = { outcome: 'failed' };

    // Act
    const result = await redeemRecoveryCodeAtSignIn(doubles.dependencies, TEST_CONTEXT, {
      code: RECOVERY_CODE,
    });

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.administration.deleteFactor).not.toHaveBeenCalled();
    expect(doubles.auditEntries).toEqual([]);
  });

  it('répond indisponible quand l’API admin ne retire pas le TOTP, sans journal, email ni renouvellement', async () => {
    // Arrange
    doubles.settings.deleteFactorResult = false;

    // Act
    const result = await redeemRecoveryCodeAtSignIn(doubles.dependencies, TEST_CONTEXT, {
      code: RECOVERY_CODE,
    });

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.auditEntries).toEqual([]);
    expect(doubles.sentMails).toEqual([]);
    expect(doubles.authProvider.refreshSession).not.toHaveBeenCalled();
  });

  it('refuse un compte verrouillé sans consommer de code', async () => {
    // Arrange
    doubles.settings.locked.add(lockKey('mfa_verify', 'identifier', ACCOUNT_SUBJECT));

    // Act
    const result = await redeemRecoveryCodeAtSignIn(doubles.dependencies, TEST_CONTEXT, {
      code: RECOVERY_CODE,
    });

    // Assert
    expect(result).toEqual({ outcome: 'throttled' });
    expect(doubles.mfa.consumeRecoveryCode).not.toHaveBeenCalled();
  });

  it('partage le budget mfa_verify avec les codes TOTP', async () => {
    // Arrange : budget du compte épuisé par des codes TOTP.
    doubles.settings.locked.add(lockKey('mfa_verify', 'ip', IP_SUBJECT));

    // Act
    const result = await redeemRecoveryCodeAtSignIn(doubles.dependencies, TEST_CONTEXT, {
      code: RECOVERY_CODE,
    });

    // Assert
    expect(result).toEqual({ outcome: 'throttled' });
    expect(limiterCalls(doubles)).toEqual([CONSUME_IP]);
  });

  it('refuse (refus fermé) quand le compteur est indisponible, sans consommer de code', async () => {
    // Arrange
    doubles.settings.limiterFailsOn = 'consume';

    // Act
    const result = await redeemRecoveryCodeAtSignIn(doubles.dependencies, TEST_CONTEXT, {
      code: RECOVERY_CODE,
    });

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.mfa.consumeRecoveryCode).not.toHaveBeenCalled();
  });

  it.each([
    [
      'le compte n’a aucun facteur connu',
      (d: AuthDoubles) => {
        d.settings.totpFactors = [];
      },
    ],
    [
      'la session est déjà aal2',
      (d: AuthDoubles) => {
        d.settings.currentSession = sessionWith(TEST_SESSION.authenticationMethods, 'aal2');
      },
    ],
  ] as const)('répond not_required, sans consommer de code, quand %s', async (_name, arrange) => {
    // Arrange
    arrange(doubles);

    // Act
    const result = await redeemRecoveryCodeAtSignIn(doubles.dependencies, TEST_CONTEXT, {
      code: RECOVERY_CODE,
    });

    // Assert
    expect(result).toEqual({ outcome: 'not_required' });
    expect(doubles.mfa.consumeRecoveryCode).not.toHaveBeenCalled();
    expect(limiterCalls(doubles)).toEqual([]);
  });
});

describe('startTotpEnrollment', () => {
  it('refuse sans session', async () => {
    // Arrange
    doubles.settings.currentSession = null;

    // Act + Assert
    expect(await startTotpEnrollment(doubles.dependencies, TEST_CONTEXT)).toEqual({
      outcome: 'not_signed_in',
    });
  });

  it('exige un premier facteur récent, sans rien lire ni créer', async () => {
    // Arrange : session aal2 dont seul le TOTP est récent.
    doubles.settings.currentSession = sessionWith(
      [
        { method: 'password', at: at(-FIRST_FACTOR_FRESHNESS_MS - 1) },
        { method: 'totp', at: NOW },
      ],
      'aal2',
    );

    // Act
    const result = await startTotpEnrollment(doubles.dependencies, TEST_CONTEXT);

    // Assert
    expect(result).toEqual({ outcome: 'reauthentication_required' });
    expect(doubles.authProvider.listTotpFactors).not.toHaveBeenCalled();
    expect(doubles.authProvider.enrollTotp).not.toHaveBeenCalled();
  });

  it('refuse une session ouverte par un lien de réinitialisation (recovery n’est pas un premier facteur)', async () => {
    // Arrange
    doubles.settings.currentSession = sessionWith([{ method: 'recovery', at: NOW }]);

    // Act + Assert
    expect(await startTotpEnrollment(doubles.dependencies, TEST_CONTEXT)).toEqual({
      outcome: 'reauthentication_required',
    });
  });

  it('répond already_enabled quand un facteur connu existe, sans en créer', async () => {
    // Arrange
    doubles.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];

    // Act
    const result = await startTotpEnrollment(doubles.dependencies, TEST_CONTEXT);

    // Assert
    expect(result).toEqual({ outcome: 'already_enabled' });
    expect(doubles.authProvider.enrollTotp).not.toHaveBeenCalled();
  });

  it('crée un facteur TOTP et renvoie le QR code et le secret', async () => {
    // Act
    const result = await startTotpEnrollment(doubles.dependencies, TEST_CONTEXT);

    // Assert
    expect(result).toEqual({
      outcome: 'started',
      enrollment: { factorId: PENDING_FACTOR_ID, qrCodeSvg: '<svg/>', secret: 'SECRET' },
    });
  });

  it('retire d’abord les facteurs inconnus, puis les activations abandonnées, puis crée le facteur', async () => {
    // Arrange
    doubles.settings.totpFactors = [
      { id: UNKNOWN_FACTOR_ID, verified: true },
      { id: PENDING_FACTOR_ID, verified: false },
    ];
    doubles.settings.unknownFactors = [UNKNOWN_FACTOR_ID];

    // Act
    const result = await startTotpEnrollment(doubles.dependencies, TEST_CONTEXT);

    // Assert
    expect(result.outcome).toBe('started');
    expectInOrder(doubles.calls, [
      'admin.deleteFactor',
      'audit mfa_factor_removed',
      'mail unknown_mfa_factor_removed',
      'auth.unenrollFactor',
      'auth.enrollTotp',
    ]);
    expect(doubles.administration.deleteFactor).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION.userId,
      UNKNOWN_FACTOR_ID,
    );
    expect(doubles.authProvider.unenrollFactor).toHaveBeenCalledExactlyOnceWith(PENDING_FACTOR_ID);
  });

  it.each([
    [
      'la suppression d’un facteur inconnu',
      (d: AuthDoubles) => {
        d.settings.totpFactors = [{ id: UNKNOWN_FACTOR_ID, verified: true }];
        d.settings.unknownFactors = [UNKNOWN_FACTOR_ID];
        d.settings.deleteFactorResult = false;
      },
    ],
    [
      'le retrait d’une activation abandonnée',
      (d: AuthDoubles) => {
        d.settings.totpFactors = [{ id: PENDING_FACTOR_ID, verified: false }];
        d.settings.unenrollResult = false;
      },
    ],
    [
      'la lecture des facteurs',
      (d: AuthDoubles) => {
        d.settings.totpFactors = null;
      },
    ],
  ] as const)(
    'répond indisponible, sans créer de facteur, quand échoue %s',
    async (_n, arrange) => {
      // Arrange
      arrange(doubles);

      // Act
      const result = await startTotpEnrollment(doubles.dependencies, TEST_CONTEXT);

      // Assert
      expect(result).toEqual({ outcome: 'unavailable' });
      expect(doubles.authProvider.enrollTotp).not.toHaveBeenCalled();
    },
  );

  it('répond indisponible quand Supabase Auth ne crée pas le facteur', async () => {
    // Arrange
    doubles.settings.enrollment = null;

    // Act + Assert
    expect(await startTotpEnrollment(doubles.dependencies, TEST_CONTEXT)).toEqual({
      outcome: 'unavailable',
    });
  });
});

describe('confirmTotpEnrollment', () => {
  beforeEach(() => {
    doubles.settings.totpFactors = [{ id: PENDING_FACTOR_ID, verified: false }];
  });

  /**
   * Confirme l'activation avec le facteur en attente et un code valide.
   *
   * @param overrides - Champs à remplacer.
   * @returns Le résultat.
   */
  function confirm(overrides: { factorId?: unknown; code?: unknown } = {}) {
    return confirmTotpEnrollment(doubles.dependencies, TEST_CONTEXT, {
      factorId: PENDING_FACTOR_ID,
      code: TOTP_CODE,
      ...overrides,
    });
  }

  it('refuse sans session', async () => {
    // Arrange
    doubles.settings.currentSession = null;

    // Act + Assert
    expect(await confirm()).toEqual({ outcome: 'not_signed_in' });
  });

  it('exige un premier facteur récent, sans rien compter ni vérifier', async () => {
    // Arrange
    doubles.settings.currentSession = sessionWith([
      { method: 'password', at: at(-FIRST_FACTOR_FRESHNESS_MS - 1) },
    ]);

    // Act
    const result = await confirm();

    // Assert
    expect(result).toEqual({ outcome: 'reauthentication_required' });
    expect(limiterCalls(doubles)).toEqual([]);
    expect(doubles.authProvider.verifyTotp).not.toHaveBeenCalled();
  });

  it.each<[unknown, unknown]>([
    ['pas-un-uuid', TOTP_CODE],
    [42, TOTP_CODE],
    [PENDING_FACTOR_ID, '12345'],
    [PENDING_FACTOR_ID, undefined],
  ])('refuse le facteur %j et le code %j par Zod, sans compter', async (factorId, code) => {
    // Act
    const result = await confirm({ factorId, code });

    // Assert
    expect(result).toEqual({ outcome: 'invalid_input' });
    expect(limiterCalls(doubles)).toEqual([]);
    expect(doubles.authProvider.listTotpFactors).not.toHaveBeenCalled();
  });

  it.each([
    ['déjà vérifié', KNOWN_FACTOR_ID, [{ id: KNOWN_FACTOR_ID, verified: true }]],
    [
      'absent du compte (autre compte)',
      '0190f0f0-0000-7000-8000-00000000beef',
      [{ id: PENDING_FACTOR_ID, verified: false }],
    ],
  ] as const)(
    'répond expired pour un facteur %s, sans compter ni vérifier',
    async (_name, factorId, factors) => {
      // Arrange
      doubles.settings.totpFactors = factors;

      // Act
      const result = await confirm({ factorId });

      // Assert
      expect(result).toEqual({ outcome: 'expired' });
      expect(limiterCalls(doubles)).toEqual([]);
      expect(doubles.authProvider.verifyTotp).not.toHaveBeenCalled();
    },
  );

  it('accepte un identifiant en majuscules, normalisé avant comparaison', async () => {
    // Act
    const result = await confirm({ factorId: PENDING_FACTOR_ID.toUpperCase() });

    // Assert
    expect(result.outcome).toBe('enabled');
    expect(doubles.authProvider.verifyTotp).toHaveBeenCalledWith(PENDING_FACTOR_ID, TOTP_CODE);
  });

  it('répond indisponible quand les facteurs sont illisibles', async () => {
    // Arrange
    doubles.settings.totpFactors = null;

    // Act + Assert
    expect(await confirm()).toEqual({ outcome: 'unavailable' });
    expect(doubles.authProvider.verifyTotp).not.toHaveBeenCalled();
  });

  it('réserve l’IP puis le compte, vérifie, puis génère, hache et enregistre les codes', async () => {
    // Act
    const result = await confirm();

    // Assert : les codes en clair ne sont renvoyés qu'une fois enregistrés.
    expect(result).toEqual({ outcome: 'enabled', recoveryCodes: doubles.settings.generatedCodes });
    expectInOrder(doubles.calls, [
      CONSUME_IP,
      CONSUME_ACCOUNT,
      'auth.verifyTotp',
      'hasher.generateMfaRecoveryCodes',
      'mfa.registerEnrollment',
      CLEAR_ACCOUNT,
    ]);
    const [userId, factorId, hashes] = doubles.mfa.registerEnrollment.mock.calls[0] ?? [];
    expect(userId).toBe(TEST_SESSION.userId);
    expect(factorId).toBe(PENDING_FACTOR_ID);
    expect((hashes ?? []).map((hash) => describeSubject(hash))).toEqual(
      doubles.settings.generatedCodes.map((code) => `recovery:${TEST_SESSION.userId}:${code}`),
    );
  });

  it.each(['rejected', 'unavailable'] as const)(
    'ne génère aucun code quand la vérification donne %s',
    async (verdict) => {
      // Arrange
      doubles.settings.verifyTotpResult = verdict;

      // Act
      const result = await confirm();

      // Assert
      expect(result).toEqual({ outcome: verdict });
      expect(doubles.calls).not.toContain('hasher.generateMfaRecoveryCodes');
      expect(doubles.mfa.registerEnrollment).not.toHaveBeenCalled();
    },
  );

  it('refuse un compte verrouillé sans vérifier le code', async () => {
    // Arrange
    doubles.settings.locked.add(lockKey('mfa_verify', 'identifier', ACCOUNT_SUBJECT));

    // Act
    const result = await confirm();

    // Assert
    expect(result).toEqual({ outcome: 'throttled' });
    expect(doubles.authProvider.verifyTotp).not.toHaveBeenCalled();
  });

  it('refuse (refus fermé) quand le compteur est indisponible', async () => {
    // Arrange
    doubles.settings.limiterFailsOn = 'consume';

    // Act
    const result = await confirm();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.authProvider.verifyTotp).not.toHaveBeenCalled();
  });

  it('retire le facteur tout juste vérifié et ne livre aucun code si le registre échoue', async () => {
    // Arrange
    doubles.settings.registerResult = false;

    // Act
    const result = await confirm();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expectInOrder(doubles.calls, ['mfa.registerEnrollment', 'auth.unenrollFactor']);
    expect(doubles.authProvider.unenrollFactor).toHaveBeenCalledExactlyOnceWith(PENDING_FACTOR_ID);
    expect(doubles.calls).not.toContain(CLEAR_ACCOUNT);
  });

  it('n’enregistre rien et retire le facteur si une empreinte ne peut être calculée', async () => {
    // Arrange
    doubles.settings.generatedCodes = ['CODE-0', MALFORMED_RECOVERY_CODE];

    // Act
    const result = await confirm();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.mfa.registerEnrollment).not.toHaveBeenCalled();
    expect(doubles.authProvider.unenrollFactor).toHaveBeenCalledExactlyOnceWith(PENDING_FACTOR_ID);
  });
});

describe('disableTotp', () => {
  /** Session aal2 dont le mot de passe vient d'être saisi. */
  const FRESH_AAL2 = sessionWith(
    [
      { method: 'password', at: NOW },
      { method: 'totp', at: NOW },
    ],
    'aal2',
  );

  beforeEach(() => {
    doubles.settings.currentSession = FRESH_AAL2;
    doubles.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];
  });

  it('refuse sans session', async () => {
    // Arrange
    doubles.settings.currentSession = null;

    // Act + Assert
    expect(await disableTotp(doubles.dependencies, TEST_CONTEXT)).toEqual({
      outcome: 'not_signed_in',
    });
  });

  it('exige une session aal2, même avec un premier facteur récent', async () => {
    // Arrange
    doubles.settings.currentSession = sessionWith([{ method: 'password', at: NOW }], 'aal1');

    // Act
    const result = await disableTotp(doubles.dependencies, TEST_CONTEXT);

    // Assert
    expect(result).toEqual({ outcome: 'reauthentication_required' });
    expect(doubles.authProvider.unenrollFactor).not.toHaveBeenCalled();
  });

  it('exige un premier facteur récent, même en aal2 avec un TOTP récent', async () => {
    // Arrange
    doubles.settings.currentSession = sessionWith(
      [
        { method: 'password', at: at(-FIRST_FACTOR_FRESHNESS_MS - 1) },
        { method: 'totp', at: NOW },
      ],
      'aal2',
    );

    // Act
    const result = await disableTotp(doubles.dependencies, TEST_CONTEXT);

    // Assert
    expect(result).toEqual({ outcome: 'reauthentication_required' });
    expect(doubles.authProvider.listTotpFactors).not.toHaveBeenCalled();
    expect(doubles.authProvider.unenrollFactor).not.toHaveBeenCalled();
  });

  it('répond not_enabled sans facteur connu', async () => {
    // Arrange
    doubles.settings.totpFactors = [];

    // Act + Assert
    expect(await disableTotp(doubles.dependencies, TEST_CONTEXT)).toEqual({
      outcome: 'not_enabled',
    });
    expect(doubles.authProvider.unenrollFactor).not.toHaveBeenCalled();
  });

  it('retire le facteur connu, journalise avec acteur puis renouvelle la session', async () => {
    // Act
    const result = await disableTotp(doubles.dependencies, TEST_CONTEXT);

    // Assert
    expect(result).toEqual({ outcome: 'disabled' });
    expect(doubles.authProvider.unenrollFactor).toHaveBeenCalledExactlyOnceWith(KNOWN_FACTOR_ID);
    expect(doubles.auditEntries).toEqual([
      {
        event: 'mfa_factor_removed',
        actorId: TEST_SESSION.userId,
        targetId: TEST_SESSION.userId,
        ipHash: AUDIT_IP_HASH,
      },
    ]);
    expectInOrder(doubles.calls, [
      'auth.unenrollFactor',
      'audit mfa_factor_removed',
      'auth.refreshSession',
    ]);
  });

  it('répond indisponible, sans journal ni renouvellement, quand le retrait échoue', async () => {
    // Arrange
    doubles.settings.unenrollResult = false;

    // Act
    const result = await disableTotp(doubles.dependencies, TEST_CONTEXT);

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.auditEntries).toEqual([]);
    expect(doubles.authProvider.refreshSession).not.toHaveBeenCalled();
  });

  it('répond indisponible quand l’état de la MFA est illisible', async () => {
    // Arrange
    doubles.settings.totpFactors = null;

    // Act + Assert
    expect(await disableTotp(doubles.dependencies, TEST_CONTEXT)).toEqual({
      outcome: 'unavailable',
    });
  });
});

describe('checkSecondFactor (D3)', () => {
  it('tient pour satisfaite une session aal2 sans lire l’état de la MFA', async () => {
    // Arrange
    const session = sessionWith(TEST_SESSION.authenticationMethods, 'aal2');

    // Act + Assert
    expect(await checkSecondFactor(doubles.dependencies, session)).toBe('satisfied');
    expect(doubles.authProvider.listTotpFactors).not.toHaveBeenCalled();
  });

  it('exige l’étape MFA d’une session aal1 dont le compte a un facteur connu', async () => {
    // Arrange
    doubles.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];

    // Act + Assert
    expect(await checkSecondFactor(doubles.dependencies, TEST_SESSION)).toBe('mfa_required');
  });

  it.each([
    ['aucun facteur', [] as const, [] as const],
    ['un facteur non vérifié', [{ id: PENDING_FACTOR_ID, verified: false }], []],
    [
      'un facteur inconnu du registre',
      [{ id: UNKNOWN_FACTOR_ID, verified: true }],
      [UNKNOWN_FACTOR_ID],
    ],
  ] as const)(
    'tient pour satisfaite une session aal1 dont le compte a %s',
    async (_name, factors, unknown) => {
      // Arrange
      doubles.settings.totpFactors = factors;
      doubles.settings.unknownFactors = unknown;

      // Act + Assert
      expect(await checkSecondFactor(doubles.dependencies, TEST_SESSION)).toBe('satisfied');
    },
  );

  it.each([
    [
      'Supabase Auth',
      (d: AuthDoubles) => {
        d.settings.totpFactors = null;
      },
    ],
    [
      'le registre',
      (d: AuthDoubles) => {
        d.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];
        d.settings.unknownFactors = null;
      },
    ],
  ] as const)('répond indisponible (refus fermé) quand %s ne répond pas', async (_n, arrange) => {
    // Arrange
    arrange(doubles);

    // Act + Assert
    expect(await checkSecondFactor(doubles.dependencies, TEST_SESSION)).toBe('unavailable');
  });
});

describe('effacement du compteur MFA en échec après un succès (D2)', () => {
  let warnOutput: MockInstance<typeof console.warn>;

  beforeEach(() => {
    warnOutput = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    doubles.settings.limiterFailsOn = 'clear';
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /**
   * Vérifie qu'un seul événement technique anonyme a été émis.
   */
  function expectLimiterEvent(): void {
    expect(warnOutput).toHaveBeenCalledOnce();
    expect(JSON.parse(String(warnOutput.mock.calls[0]?.[0]))).toMatchObject({
      event: 'attempt_limiter_unavailable',
    });
  }

  it('verifyTotpAtSignIn annonce quand même le code accepté', async () => {
    // Arrange
    doubles.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];

    // Act
    const result = await verifyTotpAtSignIn(doubles.dependencies, TEST_CONTEXT, {
      code: TOTP_CODE,
    });

    // Assert
    expect(result).toEqual({ outcome: 'verified', needsPseudo: false });
    expectLimiterEvent();
  });

  it('redeemRecoveryCodeAtSignIn annonce la récupération et renouvelle la session', async () => {
    // Arrange
    doubles.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];

    // Act
    const result = await redeemRecoveryCodeAtSignIn(doubles.dependencies, TEST_CONTEXT, {
      code: RECOVERY_CODE,
    });

    // Assert
    expect(result).toEqual({ outcome: 'recovered' });
    expect(doubles.authProvider.refreshSession).toHaveBeenCalledOnce();
    expectLimiterEvent();
  });

  it('confirmTotpEnrollment livre quand même les codes de secours enregistrés', async () => {
    // Arrange
    doubles.settings.totpFactors = [{ id: PENDING_FACTOR_ID, verified: false }];

    // Act
    const result = await confirmTotpEnrollment(doubles.dependencies, TEST_CONTEXT, {
      factorId: PENDING_FACTOR_ID,
      code: TOTP_CODE,
    });

    // Assert : sans ce correctif, la MFA serait active sans code montré.
    expect(result).toEqual({ outcome: 'enabled', recoveryCodes: doubles.settings.generatedCodes });
    expect(doubles.authProvider.unenrollFactor).not.toHaveBeenCalled();
    expectLimiterEvent();
  });

  it('laisse remonter une erreur d’effacement qui ne vient pas du compteur', async () => {
    // Arrange
    doubles.settings.limiterFailsOn = null;
    doubles.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];
    doubles.dependencies.limiter.clear = () => Promise.reject(new TypeError('inattendu'));

    // Act + Assert
    await expect(
      verifyTotpAtSignIn(doubles.dependencies, TEST_CONTEXT, { code: TOTP_CODE }),
    ).rejects.toThrow(TypeError);
  });
});

describe('retrait partiel des facteurs inconnus (D5)', () => {
  /** Second facteur inconnu. */
  const SECOND_UNKNOWN = '0190f0f0-0000-7000-8000-0000000000f4';

  beforeEach(() => {
    doubles.settings.totpFactors = [
      { id: UNKNOWN_FACTOR_ID, verified: true },
      { id: SECOND_UNKNOWN, verified: true },
    ];
    doubles.settings.unknownFactors = [UNKNOWN_FACTOR_ID, SECOND_UNKNOWN];
    // Le premier retrait réussit, le second échoue.
    doubles.administration.deleteFactor
      .mockImplementationOnce(() => Promise.resolve(true))
      .mockImplementationOnce(() => Promise.resolve(false));
  });

  it('prévient le titulaire du retrait déjà fait, tout en refusant la connexion', async () => {
    // Act
    const gate = await evaluateMfaGate(doubles.dependencies, TEST_CONTEXT, TEST_SESSION);

    // Assert
    expect(gate).toBe('unavailable');
    expect(doubles.auditEntries.map((entry) => entry.event)).toEqual(['mfa_factor_removed']);
    expect(doubles.sentMails).toEqual([{ to: TEST_EMAIL, notice: 'unknown_mfa_factor_removed' }]);
  });

  it('prévient aussi le titulaire au début d’une activation, puis refuse', async () => {
    // Act
    const result = await startTotpEnrollment(doubles.dependencies, TEST_CONTEXT);

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.sentMails).toHaveLength(1);
    expect(doubles.authProvider.enrollTotp).not.toHaveBeenCalled();
  });

  it('n’envoie aucun email quand aucun facteur n’a été retiré', async () => {
    // Arrange
    doubles.administration.deleteFactor.mockReset();
    doubles.administration.deleteFactor.mockResolvedValue(false);

    // Act
    await evaluateMfaGate(doubles.dependencies, TEST_CONTEXT, TEST_SESSION);

    // Assert
    expect(doubles.sentMails).toEqual([]);
  });
});

describe('confirmTotpEnrollment : retrait du facteur en échec (D6)', () => {
  let errorOutput: MockInstance<typeof console.error>;

  beforeEach(() => {
    errorOutput = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    doubles.settings.totpFactors = [{ id: PENDING_FACTOR_ID, verified: false }];
    doubles.settings.registerResult = false;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('signale l’échec du retrait par un événement anonyme et répond indisponible', async () => {
    // Arrange
    doubles.settings.unenrollResult = false;

    // Act
    const result = await confirmTotpEnrollment(doubles.dependencies, TEST_CONTEXT, {
      factorId: PENDING_FACTOR_ID,
      code: TOTP_CODE,
    });

    // Assert : aucun code de secours livré.
    expect(result).toEqual({ outcome: 'unavailable' });
    const lines = errorOutput.mock.calls.map((call) => String(call[0]));
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({ event: 'mfa_registry_unavailable' });
    expect(lines[0]).not.toContain(PENDING_FACTOR_ID);
  });

  it('ne signale rien quand le retrait réussit', async () => {
    // Act
    const result = await confirmTotpEnrollment(doubles.dependencies, TEST_CONTEXT, {
      factorId: PENDING_FACTOR_ID,
      code: TOTP_CODE,
    });

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(errorOutput).not.toHaveBeenCalled();
  });
});

describe('confirmTotpEnrollment : compte déjà protégé (N3)', () => {
  /**
   * Confirme l'activation du facteur en attente avec un code valide.
   *
   * @returns Le résultat.
   */
  function confirmPending() {
    return confirmTotpEnrollment(doubles.dependencies, TEST_CONTEXT, {
      factorId: PENDING_FACTOR_ID,
      code: TOTP_CODE,
    });
  }

  it('répond expired quand le compte a déjà un facteur connu, même pour un facteur non vérifié', async () => {
    // Arrange : facteur en attente créé hors parcours à côté du facteur connu.
    doubles.settings.totpFactors = [
      { id: KNOWN_FACTOR_ID, verified: true },
      { id: PENDING_FACTOR_ID, verified: false },
    ];

    // Act
    const result = await confirmPending();

    // Assert : ni réservation, ni vérification, ni nouveaux codes.
    expect(result).toEqual({ outcome: 'expired' });
    expect(limiterCalls(doubles)).toEqual([]);
    expect(doubles.authProvider.verifyTotp).not.toHaveBeenCalled();
    expect(doubles.mfa.registerEnrollment).not.toHaveBeenCalled();
  });

  it('confirme un facteur en attente quand le seul facteur vérifié est inconnu du registre', async () => {
    // Arrange
    doubles.settings.totpFactors = [
      { id: UNKNOWN_FACTOR_ID, verified: true },
      { id: PENDING_FACTOR_ID, verified: false },
    ];
    doubles.settings.unknownFactors = [UNKNOWN_FACTOR_ID];

    // Act + Assert
    expect((await confirmPending()).outcome).toBe('enabled');
  });

  it('répond indisponible, sans réserver ni vérifier, quand le registre est en panne avec un facteur vérifié', async () => {
    // Arrange
    doubles.settings.totpFactors = [
      { id: KNOWN_FACTOR_ID, verified: true },
      { id: PENDING_FACTOR_ID, verified: false },
    ];
    doubles.settings.unknownFactors = null;

    // Act
    const result = await confirmPending();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(limiterCalls(doubles)).toEqual([]);
    expect(doubles.authProvider.verifyTotp).not.toHaveBeenCalled();
  });
});

describe('anti-rejeu des codes TOTP', () => {
  /** Empreinte lisible attendue du code de test pour le compte de test. */
  const CLAIMED_HASH = `totp:${TEST_SESSION.userId}:${TOTP_CODE}`;

  describe('verifyTotpAtSignIn', () => {
    beforeEach(() => {
      doubles.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];
    });

    it('réclame le code APRÈS la réservation et AVANT la vérification par GoTrue', async () => {
      // Act
      await verifyTotpAtSignIn(doubles.dependencies, TEST_CONTEXT, { code: '123 456' });

      // Assert : empreinte calculée sur le code normalisé, pour le compte de la session.
      expectInOrder(doubles.calls, [
        CONSUME_IP,
        CONSUME_ACCOUNT,
        'mfa.claimTotpCode',
        'auth.verifyTotp',
      ]);
      const [userId, codeHash] = doubles.mfa.claimTotpCode.mock.calls[0] ?? [];
      expect(userId).toBe(TEST_SESSION.userId);
      expect(describeSubject(codeHash ?? null)).toBe(CLAIMED_HASH);
    });

    it('refuse un code rejoué comme un code faux, journalisé, sans appeler GoTrue', async () => {
      // Arrange
      doubles.settings.claimResult = 'replayed';

      // Act
      const result = await verifyTotpAtSignIn(doubles.dependencies, TEST_CONTEXT, {
        code: TOTP_CODE,
      });

      // Assert
      expect(result).toEqual({ outcome: 'rejected' });
      expect(doubles.authProvider.verifyTotp).not.toHaveBeenCalled();
      expect(doubles.auditEntries).toEqual([
        {
          event: 'sign_in_failed',
          actorId: null,
          targetId: TEST_SESSION.userId,
          ipHash: AUDIT_IP_HASH,
        },
      ]);
      expect(doubles.calls).not.toContain(CLEAR_ACCOUNT);
    });

    it('répond indisponible (refus fermé), sans journal ni GoTrue, quand le registre échoue', async () => {
      // Arrange
      doubles.settings.claimResult = 'failed';

      // Act
      const result = await verifyTotpAtSignIn(doubles.dependencies, TEST_CONTEXT, {
        code: TOTP_CODE,
      });

      // Assert
      expect(result).toEqual({ outcome: 'unavailable' });
      expect(doubles.authProvider.verifyTotp).not.toHaveBeenCalled();
      expect(doubles.auditEntries).toEqual([]);
    });

    it('ne réclame aucun code quand la tentative est refusée par le compteur', async () => {
      // Arrange
      doubles.settings.locked.add(lockKey('mfa_verify', 'identifier', ACCOUNT_SUBJECT));

      // Act
      await verifyTotpAtSignIn(doubles.dependencies, TEST_CONTEXT, { code: TOTP_CODE });

      // Assert : un code non essayé reste utilisable par le titulaire.
      expect(doubles.mfa.claimTotpCode).not.toHaveBeenCalled();
    });

    it('ne réclame aucun code mal formé (refusé par Zod)', async () => {
      // Act
      await verifyTotpAtSignIn(doubles.dependencies, TEST_CONTEXT, { code: '12345' });

      // Assert
      expect(doubles.mfa.claimTotpCode).not.toHaveBeenCalled();
    });
  });

  describe('confirmTotpEnrollment', () => {
    beforeEach(() => {
      doubles.settings.totpFactors = [{ id: PENDING_FACTOR_ID, verified: false }];
    });

    /**
     * Confirme l'activation du facteur en attente avec le code de test.
     *
     * @returns Le résultat.
     */
    function confirmPending() {
      return confirmTotpEnrollment(doubles.dependencies, TEST_CONTEXT, {
        factorId: PENDING_FACTOR_ID,
        code: TOTP_CODE,
      });
    }

    it('réclame le code APRÈS la réservation et AVANT la vérification par GoTrue', async () => {
      // Act
      await confirmPending();

      // Assert
      expectInOrder(doubles.calls, [
        CONSUME_IP,
        CONSUME_ACCOUNT,
        'mfa.claimTotpCode',
        'auth.verifyTotp',
      ]);
      expect(describeSubject(doubles.mfa.claimTotpCode.mock.calls[0]?.[1] ?? null)).toBe(
        CLAIMED_HASH,
      );
    });

    it('refuse un code rejoué sans appeler GoTrue ni générer de codes de secours', async () => {
      // Arrange
      doubles.settings.claimResult = 'replayed';

      // Act
      const result = await confirmPending();

      // Assert
      expect(result).toEqual({ outcome: 'rejected' });
      expect(doubles.authProvider.verifyTotp).not.toHaveBeenCalled();
      expect(doubles.calls).not.toContain('hasher.generateMfaRecoveryCodes');
      expect(doubles.mfa.registerEnrollment).not.toHaveBeenCalled();
    });

    it('répond indisponible, sans appeler GoTrue, quand le registre échoue', async () => {
      // Arrange
      doubles.settings.claimResult = 'failed';

      // Act
      const result = await confirmPending();

      // Assert
      expect(result).toEqual({ outcome: 'unavailable' });
      expect(doubles.authProvider.verifyTotp).not.toHaveBeenCalled();
      expect(doubles.mfa.registerEnrollment).not.toHaveBeenCalled();
    });

    it('ne réclame aucun code pour un facteur expiré', async () => {
      // Act
      await confirmTotpEnrollment(doubles.dependencies, TEST_CONTEXT, {
        factorId: KNOWN_FACTOR_ID,
        code: TOTP_CODE,
      });

      // Assert
      expect(doubles.mfa.claimTotpCode).not.toHaveBeenCalled();
    });
  });
});

describe('plafond des alertes de sécurité (étape 8b-1, ADR 0023, D1)', () => {
  /** Codes techniques écrits pendant le test. */
  let warnings: MockInstance<typeof console.warn>;

  beforeEach(() => {
    warnings = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('retire quand même le facteur inconnu quand le plafond de son alerte est atteint, sans email', async () => {
    // Arrange
    doubles.settings.totpFactors = [{ id: UNKNOWN_FACTOR_ID, verified: true }];
    doubles.settings.unknownFactors = [UNKNOWN_FACTOR_ID];
    doubles.settings.locked.add(
      lockKey('security_email', 'identifier', `${ACCOUNT_SUBJECT}:unknown_mfa_factor_removed`),
    );

    // Act
    const gate = await evaluateMfaGate(doubles.dependencies, TEST_CONTEXT, TEST_SESSION);

    // Assert : l'action de sécurité est faite et journalisée, l'email ne part pas.
    expect(gate).toBe('not_required');
    expect(doubles.administration.deleteFactor).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION.userId,
      UNKNOWN_FACTOR_ID,
    );
    expect(doubles.auditEntries.map((entry) => entry.event)).toEqual(['mfa_factor_removed']);
    expect(doubles.sentMails).toEqual([]);
    expect(warnings.mock.calls.map((call) => String(call[0]))).toEqual([
      expect.stringContaining('security_mail_capped'),
    ]);
  });

  it('accepte quand même le code de secours quand le plafond de son alerte est atteint, sans email', async () => {
    // Arrange
    doubles.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];
    doubles.settings.locked.add(
      lockKey('security_email', 'identifier', `${ACCOUNT_SUBJECT}:mfa_recovery_code_used`),
    );

    // Act
    const result = await redeemRecoveryCodeAtSignIn(doubles.dependencies, TEST_CONTEXT, {
      code: RECOVERY_CODE,
    });

    // Assert : MFA retirée, compteur effacé et session renouvelée ; aucun email.
    expect(result).toEqual({ outcome: 'recovered' });
    expectInOrder(doubles.calls, [
      'mfa.consumeRecoveryCode',
      'admin.deleteFactor',
      'audit mfa_factor_removed',
      'admin.getEmail',
      `limiter.consume security_email/identifier/${ACCOUNT_SUBJECT}:mfa_recovery_code_used`,
      CLEAR_ACCOUNT,
      'auth.refreshSession',
    ]);
    expect(doubles.sentMails).toEqual([]);
    expect(doubles.calls.some((call) => call.startsWith('mail '))).toBe(false);
  });
});
