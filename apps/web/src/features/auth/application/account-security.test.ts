/**
 * Tests des cas d'usage des réglages de sécurité (étape 3b-2) : changement du
 * mot de passe et déconnexion de tous les appareils (doublures, sans réseau).
 *
 * Règles protégées :
 * - identité et adresse tirées de la session et de l'API admin, jamais du
 *   formulaire ; adresse normalisée comme à la connexion (même compteur) ;
 * - chaque essai du mot de passe actuel est réservé pour l'IP puis pour
 *   l'identifiant (`sign_in`) AVANT Have I Been Pwned et Supabase Auth ;
 *   compteur indisponible : refus fermé ;
 * - mot de passe actuel faux : journalisé `sign_in_failed` ; succès :
 *   compteur effacé, `password_changed` journalisé, AUTRES sessions fermées,
 *   et l'échec de cette fermeture est remonté ;
 * - déconnexion de partout : journalisée et signalée par email, seulement si
 *   Supabase Auth l'a confirmée ;
 * - second facteur (D3) : compte protégé par la MFA et session aal1 → refus
 *   `mfa_required` avant toute action (une action serveur est appelable par
 *   POST sans la garde de page) ;
 * - un échec de l'effacement du compteur après le changement ne fait sauter
 *   ni le journal ni la fermeture des autres sessions (D1) ; déclenchement
 *   d'un verrou journalisé (D7).
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { changePassword, reserveSignInAttempts, signOutEverywhere } from './account-security';
import { AttemptLimiterError } from '../../../server/security/attempt-limiter';
import {
  createAuthDoubles,
  KNOWN_FACTOR_ID,
  lockKey,
  TEST_CONTEXT,
  TEST_EMAIL,
  TEST_SESSION,
  UNKNOWN_FACTOR_ID,
  type AuthDoubles,
} from './test-doubles';

/** Mot de passe actuel saisi. */
const CURRENT_PASSWORD = 'mon ancienne phrase de passe';
/** Nouveau mot de passe. */
const NEW_PASSWORD = 'une nouvelle phrase de passe';
/** Sujet IP du contexte de test. */
const IP_SUBJECT = `ip:${TEST_CONTEXT.clientIp}`;
/** Réservations attendues. */
const CONSUME_IP = `limiter.consume sign_in/ip/${IP_SUBJECT}`;
const CONSUME_EMAIL = `limiter.consume sign_in/identifier/email:${TEST_EMAIL}`;
const CLEAR_EMAIL = `limiter.clear sign_in/email:${TEST_EMAIL}`;
/** Empreinte d'IP attendue dans le journal. */
const AUDIT_IP_HASH = new TextEncoder().encode(`audit-ip:${TEST_CONTEXT.clientIp}`);

/**
 * Requête de changement valide, modifiable.
 *
 * @param overrides - Champs à remplacer.
 * @returns La requête.
 */
function request(
  overrides: Partial<{ currentPassword: unknown; password: unknown; confirmation: unknown }> = {},
) {
  return {
    currentPassword: CURRENT_PASSWORD,
    password: NEW_PASSWORD,
    confirmation: NEW_PASSWORD,
    ...overrides,
  };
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

let doubles: AuthDoubles;

beforeEach(() => {
  doubles = createAuthDoubles();
});

describe('changePassword : préconditions', () => {
  it('refuse sans session, sans rien lire ni compter', async () => {
    // Arrange
    doubles.settings.currentSession = null;

    // Act
    const result = await changePassword(doubles.dependencies, TEST_CONTEXT, request());

    // Assert
    expect(result).toEqual({ outcome: 'not_signed_in' });
    expect(doubles.calls).toEqual(['auth.getVerifiedSession']);
  });

  it.each([
    ['confirmation différente', { confirmation: 'une autre phrase de passe' }],
    ['nouveau mot de passe trop court', { password: 'court', confirmation: 'court' }],
    ['mot de passe actuel vide', { currentPassword: '' }],
    ['mot de passe actuel non textuel', { currentPassword: 42 }],
  ] as const)(
    'refuse par Zod (%s), sans compter ni appeler les services',
    async (_n, overrides) => {
      // Act
      const result = await changePassword(doubles.dependencies, TEST_CONTEXT, request(overrides));

      // Assert : le message ne cite aucun mot de passe.
      expect(result.outcome).toBe('invalid_input');
      expect(JSON.stringify(result)).not.toContain(CURRENT_PASSWORD);
      expect(JSON.stringify(result)).not.toContain(NEW_PASSWORD);
      expect(doubles.calls).toEqual(['auth.getVerifiedSession']);
    },
  );

  it('répond indisponible, sans compter ni changer, quand l’adresse du compte est illisible', async () => {
    // Arrange
    doubles.settings.email = null;

    // Act
    const result = await changePassword(doubles.dependencies, TEST_CONTEXT, request());

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.calls.some((call) => call.startsWith('limiter.'))).toBe(false);
    expect(doubles.authProvider.updatePassword).not.toHaveBeenCalled();
  });
});

