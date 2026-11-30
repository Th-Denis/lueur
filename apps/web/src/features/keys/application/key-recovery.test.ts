/**
 * Tests des cas d'usage de la récupération des clés (étape 3c-2), avec des
 * doublures des ports (aucun réseau, aucune base, aucune crypto réelle).
 *
 * Règles protégées (ADR 0008 et 0011) :
 * - remise de la sauvegarde : session vérifiée, étape MFA, compteur
 *   `key_backup_delivery` par IP SEULEMENT (le compteur par compte est tenu en
 *   base), dans cet ordre, AVANT toute lecture des clés ; jamais de remise à un
 *   compte sans clés ni à un appareil déjà vérifié ; email au titulaire
 *   APRÈS une remise réussie seulement, avant de renvoyer la sauvegarde
 *   (relecture 3c-2, N1 : aucun email sur un refus de la base, ni au-delà de
 *   la limite du compte), jamais bloquant ; remise au compte et à la session
 *   TIRÉS DE LA SESSION ;
 * - adresse illisible (N4) : aucun email, `security_mail_unavailable` signalé
 *   au journal technique, sans donnée, l'opération continue ;
 * - clés non reconnues (N2) : `reportUnrecognizedKeys` alerte le titulaire et
 *   le journal technique (`key_set_conflict`), après les contrôles communs,
 *   seulement pour un appareil non vérifié d'un compte qui a des clés ;
 * - lien de reprise : session et MFA sans le compteur des clés, compteur
 *   `magic_link` par IP AVANT toute lecture, puis par EMAIL après la lecture
 *   de l'adresse ; adresse lue par l'API admin, jamais
 *   dans la requête ; lien vers `/auth/callback?next=%2Fbienvenue%2Freprise`
 *   sur l'adresse du site ; aucun lien pour un appareil déjà vérifié ;
 * - reprise : compteur `device_verification` (IP puis compte) avant la base,
 *   refus générique de la base traduit en `not_allowed`, email `signup_reset`
 *   seulement après une réinitialisation réussie ;
 * - compteur indisponible : refus fermé (`unavailable`) partout ; erreur
 *   inattendue d'un port : propagée, jamais avalée.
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
  deliverKeyBackupToDevice,
  reportUnrecognizedKeys,
  requestSignupResumeLink,
  restartAbandonedSignup,
  SIGNUP_RESUME_PAGE,
} from './key-recovery';
import {
  AUTHORIZE_CALLS,
  createKeyDoubles,
  DELIVERED_BACKUP,
  NO_KEYS,
  publishedStatus,
  type KeyDoubles,
} from './test-doubles';

let doubles: KeyDoubles;
let warnOutput: MockInstance<typeof console.warn>;

beforeEach(() => {
  doubles = createKeyDoubles();
  // Journal technique capturé (key_set_conflict, security_mail_unavailable).
  warnOutput = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * Événements écrits dans le journal technique au niveau `warn`.
 *
 * @returns Les codes d'événement, dans l'ordre.
 */
function warnedEvents(): string[] {
  return warnOutput.mock.calls.map(
    (call) => (JSON.parse(String(call[0])) as { event: string }).event,
  );
}

/**
 * Vérifie que la première ligne du journal technique ne contient aucune
 * donnée du compte (ni identifiant, ni session, ni adresse).
 */
function expectWarnWithoutData(): void {
  const line = String(warnOutput.mock.calls[0]?.[0]);
  expect(Object.keys(JSON.parse(line) as object).sort()).toEqual(['at', 'event', 'level']);
  expect(line).not.toContain(TEST_SESSION.userId);
  expect(line).not.toContain(TEST_SESSION.sessionId);
  expect(line).not.toContain(TEST_EMAIL);
}

/** Contrôles attendus avant la remise de la sauvegarde (IP seulement). */
const DELIVERY_AUTHORIZE_CALLS = [
  'auth.getVerifiedSession',
  'auth.listTotpFactors',
  `limiter.consume key_backup_delivery/ip/ip:${TEST_CONTEXT.clientIp}`,
] as const;

/**
 * Indique si le journal contient une opération sur les clés ou les défis.
 *
 * @returns `true` si une telle opération a eu lieu.
 */
