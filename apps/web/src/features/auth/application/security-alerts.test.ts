/**
 * Tests du point d'envoi unique des alertes de sécurité (étape 8b-1, ADR 0023,
 * D1, relecture 8b-1 N1 et N2), avec les doublures de l'authentification
 * (aucun réseau, aucune base).
 *
 * Règles protégées :
 * - ordre : adresse lue dans Supabase Auth (sauf si l'appelant la fournit),
 *   PUIS compteur `security_email` sur le sujet `identifier` exact
 *   `account:{compte}:{type}`, PUIS envoi ; une adresse illisible ne consomme
 *   aucune place (N2) ;
 * - plafond atteint : aucun envoi, code technique anonyme
 *   `security_mail_capped`, aucune exception (l'action appelante continue) ;
 *   avec un compteur qui compte vraiment, la 6e alerte d'un type est écartée ;
 * - `key_backup_delivered` n'est jamais plafonné (N1) : aucun compteur, envoi
 *   même si le sujet est verrouillé ; de même pour `passkey_added`,
 *   `passkey_removed` (ADR 0032) et `device_transfer_delivered` (ADR 0047),
 *   déjà bornés en base, et pour `account_deleted` (ADR 0049, D3 : un seul
 *   envoi possible par compte, adresse lue avant la suppression) ;
 * - compteur en panne (`AttemptLimiterError`) : l'alerte part quand même
 *   (échec ouvert), `attempt_limiter_unavailable` ; toute autre erreur du
 *   compteur est propagée, sans envoi ;
 * - un compteur par type et par compte : le plafond d'un type ou d'un compte
 *   ne fait pas taire un autre type ni un autre compte ;
 * - aucun journal technique ne contient l'adresse ni l'identifiant du compte
 *   (règle 5).
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { AttemptLimiter } from '../../../server/security/attempt-limiter';
import { sendSecurityAlert, type SecurityAlert } from './security-alerts';
import {
  createAuthDoubles,
  describeSubject,
  lockKey,
  TEST_EMAIL,
  TEST_SESSION,
  type AuthDoubles,
} from './test-doubles';

/** Compte prévenu. */
const USER_ID = TEST_SESSION.userId;
/** Autre compte (plafonds indépendants). */
const OTHER_USER_ID = '0190f0f0-0000-7000-8000-0000000000b2';
/**
 * Les alertes plafonnées (ADR 0023, D1 ; `key_backup_delivered` exclue, N1),
 * dont l'ajout et le retrait d'une passkey (ADR 0032).
 */
const CAPPED_ALERTS: readonly SecurityAlert[] = [
  'mfa_recovery_code_used',
  'unknown_mfa_factor_removed',
  'signed_out_everywhere',
  'signup_reset',
  'key_set_conflict',
  'device_revoked',
];
/** Seuil de la base pour `security_email` (5 par 24 h et par type). */
const ALERTS_PER_WINDOW = 5;

/**
 * Appel attendu au compteur pour un type d'alerte.
 *
 * @param alert - Type d'alerte.
 * @param userId - Compte prévenu.
 * @returns La ligne du journal des doublures.
 */
function consumeCall(alert: SecurityAlert, userId: string = USER_ID): string {
  return `limiter.consume security_email/identifier/account:${userId}:${alert}`;
}

/**
 * Verrouille le plafond d'un type d'alerte pour un compte.
 *
 * @param doubles - Doublures.
 * @param alert - Type d'alerte.
 * @param userId - Compte prévenu.
 */
function capAlert(doubles: AuthDoubles, alert: SecurityAlert, userId: string = USER_ID): void {
  doubles.settings.locked.add(
    lockKey('security_email', 'identifier', `account:${userId}:${alert}`),
  );
}

/**
 * Remplace le compteur des doublures par un compteur qui compte vraiment :
 * `ALERTS_PER_WINDOW` tentatives permises par sujet, refus ensuite (comme
 * les règles de la base pour `security_email`).
 *
 * @param doubles - Doublures.
 * @returns Les dépendances avec ce compteur.
 */
function withCountingLimiter(doubles: AuthDoubles): AuthDoubles['dependencies'] {
  const counts = new Map<string, number>();
  const limiter: AttemptLimiter = {
    consume(action, kind, subjectHash) {
      const key = `${action}/${kind}/${describeSubject(subjectHash)}`;
      doubles.calls.push(`limiter.consume ${key}`);
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      return Promise.resolve({ allowed: count <= ALERTS_PER_WINDOW, lockedUntil: null });
    },
    clear() {
      return Promise.resolve();
    },
  };
  return { ...doubles.dependencies, limiter };
}

let doubles: AuthDoubles;
let technicalOutput: MockInstance<typeof console.warn>[];