describe('changePassword : réservation des tentatives', () => {
  it('lit l’adresse par l’API admin, puis réserve l’IP et l’identifiant AVANT HIBP et Supabase Auth', async () => {
    // Act
    await changePassword(doubles.dependencies, TEST_CONTEXT, request());

    // Assert
    expect(doubles.administration.getEmail).toHaveBeenCalledExactlyOnceWith(TEST_SESSION.userId);
    expectInOrder(doubles.calls, [
      'admin.getEmail',
      CONSUME_IP,
      CONSUME_EMAIL,
      'hibp.check',
      'auth.updatePassword',
    ]);
  });

  it('normalise l’adresse lue (minuscules, sans espaces) pour partager le compteur de la connexion', async () => {
    // Arrange
    doubles.settings.email = '  Alice@Exemple.TEST ';

    // Act
    await changePassword(doubles.dependencies, TEST_CONTEXT, request());

    // Assert
    expect(doubles.calls).toContain(CONSUME_EMAIL);
  });

  it('ignore toute adresse glissée dans le formulaire', async () => {
    // Arrange : champ supplémentaire ignoré par le cas d'usage.
    const forged = { ...request(), email: 'bob@exemple.test' };

    // Act
    await changePassword(doubles.dependencies, TEST_CONTEXT, forged);

    // Assert
    expect(doubles.calls).toContain(CONSUME_EMAIL);
    expect(doubles.calls.join('\n')).not.toContain('bob@');
  });

  it.each([
    ['l’IP', lockKey('sign_in', 'ip', IP_SUBJECT)],
    ['l’identifiant', lockKey('sign_in', 'identifier', `email:${TEST_EMAIL}`)],
  ])('refuse quand %s est verrouillé, sans HIBP ni Supabase Auth', async (_name, key) => {
    // Arrange
    doubles.settings.locked.add(key);

    // Act
    const result = await changePassword(doubles.dependencies, TEST_CONTEXT, request());

    // Assert
    expect(result).toEqual({ outcome: 'throttled' });
    expect(doubles.pwnedPasswords.check).not.toHaveBeenCalled();
    expect(doubles.authProvider.updatePassword).not.toHaveBeenCalled();
  });

  it('ne réserve pas l’identifiant quand l’IP est verrouillée', async () => {
    // Arrange
    doubles.settings.locked.add(lockKey('sign_in', 'ip', IP_SUBJECT));

    // Act
    await changePassword(doubles.dependencies, TEST_CONTEXT, request());

    // Assert
    expect(doubles.calls).not.toContain(CONSUME_EMAIL);
  });

  it('refuse (refus fermé) quand le compteur est indisponible, sans changer le mot de passe', async () => {
    // Arrange
    doubles.settings.limiterFailsOn = 'consume';

    // Act
    const result = await changePassword(doubles.dependencies, TEST_CONTEXT, request());

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.authProvider.updatePassword).not.toHaveBeenCalled();
  });

  it('laisse remonter une erreur qui ne vient pas du compteur', async () => {
    // Arrange
    doubles.dependencies.limiter.consume = () => Promise.reject(new TypeError('inattendu'));

    // Act + Assert
    await expect(changePassword(doubles.dependencies, TEST_CONTEXT, request())).rejects.toThrow(
      TypeError,
    );
  });
});