function touchedKeys(): boolean {
  return doubles.calls.some(
    (call) =>
      call.startsWith('keys.') || call.startsWith('verification.') || call.startsWith('crypto.'),
  );
}

/**
 * Indique si un email de sécurité ou une lecture d'adresse a eu lieu.
 *
 * @returns `true` si l'adresse a été lue ou un email envoyé.
 */
function contactedHolder(): boolean {
  return doubles.calls.some((call) => call === 'admin.getEmail' || call.startsWith('mail '));
}

describe('deliverKeyBackupToDevice', () => {
  /**
   * Demande la sauvegarde.
   *
   * @returns Le résultat.
   */
  function deliver() {
    return deliverKeyBackupToDevice(doubles.dependencies, TEST_CONTEXT);
  }

  beforeEach(() => {
    // Nouvel appareil : jeu publié, appareil de la session non vérifié.
    doubles.settings.status = publishedStatus();
  });

  it('contrôle, lit l’état, remet la sauvegarde PUIS prévient le titulaire, dans cet ordre (N1)', async () => {
    // Act
    const result = await deliver();

    // Assert
    expect(result).toEqual({ outcome: 'delivered', backup: DELIVERED_BACKUP });
    expect(doubles.calls).toEqual([
      ...DELIVERY_AUTHORIZE_CALLS,
      'keys.getStatus',
      'verification.deliverKeyBackup',
      'admin.getEmail',
      'mail key_backup_delivered',
    ]);
    expect(warnedEvents()).toEqual([]);
  });

  it('ne compte que l’IP : jamais le compteur par compte, tenu en base', async () => {
    // Act
    await deliver();

    // Assert
    // Seul compteur : l'IP. L'alerte de remise n'est jamais plafonnée
    // (relecture 8b-1, N1) : aucun compteur `security_email` non plus.
    const consumed = doubles.calls.filter((call) => call.startsWith('limiter.'));
    expect(consumed).toEqual([
      `limiter.consume key_backup_delivery/ip/ip:${TEST_CONTEXT.clientIp}`,
    ]);
    expect(doubles.calls.some((call) => call.includes('device_verification'))).toBe(false);
  });

  it('remet la sauvegarde au compte et à la session de la SESSION', async () => {
    // Act
    await deliver();

    // Assert
    expect(doubles.verification.deliverKeyBackup).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION.userId,
      TEST_SESSION.sessionId,
    );
    expect(doubles.keys.getStatus).toHaveBeenCalledExactlyOnceWith(TEST_SESSION);
  });

  it('prévient le titulaire à l’adresse lue par l’API admin pour le compte de la session', async () => {
    // Act
    await deliver();

    // Assert
    expect(doubles.auth.administration.getEmail).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION.userId,
    );
    expect(doubles.auth.sentMails).toEqual([{ to: TEST_EMAIL, notice: 'key_backup_delivered' }]);
  });

  it.each([
    [{ status: 'not_found' } as const, 'no_backup'],
    [{ status: 'limit_reached' } as const, 'throttled'],
    [{ status: 'failed' } as const, 'unavailable'],
  ])('remise %j : %s, sans lire l’adresse ni envoyer d’email (N1)', async (delivery, expected) => {
    // Arrange
    doubles.settings.deliveryResult = delivery;

    // Act
    const result = await deliver();

    // Assert
    expect(result).toEqual({ outcome: expected });
    expect(contactedHolder()).toBe(false);
    expect(doubles.calls.at(-1)).toBe('verification.deliverKeyBackup');
  });

  it('remet la sauvegarde même si l’email n’a pas pu partir (jamais bloquant)', async () => {
    // Arrange
    vi.spyOn(doubles.dependencies.auth.mailer, 'send').mockResolvedValueOnce(false);

    // Act
    const result = await deliver();

    // Assert
    expect(result).toEqual({ outcome: 'delivered', backup: DELIVERED_BACKUP });
  });

  it('adresse illisible : remet la sauvegarde sans email et signale security_mail_unavailable (N4)', async () => {
    // Arrange
    doubles.auth.settings.email = null;

    // Act
    const result = await deliver();

    // Assert
    expect(result).toEqual({ outcome: 'delivered', backup: DELIVERED_BACKUP });
    expect(doubles.auth.sentMails).toEqual([]);
    expect(warnedEvents()).toEqual(['security_mail_unavailable']);
    expectWarnWithoutData();
  });

  it('refuse sans clé publiée (rien à restaurer), sans email ni remise', async () => {
    // Arrange
    doubles.settings.status = NO_KEYS;

    // Act
    const result = await deliver();

    // Assert
    expect(result).toEqual({ outcome: 'no_keys' });
    expect(contactedHolder()).toBe(false);
    expect(doubles.verification.deliverKeyBackup).not.toHaveBeenCalled();
  });

  it('refuse un appareil déjà vérifié, sans email ni remise', async () => {
    // Arrange
    doubles.settings.status = publishedStatus({ deviceVerified: true, backupStored: true });

    // Act
    const result = await deliver();

    // Assert
    expect(result).toEqual({ outcome: 'already_verified' });
    expect(contactedHolder()).toBe(false);
    expect(doubles.verification.deliverKeyBackup).not.toHaveBeenCalled();
  });

  it('refuse (indisponible) si l’état des clés est illisible, sans email ni remise', async () => {
    // Arrange
    doubles.settings.status = null;

    // Act
    const result = await deliver();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(contactedHolder()).toBe(false);
    expect(doubles.verification.deliverKeyBackup).not.toHaveBeenCalled();
  });

  it('refuse sans session, sans rien compter, lire ni envoyer', async () => {
    // Arrange
    doubles.auth.settings.currentSession = null;

    // Act
    const result = await deliver();

    // Assert
    expect(result).toEqual({ outcome: 'not_signed_in' });
    expect(doubles.calls).toEqual(['auth.getVerifiedSession']);
  });

  it('exige l’étape MFA d’une session aal1 dont le compte a un facteur connu, avant tout comptage', async () => {
    // Arrange
    doubles.auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];

    // Act
    const result = await deliver();

    // Assert
    expect(result).toEqual({ outcome: 'mfa_required' });
    expect(doubles.calls.some((call) => call.startsWith('limiter.'))).toBe(false);
    expect(touchedKeys()).toBe(false);
    expect(contactedHolder()).toBe(false);
  });

  it('laisse passer une session aal2 avec un facteur connu', async () => {
    // Arrange
    doubles.auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];
    doubles.auth.settings.currentSession = { ...TEST_SESSION, assuranceLevel: 'aal2' };

    // Act
    const result = await deliver();

    // Assert
    expect(result.outcome).toBe('delivered');
  });

  it('refuse (indisponible) si l’état MFA est illisible, sans comptage', async () => {
    // Arrange
    doubles.auth.settings.totpFactors = null;

    // Act
    const result = await deliver();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.calls.some((call) => call.startsWith('limiter.'))).toBe(false);
    expect(touchedKeys()).toBe(false);
  });

  it('refuse une IP verrouillée sans toucher aux clés ni prévenir', async () => {
    // Arrange
    doubles.auth.settings.locked.add(
      lockKey('key_backup_delivery', 'ip', `ip:${TEST_CONTEXT.clientIp}`),
    );

    // Act
    const result = await deliver();

    // Assert
    expect(result).toEqual({ outcome: 'throttled' });
    expect(doubles.calls).toEqual(DELIVERY_AUTHORIZE_CALLS);
  });

  it('n’est pas freinée par le compteur device_verification du compte (compteurs distincts)', async () => {
    // Arrange
    doubles.auth.settings.locked.add(
      lockKey('device_verification', 'identifier', `account:${TEST_SESSION.userId}`),
    );

    // Act
    const result = await deliver();

    // Assert
    expect(result.outcome).toBe('delivered');
  });

  it('refuse (fermé) si le compteur est indisponible, sans toucher aux clés ni prévenir', async () => {
    // Arrange
    doubles.auth.settings.limiterFailsOn = 'consume';

    // Act
    const result = await deliver();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(touchedKeys()).toBe(false);
    expect(contactedHolder()).toBe(false);
  });

  it('laisse remonter une erreur inattendue de la remise (aucune erreur avalée)', async () => {
    // Arrange
    doubles.verification.deliverKeyBackup.mockRejectedValueOnce(new Error('inattendue'));

    // Act + Assert
    await expect(deliver()).rejects.toThrow('inattendue');
  });
});