beforeEach(() => {
  doubles = createAuthDoubles();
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

describe('sendSecurityAlert : cas nominal', () => {
  it.each(CAPPED_ALERTS)(
    'lit l’adresse, consomme le compteur exact du couple {compte, %s}, PUIS envoie',
    async (alert) => {
      // Act
      await sendSecurityAlert(doubles.dependencies, USER_ID, alert);

      // Assert : ordre exact, un seul compteur, texte fixe à l'adresse d'Auth.
      expect(doubles.calls).toEqual(['admin.getEmail', consumeCall(alert), `mail ${alert}`]);
      expect(doubles.administration.getEmail).toHaveBeenCalledExactlyOnceWith(USER_ID);
      expect(doubles.sentMails).toEqual([{ to: TEST_EMAIL, notice: alert }]);
      expect(technicalEvents()).toEqual([]);
    },
  );

  it('n’appelle jamais l’API admin quand l’appelant fournit l’adresse', async () => {
    // Act
    await sendSecurityAlert(
      doubles.dependencies,
      USER_ID,
      'signed_out_everywhere',
      'lue.avant@exemple.test',
    );

    // Assert
    expect(doubles.administration.getEmail).not.toHaveBeenCalled();
    expect(doubles.calls).toEqual([
      consumeCall('signed_out_everywhere'),
      'mail signed_out_everywhere',
    ]);
    expect(doubles.sentMails).toEqual([
      { to: 'lue.avant@exemple.test', notice: 'signed_out_everywhere' },
    ]);
  });
});

describe('sendSecurityAlert : plafond atteint', () => {
  it.each(CAPPED_ALERTS)(
    'n’envoie rien et ne lève pas quand le plafond de %s est atteint',
    async (alert) => {
      // Arrange
      capAlert(doubles, alert);

      // Act + Assert : aucune exception, l'action appelante continue.
      await expect(
        sendSecurityAlert(doubles.dependencies, USER_ID, alert),
      ).resolves.toBeUndefined();
      expect(doubles.calls).toEqual(['admin.getEmail', consumeCall(alert)]);
      expect(doubles.sentMails).toEqual([]);
      expect(technicalEvents()).toEqual(['security_mail_capped']);
    },
  );

  it('n’envoie rien même si l’adresse est déjà connue', async () => {
    // Arrange
    capAlert(doubles, 'signed_out_everywhere');

    // Act
    await sendSecurityAlert(doubles.dependencies, USER_ID, 'signed_out_everywhere', TEST_EMAIL);

    // Assert
    expect(doubles.sentMails).toEqual([]);
    expect(technicalEvents()).toEqual(['security_mail_capped']);
  });

  it('envoie les 5 premières alertes d’un type et écarte la 6e', async () => {
    // Arrange
    const dependencies = withCountingLimiter(doubles);

    // Act
    for (let index = 0; index < ALERTS_PER_WINDOW + 1; index += 1) {
      await sendSecurityAlert(dependencies, USER_ID, 'device_revoked');
    }

    // Assert
    expect(doubles.sentMails).toHaveLength(ALERTS_PER_WINDOW);
    expect(technicalEvents()).toEqual(['security_mail_capped']);
  });

  it('ne journalise ni l’adresse ni le compte', async () => {
    // Arrange
    capAlert(doubles, 'device_revoked');

    // Act
    await sendSecurityAlert(doubles.dependencies, USER_ID, 'device_revoked');

    // Assert
    expect(rawTechnicalOutput()).not.toContain(USER_ID);
    expect(rawTechnicalOutput()).not.toContain(TEST_EMAIL);
  });
});

describe('sendSecurityAlert : key_backup_delivered jamais plafonné (relecture 8b-1, N1)', () => {
  it('envoie sans consommer aucun compteur', async () => {
    // Act
    await sendSecurityAlert(doubles.dependencies, USER_ID, 'key_backup_delivered');

    // Assert
    expect(doubles.calls).toEqual(['admin.getEmail', 'mail key_backup_delivered']);
    expect(doubles.sentMails).toEqual([{ to: TEST_EMAIL, notice: 'key_backup_delivered' }]);
  });

  it('envoie même si le sujet security_email de ce type est verrouillé', async () => {
    // Arrange
    capAlert(doubles, 'key_backup_delivered');

    // Act
    await sendSecurityAlert(doubles.dependencies, USER_ID, 'key_backup_delivered');

    // Assert
    expect(doubles.sentMails).toEqual([{ to: TEST_EMAIL, notice: 'key_backup_delivered' }]);
    expect(technicalEvents()).toEqual([]);
  });

  it('envoie à chaque remise, au-delà de 5', async () => {
    // Arrange
    const dependencies = withCountingLimiter(doubles);

    // Act
    for (let index = 0; index < ALERTS_PER_WINDOW + 2; index += 1) {
      await sendSecurityAlert(dependencies, USER_ID, 'key_backup_delivered');
    }

    // Assert
    expect(doubles.sentMails).toHaveLength(ALERTS_PER_WINDOW + 2);
    expect(doubles.calls.some((call) => call.startsWith('limiter.'))).toBe(false);
  });
});

describe('sendSecurityAlert : un compteur par type et par compte', () => {
  it('compte deux types d’alerte sur deux sujets distincts', async () => {
    // Act
    await sendSecurityAlert(doubles.dependencies, USER_ID, 'device_revoked');
    await sendSecurityAlert(doubles.dependencies, USER_ID, 'signup_reset');

    // Assert
    const consumed = doubles.calls.filter((call) => call.startsWith('limiter.'));
    expect(consumed).toEqual([consumeCall('device_revoked'), consumeCall('signup_reset')]);
  });

  it('laisse partir un autre type quand un type est plafonné', async () => {
    // Arrange : rafale de déconnexions d'appareils, plafond atteint.
    const dependencies = withCountingLimiter(doubles);
    for (let index = 0; index < ALERTS_PER_WINDOW + 3; index += 1) {
      await sendSecurityAlert(dependencies, USER_ID, 'device_revoked');
    }
    doubles.sentMails.length = 0;

    // Act
    await sendSecurityAlert(dependencies, USER_ID, 'key_set_conflict');

    // Assert : la première alerte de l'autre type passe.
    expect(doubles.sentMails).toEqual([{ to: TEST_EMAIL, notice: 'key_set_conflict' }]);
  });

  it('laisse partir l’alerte d’un autre compte quand un compte est plafonné', async () => {
    // Arrange
    capAlert(doubles, 'device_revoked');

    // Act
    await sendSecurityAlert(doubles.dependencies, OTHER_USER_ID, 'device_revoked');

    // Assert
    expect(doubles.calls).toContain(consumeCall('device_revoked', OTHER_USER_ID));
    expect(doubles.sentMails).toEqual([{ to: TEST_EMAIL, notice: 'device_revoked' }]);
  });
});

describe('sendSecurityAlert : compteur en panne ou erreur', () => {
  it('envoie quand même si le compteur est en panne (échec ouvert) et le signale', async () => {
    // Arrange
    doubles.settings.limiterFailsOn = 'consume';

    // Act
    await sendSecurityAlert(doubles.dependencies, USER_ID, 'key_set_conflict');

    // Assert
    expect(doubles.calls).toEqual([
      'admin.getEmail',
      consumeCall('key_set_conflict'),
      'mail key_set_conflict',
    ]);
    expect(doubles.sentMails).toEqual([{ to: TEST_EMAIL, notice: 'key_set_conflict' }]);
    expect(technicalEvents()).toEqual(['attempt_limiter_unavailable']);
  });

  it('propage une erreur inattendue du compteur, sans envoyer', async () => {
    // Arrange
    vi.spyOn(doubles.dependencies.limiter, 'consume').mockRejectedValue(new Error('inattendue'));

    // Act + Assert
    await expect(
      sendSecurityAlert(doubles.dependencies, USER_ID, 'key_set_conflict'),
    ).rejects.toThrow('inattendue');
    expect(doubles.sentMails).toEqual([]);
  });
});

describe('sendSecurityAlert : adresse introuvable (relecture 8b-1, N2)', () => {
  it('n’envoie rien et ne consomme aucune place quand l’API admin ne rend pas l’adresse', async () => {
    // Arrange
    doubles.settings.email = null;

    // Act
    await sendSecurityAlert(doubles.dependencies, USER_ID, 'device_revoked');

    // Assert
    expect(doubles.calls).toEqual(['admin.getEmail']);
    expect(doubles.sentMails).toEqual([]);
    expect(technicalEvents()).toEqual(['security_mail_unavailable']);
  });

  it('n’envoie rien, ne relit pas l’adresse et ne compte pas quand l’appelant la sait illisible', async () => {
    // Act
    await sendSecurityAlert(doubles.dependencies, USER_ID, 'signed_out_everywhere', null);

    // Assert
    expect(doubles.calls).toEqual([]);
    expect(doubles.sentMails).toEqual([]);
    expect(technicalEvents()).toEqual(['security_mail_unavailable']);
  });
});

describe('sendSecurityAlert : alertes passkey, QR code et suppression du compte jamais plafonnées (relecture 0032, B1 ; ADR 0047 ; ADR 0049)', () => {
  it.each([
    'passkey_added',
    'passkey_removed',
    'device_transfer_delivered',
    'account_deleted',
  ] as const)('%s part sans compteur, même sujet verrouillé', async (alert) => {
    // Arrange
    capAlert(doubles, alert);

    // Act
    await sendSecurityAlert(doubles.dependencies, USER_ID, alert);

    // Assert
    expect(doubles.calls).toEqual(['admin.getEmail', `mail ${alert}`]);
    expect(doubles.sentMails).toEqual([{ to: TEST_EMAIL, notice: alert }]);
  });
});

describe('sendSecurityAlert : account_deleted (ADR 0049, D3)', () => {
  it('part à l’adresse lue avant la suppression, sans relire l’API admin ni compter', async () => {
    // Arrange : le compte n'existe plus, l'API admin ne le connaît plus.
    doubles.settings.email = null;
    capAlert(doubles, 'account_deleted');

    // Act
    await sendSecurityAlert(doubles.dependencies, USER_ID, 'account_deleted', TEST_EMAIL);

    // Assert
    expect(doubles.calls).toEqual(['mail account_deleted']);
    expect(doubles.sentMails).toEqual([{ to: TEST_EMAIL, notice: 'account_deleted' }]);
    expect(technicalEvents()).toEqual([]);
  });
});