describe('changePassword : Have I Been Pwned', () => {
  it('refuse un nouveau mot de passe fuité, sans le changer', async () => {
    // Arrange
    doubles.settings.pwnedVerdict = 'pwned';

    // Act
    const result = await changePassword(doubles.dependencies, TEST_CONTEXT, request());

    // Assert
    expect(result).toEqual({ outcome: 'pwned_password' });
    expect(doubles.pwnedPasswords.check).toHaveBeenCalledExactlyOnceWith(NEW_PASSWORD);
    expect(doubles.authProvider.updatePassword).not.toHaveBeenCalled();
  });

  it('accepte le changement quand Have I Been Pwned est injoignable (refus ouvert)', async () => {
    // Arrange
    doubles.settings.pwnedVerdict = 'unavailable';

    // Act + Assert
    expect(await changePassword(doubles.dependencies, TEST_CONTEXT, request())).toEqual({
      outcome: 'updated',
      othersSignedOut: true,
    });
  });
});

describe('changePassword : réponse de Supabase Auth', () => {
  it('transmet le nouveau mot de passe ET le mot de passe actuel', async () => {
    // Act
    await changePassword(doubles.dependencies, TEST_CONTEXT, request());

    // Assert
    expect(doubles.authProvider.updatePassword).toHaveBeenCalledExactlyOnceWith(
      NEW_PASSWORD,
      CURRENT_PASSWORD,
    );
  });

  it('journalise un mot de passe actuel faux en sign_in_failed, sans effacer le compteur ni fermer de session', async () => {
    // Arrange
    doubles.settings.updatePasswordResult = 'rejected';

    // Act
    const result = await changePassword(doubles.dependencies, TEST_CONTEXT, request());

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
    expect(doubles.calls).not.toContain(CLEAR_EMAIL);
    expect(doubles.authProvider.signOut).not.toHaveBeenCalled();
  });

  it.each(['reauthentication_required', 'unavailable'] as const)(
    'remonte %s sans journal, sans effacer le compteur ni fermer de session',
    async (verdict) => {
      // Arrange
      doubles.settings.updatePasswordResult = verdict;

      // Act
      const result = await changePassword(doubles.dependencies, TEST_CONTEXT, request());

      // Assert
      expect(result).toEqual({ outcome: verdict });
      expect(doubles.auditEntries).toEqual([]);
      expect(doubles.calls).not.toContain(CLEAR_EMAIL);
      expect(doubles.authProvider.signOut).not.toHaveBeenCalled();
    },
  );

  it('efface le compteur, journalise password_changed, puis ferme les AUTRES sessions', async () => {
    // Act
    const result = await changePassword(doubles.dependencies, TEST_CONTEXT, request());

    // Assert
    expect(result).toEqual({ outcome: 'updated', othersSignedOut: true });
    expectInOrder(doubles.calls, [
      'auth.updatePassword',
      CLEAR_EMAIL,
      'audit password_changed',
      'auth.signOut',
    ]);
    expect(doubles.auditEntries).toEqual([
      {
        event: 'password_changed',
        actorId: TEST_SESSION.userId,
        targetId: TEST_SESSION.userId,
        ipHash: AUDIT_IP_HASH,
      },
    ]);
    expect(doubles.authProvider.signOut).toHaveBeenCalledExactlyOnceWith('others');
  });

  it('signale que les autres sessions n’ont pas pu être fermées', async () => {
    // Arrange
    doubles.settings.signOutResult = false;

    // Act + Assert
    expect(await changePassword(doubles.dependencies, TEST_CONTEXT, request())).toEqual({
      outcome: 'updated',
      othersSignedOut: false,
    });
  });
});