describe('requestSignupResumeLink', () => {
  /**
   * Demande le lien de reprise.
   *
   * @returns Le résultat.
   */
  function requestLink() {
    return requestSignupResumeLink(doubles.dependencies, TEST_CONTEXT);
  }

  /** Comptage attendu : IP puis email du compte, compteur `magic_link`. */
  const MAGIC_LINK_CALLS = [
    `limiter.consume magic_link/ip/ip:${TEST_CONTEXT.clientIp}`,
    `limiter.consume magic_link/identifier/email:${TEST_EMAIL}`,
  ] as const;

  beforeEach(() => {
    // Inscription abandonnée : jeu publié, appareil jamais vérifié.
    doubles.settings.status = publishedStatus();
  });

  it('compte l’IP AVANT toute lecture, lit l’état et l’adresse, compte l’email, puis envoie le lien', async () => {
    // Act
    const result = await requestLink();

    // Assert
    expect(result).toEqual({ outcome: 'requested' });
    expect(doubles.calls).toEqual([
      'auth.getVerifiedSession',
      'auth.listTotpFactors',
      MAGIC_LINK_CALLS[0],
      'keys.getStatus',
      'admin.getEmail',
      MAGIC_LINK_CALLS[1],
      'auth.sendMagicLink',
    ]);
  });

  it('n’emploie jamais le compteur des clés', async () => {
    // Act
    await requestLink();

    // Assert
    expect(
      doubles.calls.some(
        (call) => call.includes('device_verification') || call.includes('key_backup_delivery'),
      ),
    ).toBe(false);
  });

  it('envoie le lien à l’adresse lue par l’API admin, vers la page de reprise du site', async () => {
    // Act
    await requestLink();

    // Assert
    expect(doubles.auth.administration.getEmail).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION.userId,
    );
    expect(doubles.auth.authProvider.sendMagicLink).toHaveBeenCalledExactlyOnceWith(
      TEST_EMAIL,
      'https://lueur.example/auth/callback?next=%2Fbienvenue%2Freprise',
    );
    expect(SIGNUP_RESUME_PAGE).toBe('/bienvenue/reprise');
  });

  it('suit l’adresse du compte, quelle qu’elle soit (jamais une adresse fournie par le client)', async () => {
    // Arrange : seule l'API admin connaît l'adresse ; le cas d'usage ne
    // reçoit aucune entrée du client.
    doubles.auth.settings.email = 'titulaire@exemple.test';

    // Act
    await requestLink();

    // Assert
    expect(doubles.auth.authProvider.sendMagicLink).toHaveBeenCalledWith(
      'titulaire@exemple.test',
      expect.any(String),
    );
    expect(doubles.calls).toContain(
      'limiter.consume magic_link/identifier/email:titulaire@exemple.test',
    );
    expect(requestSignupResumeLink).toHaveLength(2);
  });

  it('refuse un appareil déjà vérifié après avoir compté l’IP, sans lire l’adresse ni compter l’email', async () => {
    // Arrange
    doubles.settings.status = publishedStatus({ deviceVerified: true });

    // Act
    const result = await requestLink();

    // Assert
    expect(result).toEqual({ outcome: 'already_verified' });
    expect(doubles.auth.administration.getEmail).not.toHaveBeenCalled();
    expect(doubles.calls.filter((call) => call.startsWith('limiter.'))).toEqual([
      MAGIC_LINK_CALLS[0],
    ]);
    expect(doubles.auth.authProvider.sendMagicLink).not.toHaveBeenCalled();
  });

  it('refuse (indisponible) si l’état des clés est illisible, sans lien', async () => {
    // Arrange
    doubles.settings.status = null;

    // Act
    const result = await requestLink();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.auth.authProvider.sendMagicLink).not.toHaveBeenCalled();
  });

  it('refuse (indisponible) si l’adresse est illisible : IP comptée, email non compté, aucun envoi', async () => {
    // Arrange
    doubles.auth.settings.email = null;

    // Act
    const result = await requestLink();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.calls.filter((call) => call.startsWith('limiter.'))).toEqual([
      MAGIC_LINK_CALLS[0],
    ]);
    expect(doubles.auth.authProvider.sendMagicLink).not.toHaveBeenCalled();
  });

  it('refuse une IP verrouillée sans compter l’email ni envoyer', async () => {
    // Arrange
    doubles.auth.settings.locked.add(lockKey('magic_link', 'ip', `ip:${TEST_CONTEXT.clientIp}`));

    // Act
    const result = await requestLink();

    // Assert
    expect(result).toEqual({ outcome: 'throttled' });
    expect(doubles.calls.at(-1)).toBe(MAGIC_LINK_CALLS[0]);
    // IP verrouillée : ni l'état des clés ni l'API admin ne sont sollicités.
    expect(touchedKeys()).toBe(false);
    expect(contactedHolder()).toBe(false);
    expect(doubles.auth.authProvider.sendMagicLink).not.toHaveBeenCalled();
  });

  it('refuse un email verrouillé (même compteur que la page de connexion), sans envoyer', async () => {
    // Arrange
    doubles.auth.settings.locked.add(lockKey('magic_link', 'identifier', `email:${TEST_EMAIL}`));

    // Act
    const result = await requestLink();

    // Assert
    expect(result).toEqual({ outcome: 'throttled' });
    expect(doubles.calls.at(-1)).toBe(MAGIC_LINK_CALLS[1]);
    expect(doubles.auth.authProvider.sendMagicLink).not.toHaveBeenCalled();
  });

  it('refuse (fermé) si le compteur est indisponible, sans rien lire ni envoyer', async () => {
    // Arrange
    doubles.auth.settings.limiterFailsOn = 'consume';

    // Act
    const result = await requestLink();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(touchedKeys()).toBe(false);
    expect(contactedHolder()).toBe(false);
    expect(doubles.auth.authProvider.sendMagicLink).not.toHaveBeenCalled();
  });

  it('traduit un envoi impossible en indisponible', async () => {
    // Arrange
    doubles.auth.settings.emailResult = 'unavailable';

    // Act + Assert
    await expect(requestLink()).resolves.toEqual({ outcome: 'unavailable' });
  });

  it('refuse sans session, sans rien lire', async () => {
    // Arrange
    doubles.auth.settings.currentSession = null;

    // Act
    const result = await requestLink();

    // Assert
    expect(result).toEqual({ outcome: 'not_signed_in' });
    expect(doubles.calls).toEqual(['auth.getVerifiedSession']);
  });

  it('exige l’étape MFA avant tout comptage et avant de lire les clés ou l’adresse', async () => {
    // Arrange
    doubles.auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];

    // Act
    const result = await requestLink();

    // Assert
    expect(result).toEqual({ outcome: 'mfa_required' });
    expect(doubles.calls.some((call) => call.startsWith('limiter.'))).toBe(false);
    expect(touchedKeys()).toBe(false);
    expect(contactedHolder()).toBe(false);
    expect(doubles.auth.authProvider.sendMagicLink).not.toHaveBeenCalled();
  });

  it('refuse (indisponible) si l’état MFA est illisible', async () => {
    // Arrange
    doubles.auth.settings.totpFactors = null;

    // Act
    const result = await requestLink();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(touchedKeys()).toBe(false);
  });

  it('laisse remonter une erreur inattendue (aucune erreur avalée)', async () => {
    // Arrange
    doubles.auth.authProvider.sendMagicLink.mockRejectedValueOnce(new Error('inattendue'));

    // Act + Assert
    await expect(requestLink()).rejects.toThrow('inattendue');
  });
});