describe('signOutEverywhere', () => {
  it('refuse sans session, sans rien fermer', async () => {
    // Arrange
    doubles.settings.currentSession = null;

    // Act
    const done = await signOutEverywhere(doubles.dependencies, TEST_CONTEXT);

    // Assert
    expect(done).toBe('not_signed_in');
    expect(doubles.authProvider.signOut).not.toHaveBeenCalled();
  });

  it('lit l’adresse, ferme TOUTES les sessions, journalise puis prévient le titulaire', async () => {
    // Act
    const done = await signOutEverywhere(doubles.dependencies, TEST_CONTEXT);

    // Assert
    expect(done).toBe('signed_out');
    expect(doubles.authProvider.signOut).toHaveBeenCalledExactlyOnceWith('global');
    expectInOrder(doubles.calls, [
      'admin.getEmail',
      'auth.signOut',
      'audit sign_out',
      'mail signed_out_everywhere',
    ]);
    expect(doubles.auditEntries).toEqual([
      {
        event: 'sign_out',
        actorId: TEST_SESSION.userId,
        targetId: TEST_SESSION.userId,
        ipHash: AUDIT_IP_HASH,
      },
    ]);
    expect(doubles.sentMails).toEqual([{ to: TEST_EMAIL, notice: 'signed_out_everywhere' }]);
  });

  it('ne journalise ni ne prévient quand Supabase Auth n’a pas confirmé', async () => {
    // Arrange
    doubles.settings.signOutResult = false;

    // Act
    const done = await signOutEverywhere(doubles.dependencies, TEST_CONTEXT);

    // Assert
    expect(done).toBe('failed');
    expect(doubles.auditEntries).toEqual([]);
    expect(doubles.sentMails).toEqual([]);
  });

  it('ferme les sessions et journalise même sans adresse lisible, sans email', async () => {
    // Arrange
    doubles.settings.email = null;

    // Act
    const done = await signOutEverywhere(doubles.dependencies, TEST_CONTEXT);

    // Assert
    expect(done).toBe('signed_out');
    expect(doubles.auditEntries).toHaveLength(1);
    expect(doubles.sentMails).toEqual([]);
  });

  it('ferme les sessions et journalise quand le plafond de l’alerte est atteint, sans email (ADR 0023, D1)', async () => {
    // Arrange
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const alertSubject = `account:${TEST_SESSION.userId}:signed_out_everywhere`;
    doubles.settings.locked.add(lockKey('security_email', 'identifier', alertSubject));

    // Act
    const done = await signOutEverywhere(doubles.dependencies, TEST_CONTEXT);

    // Assert : l'action est faite, le compteur de l'alerte consulté après le
    // journal, et rien n'est parti.
    expect(done).toBe('signed_out');
    expect(doubles.authProvider.signOut).toHaveBeenCalledExactlyOnceWith('global');
    expectInOrder(doubles.calls, [
      'auth.signOut',
      'audit sign_out',
      `limiter.consume security_email/identifier/${alertSubject}`,
    ]);
    expect(doubles.sentMails).toEqual([]);
  });
});

describe('réglages de sécurité : second facteur exigé (D3)', () => {
  beforeEach(() => {
    // Compte protégé par la MFA, session aal1 (mot de passe seul).
    doubles.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];
  });

  it('changePassword refuse une session aal1 avant toute lecture d’adresse ou réservation', async () => {
    // Act
    const result = await changePassword(doubles.dependencies, TEST_CONTEXT, request());

    // Assert : qui connaît le mot de passe sans le TOTP ne change rien.
    expect(result).toEqual({ outcome: 'mfa_required' });
    expect(doubles.administration.getEmail).not.toHaveBeenCalled();
    expect(doubles.calls.some((call) => call.startsWith('limiter.'))).toBe(false);
    expect(doubles.pwnedPasswords.check).not.toHaveBeenCalled();
    expect(doubles.authProvider.updatePassword).not.toHaveBeenCalled();
    expect(doubles.authProvider.signOut).not.toHaveBeenCalled();
  });

  it('changePassword valide l’entrée avant de lire l’état de la MFA', async () => {
    // Act
    const result = await changePassword(
      doubles.dependencies,
      TEST_CONTEXT,
      request({ confirmation: 'autre chose' }),
    );

    // Assert
    expect(result.outcome).toBe('invalid_input');
    expect(doubles.authProvider.listTotpFactors).not.toHaveBeenCalled();
  });

  it('changePassword répond indisponible, sans rien changer, quand l’état de la MFA est illisible', async () => {
    // Arrange
    doubles.settings.totpFactors = null;

    // Act
    const result = await changePassword(doubles.dependencies, TEST_CONTEXT, request());

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.authProvider.updatePassword).not.toHaveBeenCalled();
  });

  it('changePassword accepte une session aal2 sans relire l’état de la MFA', async () => {
    // Arrange
    doubles.settings.currentSession = { ...TEST_SESSION, assuranceLevel: 'aal2' };

    // Act
    const result = await changePassword(doubles.dependencies, TEST_CONTEXT, request());

    // Assert
    expect(result).toEqual({ outcome: 'updated', othersSignedOut: true });
    expect(doubles.authProvider.listTotpFactors).not.toHaveBeenCalled();
  });

  it('changePassword accepte une session aal1 dont le compte n’a qu’un facteur inconnu', async () => {
    // Arrange
    doubles.settings.totpFactors = [{ id: UNKNOWN_FACTOR_ID, verified: true }];
    doubles.settings.unknownFactors = [UNKNOWN_FACTOR_ID];

    // Act + Assert
    expect((await changePassword(doubles.dependencies, TEST_CONTEXT, request())).outcome).toBe(
      'updated',
    );
  });

  it('signOutEverywhere refuse une session aal1 sans rien fermer, journaliser ni envoyer', async () => {
    // Act
    const done = await signOutEverywhere(doubles.dependencies, TEST_CONTEXT);

    // Assert
    expect(done).toBe('mfa_required');
    expect(doubles.authProvider.signOut).not.toHaveBeenCalled();
    expect(doubles.auditEntries).toEqual([]);
    expect(doubles.sentMails).toEqual([]);
  });

  it('signOutEverywhere échoue sans rien fermer quand l’état de la MFA est illisible', async () => {
    // Arrange
    doubles.settings.totpFactors = null;

    // Act + Assert
    expect(await signOutEverywhere(doubles.dependencies, TEST_CONTEXT)).toBe('failed');
    expect(doubles.authProvider.signOut).not.toHaveBeenCalled();
  });

  it('signOutEverywhere ferme tout pour une session aal2', async () => {
    // Arrange
    doubles.settings.currentSession = { ...TEST_SESSION, assuranceLevel: 'aal2' };

    // Act + Assert
    expect(await signOutEverywhere(doubles.dependencies, TEST_CONTEXT)).toBe('signed_out');
    expect(doubles.authProvider.signOut).toHaveBeenCalledExactlyOnceWith('global');
  });
});