describe('restartAbandonedSignup', () => {
  /**
   * Demande la reprise.
   *
   * @returns Le résultat.
   */
  function restart() {
    return restartAbandonedSignup(doubles.dependencies, TEST_CONTEXT);
  }

  it('compte IP puis compte, réinitialise PUIS prévient le titulaire', async () => {
    // Act
    const result = await restart();

    // Assert
    expect(result).toEqual({ outcome: 'restarted' });
    expect(doubles.calls).toEqual([
      ...AUTHORIZE_CALLS,
      'verification.resetAbandonedSignup',
      'admin.getEmail',
      `limiter.consume security_email/identifier/account:${TEST_SESSION.userId}:signup_reset`,
      'mail signup_reset',
    ]);
    expect(doubles.auth.sentMails).toEqual([{ to: TEST_EMAIL, notice: 'signup_reset' }]);
  });

  it('réinitialise le compte et la session de la SESSION (la base vérifie la preuve par email)', async () => {
    // Act
    await restart();

    // Assert
    expect(doubles.verification.resetAbandonedSignup).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION.userId,
      TEST_SESSION.sessionId,
    );
  });

  it('ne décide rien sur l’état lu : la reprise ne lit pas les clés elle-même', async () => {
    // Act
    await restart();

    // Assert
    expect(doubles.keys.getStatus).not.toHaveBeenCalled();
  });

  it('refus de la base : not_allowed, sans email', async () => {
    // Arrange
    doubles.settings.resetResult = 'refused';

    // Act
    const result = await restart();

    // Assert
    expect(result).toEqual({ outcome: 'not_allowed' });
    expect(contactedHolder()).toBe(false);
  });

  it('panne de la base : indisponible, sans email', async () => {
    // Arrange
    doubles.settings.resetResult = 'failed';

    // Act
    const result = await restart();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(contactedHolder()).toBe(false);
  });

  it('adresse illisible : recommencée, sans email, security_mail_unavailable signalé (N4)', async () => {
    // Arrange
    doubles.auth.settings.email = null;

    // Act
    const result = await restart();

    // Assert
    expect(result).toEqual({ outcome: 'restarted' });
    expect(doubles.auth.sentMails).toEqual([]);
    expect(warnedEvents()).toEqual(['security_mail_unavailable']);
    expectWarnWithoutData();
  });

  it('reste recommencée si l’email ne part pas (jamais bloquant)', async () => {
    // Arrange
    vi.spyOn(doubles.dependencies.auth.mailer, 'send').mockResolvedValueOnce(false);

    // Act + Assert
    await expect(restart()).resolves.toEqual({ outcome: 'restarted' });
  });

  it('refuse sans session, sans rien compter ni réinitialiser', async () => {
    // Arrange
    doubles.auth.settings.currentSession = null;

    // Act
    const result = await restart();

    // Assert
    expect(result).toEqual({ outcome: 'not_signed_in' });
    expect(doubles.calls).toEqual(['auth.getVerifiedSession']);
  });

  it('exige l’étape MFA avant tout comptage ni réinitialisation', async () => {
    // Arrange
    doubles.auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];

    // Act
    const result = await restart();

    // Assert
    expect(result).toEqual({ outcome: 'mfa_required' });
    expect(doubles.calls.some((call) => call.startsWith('limiter.'))).toBe(false);
    expect(touchedKeys()).toBe(false);
  });

  it('refuse une IP verrouillée sans compter le compte ni réinitialiser', async () => {
    // Arrange
    doubles.auth.settings.locked.add(
      lockKey('device_verification', 'ip', `ip:${TEST_CONTEXT.clientIp}`),
    );

    // Act
    const result = await restart();

    // Assert
    expect(result).toEqual({ outcome: 'throttled' });
    expect(doubles.calls).toEqual(AUTHORIZE_CALLS.slice(0, 3));
  });

  it('refuse un compte verrouillé sans réinitialiser', async () => {
    // Arrange
    doubles.auth.settings.locked.add(
      lockKey('device_verification', 'identifier', `account:${TEST_SESSION.userId}`),
    );

    // Act
    const result = await restart();

    // Assert
    expect(result).toEqual({ outcome: 'throttled' });
    expect(doubles.calls).toEqual(AUTHORIZE_CALLS);
  });

  it('refuse (fermé) si le compteur est indisponible', async () => {
    // Arrange
    doubles.auth.settings.limiterFailsOn = 'consume';

    // Act
    const result = await restart();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(touchedKeys()).toBe(false);
    expect(contactedHolder()).toBe(false);
  });

  it('laisse remonter une erreur inattendue (aucune erreur avalée)', async () => {
    // Arrange
    doubles.verification.resetAbandonedSignup.mockRejectedValueOnce(new Error('inattendue'));

    // Act + Assert
    await expect(restart()).rejects.toThrow('inattendue');
  });
});