describe('changePassword : effacement du compteur en échec (D1)', () => {
  let warnOutput: MockInstance<typeof console.warn>;

  beforeEach(() => {
    warnOutput = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('journalise le changement et ferme les autres sessions même si l’effacement échoue', async () => {
    // Arrange : le mot de passe est changé, puis le compteur ne répond plus.
    doubles.settings.limiterFailsOn = 'clear';

    // Act
    const result = await changePassword(doubles.dependencies, TEST_CONTEXT, request());

    // Assert
    expect(result).toEqual({ outcome: 'updated', othersSignedOut: true });
    expect(doubles.auditEntries.map((entry) => entry.event)).toEqual(['password_changed']);
    expect(doubles.authProvider.signOut).toHaveBeenCalledExactlyOnceWith('others');
    const line = String(warnOutput.mock.calls[0]?.[0]);
    expect(JSON.parse(line)).toMatchObject({ event: 'attempt_limiter_unavailable' });
    expect(line).not.toContain(TEST_EMAIL);
  });

  it('laisse remonter une erreur d’effacement qui ne vient pas du compteur', async () => {
    // Arrange
    doubles.dependencies.limiter.clear = () => Promise.reject(new TypeError('inattendu'));

    // Act + Assert
    await expect(changePassword(doubles.dependencies, TEST_CONTEXT, request())).rejects.toThrow(
      TypeError,
    );
  });
});

describe('changePassword : déclenchement d’un verrou (D7)', () => {
  it.each([
    ['ip', IP_SUBJECT],
    ['identifier', `email:${TEST_EMAIL}`],
  ] as const)(
    'journalise sign_in_throttled quand la tentative déclenche le verrou %s, puis continue',
    async (kind, subject) => {
      // Arrange
      doubles.settings.lockTriggered.add(lockKey('sign_in', kind, subject));

      // Act
      const result = await changePassword(doubles.dependencies, TEST_CONTEXT, request());

      // Assert : la tentative, permise, va au bout.
      expect(result.outcome).toBe('updated');
      expect(doubles.auditEntries[0]).toEqual({
        event: 'sign_in_throttled',
        actorId: null,
        targetId: TEST_SESSION.userId,
        ipHash: AUDIT_IP_HASH,
      });
      expect(
        doubles.auditEntries.filter((entry) => entry.event === 'sign_in_throttled'),
      ).toHaveLength(1);
    },
  );

  it('ne journalise pas chaque refus d’un sujet déjà verrouillé', async () => {
    // Arrange
    doubles.settings.locked.add(lockKey('sign_in', 'ip', IP_SUBJECT));

    // Act
    await changePassword(doubles.dependencies, TEST_CONTEXT, request());

    // Assert
    expect(doubles.auditEntries).toEqual([]);
  });
});

describe('reserveSignInAttempts (partagée avec la réauthentification des appareils, 3d)', () => {
  /** Empreinte de l'email du compte, telle que l'appelant la calcule. */
  const emailSubject = new TextEncoder().encode(`email:${TEST_EMAIL}`);

  it('consomme le compteur de connexion de l’IP PUIS celui de l’email', async () => {
    // Act
    const result = await reserveSignInAttempts(
      doubles.dependencies,
      TEST_CONTEXT,
      TEST_SESSION.userId,
      emailSubject,
    );

    // Assert
    expect(result).toBe('allowed');
    expect(doubles.calls).toEqual([CONSUME_IP, CONSUME_EMAIL]);
  });

  it('IP verrouillée : throttled sans consommer le compteur de l’email', async () => {
    // Arrange
    doubles.settings.locked.add(lockKey('sign_in', 'ip', IP_SUBJECT));

    // Act
    const result = await reserveSignInAttempts(
      doubles.dependencies,
      TEST_CONTEXT,
      TEST_SESSION.userId,
      emailSubject,
    );

    // Assert
    expect(result).toBe('throttled');
    expect(doubles.calls).toEqual([CONSUME_IP]);
  });

  it('journalise le déclenchement du verrou de l’email, avec le compte visé en cible', async () => {
    // Arrange
    doubles.settings.lockTriggered.add(lockKey('sign_in', 'identifier', `email:${TEST_EMAIL}`));

    // Act
    const result = await reserveSignInAttempts(
      doubles.dependencies,
      TEST_CONTEXT,
      TEST_SESSION.userId,
      emailSubject,
    );

    // Assert
    expect(result).toBe('allowed');
    expect(doubles.auditEntries).toEqual([
      {
        event: 'sign_in_throttled',
        actorId: null,
        targetId: TEST_SESSION.userId,
        ipHash: AUDIT_IP_HASH,
      },
    ]);
  });

  it('propage AttemptLimiterError (l’appelant refuse : refus fermé)', async () => {
    // Arrange
    doubles.settings.limiterFailsOn = 'consume';

    // Act + Assert
    await expect(
      reserveSignInAttempts(doubles.dependencies, TEST_CONTEXT, TEST_SESSION.userId, emailSubject),
    ).rejects.toThrow(AttemptLimiterError);
  });
});