describe('reportUnrecognizedKeys (N2)', () => {
  /**
   * Signale des clés que le titulaire ne reconnaît pas.
   *
   * @returns Le résultat.
   */
  function report() {
    return reportUnrecognizedKeys(doubles.dependencies, TEST_CONTEXT);
  }

  beforeEach(() => {
    // Nouvel appareil d'un compte qui a des clés (écran de restauration).
    doubles.settings.status = publishedStatus();
  });

  it('contrôle (IP puis compte), lit l’état, signale au journal PUIS prévient le titulaire', async () => {
    // Act
    const result = await report();

    // Assert
    expect(result).toEqual({ outcome: 'reported' });
    expect(doubles.calls).toEqual([
      ...AUTHORIZE_CALLS,
      'keys.getStatus',
      'admin.getEmail',
      `limiter.consume security_email/identifier/account:${TEST_SESSION.userId}:key_set_conflict`,
      'mail key_set_conflict',
    ]);
    expect(warnedEvents()).toEqual(['key_set_conflict']);
    expectWarnWithoutData();
    expect(doubles.auth.sentMails).toEqual([{ to: TEST_EMAIL, notice: 'key_set_conflict' }]);
    expect(doubles.auth.administration.getEmail).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION.userId,
    );
    expect(doubles.keys.getStatus).toHaveBeenCalledExactlyOnceWith(TEST_SESSION);
  });

  it('n’écrit ni n’efface rien : aucune opération sur les clés hors lecture de l’état', async () => {
    // Act
    await report();

    // Assert
    expect(
      doubles.calls.filter((call) => call.startsWith('keys.') || call.startsWith('verification.')),
    ).toEqual(['keys.getStatus']);
  });

  it.each([
    ['aucune clé publiée', NO_KEYS, 'no_keys'],
    ['appareil déjà vérifié', publishedStatus({ deviceVerified: true }), 'already_verified'],
    ['état illisible', null, 'unavailable'],
  ] as const)('%s : %s, sans alerte ni email', async (_label, status, expected) => {
    // Arrange
    doubles.settings.status = status;

    // Act
    const result = await report();

    // Assert
    expect(result).toEqual({ outcome: expected });
    expect(warnedEvents()).toEqual([]);
    expect(contactedHolder()).toBe(false);
  });

  it('adresse illisible : reported, sans email, key_set_conflict puis security_mail_unavailable (N4)', async () => {
    // Arrange
    doubles.auth.settings.email = null;

    // Act
    const result = await report();

    // Assert
    expect(result).toEqual({ outcome: 'reported' });
    expect(doubles.auth.sentMails).toEqual([]);
    expect(warnedEvents()).toEqual(['key_set_conflict', 'security_mail_unavailable']);
  });

  it('reste reported si l’email ne part pas (jamais bloquant)', async () => {
    // Arrange
    vi.spyOn(doubles.dependencies.auth.mailer, 'send').mockResolvedValueOnce(false);

    // Act + Assert
    await expect(report()).resolves.toEqual({ outcome: 'reported' });
  });

  it('refuse sans session, sans rien compter, lire ni signaler', async () => {
    // Arrange
    doubles.auth.settings.currentSession = null;

    // Act
    const result = await report();

    // Assert
    expect(result).toEqual({ outcome: 'not_signed_in' });
    expect(doubles.calls).toEqual(['auth.getVerifiedSession']);
    expect(warnedEvents()).toEqual([]);
  });

  it('exige l’étape MFA avant tout comptage, sans alerte', async () => {
    // Arrange
    doubles.auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];

    // Act
    const result = await report();

    // Assert
    expect(result).toEqual({ outcome: 'mfa_required' });
    expect(doubles.calls.some((call) => call.startsWith('limiter.'))).toBe(false);
    expect(touchedKeys()).toBe(false);
    expect(warnedEvents()).toEqual([]);
  });

  it('refuse une IP verrouillée sans compter le compte, sans alerte', async () => {
    // Arrange
    doubles.auth.settings.locked.add(
      lockKey('device_verification', 'ip', `ip:${TEST_CONTEXT.clientIp}`),
    );

    // Act
    const result = await report();

    // Assert
    expect(result).toEqual({ outcome: 'throttled' });
    expect(doubles.calls).toEqual(AUTHORIZE_CALLS.slice(0, 3));
    expect(warnedEvents()).toEqual([]);
  });

  it('refuse un compte verrouillé (pas d’inondation d’alertes), sans alerte', async () => {
    // Arrange
    doubles.auth.settings.locked.add(
      lockKey('device_verification', 'identifier', `account:${TEST_SESSION.userId}`),
    );

    // Act
    const result = await report();

    // Assert
    expect(result).toEqual({ outcome: 'throttled' });
    expect(doubles.calls).toEqual(AUTHORIZE_CALLS);
    expect(contactedHolder()).toBe(false);
    expect(warnedEvents()).toEqual([]);
  });

  it('refuse (fermé) si le compteur est indisponible, sans alerte', async () => {
    // Arrange
    doubles.auth.settings.limiterFailsOn = 'consume';

    // Act
    const result = await report();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(touchedKeys()).toBe(false);
    expect(contactedHolder()).toBe(false);
    expect(warnedEvents()).toEqual([]);
  });

  it('laisse remonter une erreur inattendue (aucune erreur avalée)', async () => {
    // Arrange
    doubles.keys.getStatus.mockRejectedValueOnce(new Error('inattendue'));

    // Act + Assert
    await expect(report()).rejects.toThrow('inattendue');
  });
});

describe('plafond des alertes de sécurité (étape 8b-1, ADR 0023, D1)', () => {
  /**
   * Verrouille le plafond d'un type d'alerte pour le compte de la session.
   *
   * @param alert - Type d'alerte.
   * @returns L'appel attendu au compteur de l'alerte.
   */
  function capAlert(alert: string): string {
    const subject = `account:${TEST_SESSION.userId}:${alert}`;
    doubles.auth.settings.locked.add(lockKey('security_email', 'identifier', subject));
    return `limiter.consume security_email/identifier/${subject}`;
  }

  it('une remise acceptée produit toujours son email, même compteur security_email verrouillé pour ce type (N1)', async () => {
    // Arrange
    doubles.settings.status = publishedStatus();
    const consume = capAlert('key_backup_delivered');

    // Act
    const result = await deliverKeyBackupToDevice(doubles.dependencies, TEST_CONTEXT);

    // Assert : sauvegarde remise et titulaire prévenu, sans consulter le plafond.
    expect(result).toEqual({ outcome: 'delivered', backup: DELIVERED_BACKUP });
    expect(doubles.auth.sentMails).toEqual([{ to: TEST_EMAIL, notice: 'key_backup_delivered' }]);
    expect(doubles.calls).not.toContain(consume);
    expect(warnedEvents()).toEqual([]);
  });

  it('recommence quand même l’inscription quand le plafond de signup_reset est atteint, sans email', async () => {
    // Arrange
    const consume = capAlert('signup_reset');

    // Act
    const result = await restartAbandonedSignup(doubles.dependencies, TEST_CONTEXT);

    // Assert
    expect(result).toEqual({ outcome: 'restarted' });
    expect(doubles.calls.slice(-3)).toEqual([
      'verification.resetAbandonedSignup',
      'admin.getEmail',
      consume,
    ]);
    expect(doubles.auth.sentMails).toEqual([]);
  });

  it('signale quand même les clés inconnues quand le plafond de key_set_conflict est atteint, sans email', async () => {
    // Arrange
    doubles.settings.status = publishedStatus();
    const consume = capAlert('key_set_conflict');

    // Act
    const result = await reportUnrecognizedKeys(doubles.dependencies, TEST_CONTEXT);

    // Assert : le signalement au journal reste fait.
    expect(result).toEqual({ outcome: 'reported' });
    expect(doubles.calls.at(-1)).toBe(consume);
    expect(doubles.auth.sentMails).toEqual([]);
    expect(warnedEvents()).toEqual(['key_set_conflict', 'security_mail_capped']);
  });

  it('plafond d’un type sans effet sur un autre : key_set_conflict plafonné, signup_reset part', async () => {
    // Arrange
    capAlert('key_set_conflict');

    // Act
    await restartAbandonedSignup(doubles.dependencies, TEST_CONTEXT);

    // Assert
    expect(doubles.auth.sentMails).toEqual([{ to: TEST_EMAIL, notice: 'signup_reset' }]);
  });
});
