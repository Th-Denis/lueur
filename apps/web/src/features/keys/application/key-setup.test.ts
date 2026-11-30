/**
 * Tests des cas d'usage de l'amorçage des clés (étape 3c-1), avec des
 * doublures des ports (aucun réseau, aucune base, aucune crypto réelle).
 *
 * Règles protégées (ADR 0008 et 0011) :
 * - contrôles communs dans cet ordre, AVANT toute lecture ou écriture de
 *   clés : session vérifiée (N3), étape MFA revérifiée (une action serveur
 *   s'appelle sans sa page), compteur `device_verification` par IP PUIS par
 *   compte ; refus fermé si le compteur est indisponible ;
 * - Zod avant toute écriture (tailles exactes des valeurs base64url) ;
 * - publication idempotente du MÊME jeu, refus d'un AUTRE jeu (premier jeu
 *   usurpé ?) sans aucune écriture ; refus RLS = fenêtre d'amorçage close ;
 * - AUTRE jeu (3c-2) : signalé au journal technique (`key_set_conflict`, sans
 *   donnée) et au titulaire par email, à l'adresse lue par l'API admin, sur
 *   les deux chemins (jeu différent lu, conflit d'unicité à l'insertion) ;
 *   aucune alerte dans les autres cas ;
 * - existence de la sauvegarde tranchée par la base (`activeKeyBackupExists`,
 *   service_role), jamais par la lecture sous RLS qui la cache avant la
 *   vérification de l'appareil (relecture 3c-1, N2) ;
 * - défi lié au compte et à la session TIRÉS DE LA SESSION ;
 * - vérification : défi consommé AVANT la vérification de la signature (un
 *   essai faux brûle le défi), signature vérifiée avec l'identité de la
 *   session (jamais celle du client) et la clé publique ACTIVE ; appareil
 *   marqué seulement si la signature est bonne.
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
  completeDeviceVerification,
  publishFirstKeySet,
  requestDeviceChallenge,
} from './key-setup';
import {
  AUTHORIZE_CALLS,
  createKeyDoubles,
  ENCRYPTION_KEY,
  encoded,
  ISSUED_CHALLENGE,
  NO_KEYS,
  OTHER_KEY,
  publishedStatus,
  SIGNATURE,
  SIGNING_KEY,
  VALID_PUBLICATION,
  VALID_RESPONSE,
  type KeyDoubles,
} from './test-doubles';

let doubles: KeyDoubles;
let warnOutput: MockInstance<typeof console.warn>;

beforeEach(() => {
  doubles = createKeyDoubles();
  // Journal technique (key_set_conflict) capturé : rien sur la sortie du test.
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

/** Les trois opérations, appelées avec une entrée valide. */
const OPERATIONS = [
  [
    'publishFirstKeySet',
    () => publishFirstKeySet(doubles.dependencies, TEST_CONTEXT, VALID_PUBLICATION),
  ],
  ['requestDeviceChallenge', () => requestDeviceChallenge(doubles.dependencies, TEST_CONTEXT)],
  [
    'completeDeviceVerification',
    () => completeDeviceVerification(doubles.dependencies, TEST_CONTEXT, VALID_RESPONSE),
  ],
] as const;

/**
 * Indique si le journal contient une opération sur les clés ou les défis
 * (lecture, écriture, crypto).
 *
 * @returns `true` si une telle opération a eu lieu.
 */
function touchedKeys(): boolean {
  return doubles.calls.some(
    (call) =>
      call.startsWith('keys.') || call.startsWith('verification.') || call.startsWith('crypto.'),
  );
}

describe.each(OPERATIONS)('contrôles communs de %s', (_name, run) => {
  it('refuse sans session, sans rien lire ni compter', async () => {
    // Arrange
    doubles.auth.settings.currentSession = null;

    // Act
    const result = await run();

    // Assert
    expect(result).toEqual({ outcome: 'not_signed_in' });
    expect(doubles.calls).toEqual(['auth.getVerifiedSession']);
  });

  it('exige l’étape MFA d’une session aal1 dont le compte a un facteur connu, avant tout comptage', async () => {
    // Arrange
    doubles.auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];

    // Act
    const result = await run();

    // Assert
    expect(result).toEqual({ outcome: 'mfa_required' });
    expect(doubles.calls.some((call) => call.startsWith('limiter.'))).toBe(false);
    expect(touchedKeys()).toBe(false);
  });

  it('refuse (indisponible) si l’état MFA est illisible', async () => {
    // Arrange
    doubles.auth.settings.totpFactors = null;

    // Act
    const result = await run();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.calls.some((call) => call.startsWith('limiter.'))).toBe(false);
    expect(touchedKeys()).toBe(false);
  });

  it('laisse passer une session aal2 avec un facteur connu', async () => {
    // Arrange
    doubles.auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];
    doubles.auth.settings.currentSession = { ...TEST_SESSION, assuranceLevel: 'aal2' };

    // Act
    const result = await run();

    // Assert
    expect(result.outcome).not.toBe('mfa_required');
    expect(touchedKeys()).toBe(true);
  });

  it('compte l’IP puis le compte AVANT toute opération sur les clés', async () => {
    // Act
    await run();

    // Assert
    expect(doubles.calls.slice(0, AUTHORIZE_CALLS.length)).toEqual(AUTHORIZE_CALLS);
    expect(doubles.calls.length).toBeGreaterThan(AUTHORIZE_CALLS.length);
  });

  it('refuse une IP verrouillée sans compter le compte ni toucher aux clés', async () => {
    // Arrange
    doubles.auth.settings.locked.add(
      lockKey('device_verification', 'ip', `ip:${TEST_CONTEXT.clientIp}`),
    );

    // Act
    const result = await run();

    // Assert
    expect(result).toEqual({ outcome: 'throttled' });
    expect(doubles.calls).toEqual(AUTHORIZE_CALLS.slice(0, 3));
  });

  it('refuse un compte verrouillé sans toucher aux clés', async () => {
    // Arrange
    doubles.auth.settings.locked.add(
      lockKey('device_verification', 'identifier', `account:${TEST_SESSION.userId}`),
    );

    // Act
    const result = await run();

    // Assert
    expect(result).toEqual({ outcome: 'throttled' });
    expect(doubles.calls).toEqual(AUTHORIZE_CALLS);
  });

  it('refuse (fermé) si le compteur est indisponible', async () => {
    // Arrange
    doubles.auth.settings.limiterFailsOn = 'consume';

    // Act
    const result = await run();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(touchedKeys()).toBe(false);
  });

  it('laisse remonter une erreur inattendue (aucune erreur avalée)', async () => {
    // Arrange
    doubles.auth.authProvider.getVerifiedSession.mockRejectedValueOnce(new Error('inattendue'));

    // Act + Assert
    await expect(run()).rejects.toThrow('inattendue');
  });
});

describe('publishFirstKeySet', () => {
  /**
   * Publie le formulaire donné.
   *
   * @param request - Formulaire (par défaut valide).
   * @returns Le résultat.
   */
  function publish(request: unknown = VALID_PUBLICATION) {
    return publishFirstKeySet(doubles.dependencies, TEST_CONTEXT, request);
  }

  it.each([
    ['clé de chiffrement de 31 octets', { encryptionPublicKey: encoded(31) }],
    ['clé de signature de 33 octets', { signingPublicKey: encoded(33) }],
    ['sauvegarde de 168 octets', { backupEnvelope: encoded(168) }],
    ['encodage non canonique', { signingPublicKey: `${encoded(32)}=` }],
    ['identité fournie par le client', { userId: TEST_SESSION.userId }],
    [
      'paramètres Argon2id affaiblis',
      { kdfParams: { ...VALID_PUBLICATION.kdfParams, opsLimit: 1 } },
    ],
  ])('refuse une entrée invalide (%s) sans lecture ni écriture', async (_label, override) => {
    // Act
    const result = await publish({ ...VALID_PUBLICATION, ...override });

    // Assert
    expect(result).toEqual({ outcome: 'invalid_input' });
    expect(touchedKeys()).toBe(false);
  });

  it.each([null, 'texte', 42])('refuse une entrée non objet (%j)', async (request) => {
    await expect(publish(request)).resolves.toEqual({ outcome: 'invalid_input' });
    expect(touchedKeys()).toBe(false);
  });

  it('sans jeu publié : publie les clés puis la sauvegarde, au nom de la session', async () => {
    // Act
    const result = await publish();

    // Assert
    expect(result).toEqual({ outcome: 'published' });
    expect(doubles.calls.slice(AUTHORIZE_CALLS.length)).toEqual([
      'keys.getStatus',
      'keys.insertKeySet',
      'keys.insertBackup',
    ]);
    const [session, keySet] = doubles.keys.insertKeySet.mock.calls[0] ?? [];
    expect(session).toEqual(TEST_SESSION);
    expect(keySet).toMatchObject({
      encryptionPublicKey: ENCRYPTION_KEY,
      signingPublicKey: SIGNING_KEY,
      backupEnvelope: new Uint8Array(169).fill(3),
    });
    expect(doubles.keys.insertBackup).toHaveBeenCalledWith(TEST_SESSION, keySet);
  });

  it.each([
    ['refused', 'bootstrap_closed'],
    ['conflict', 'key_set_exists'],
    ['failed', 'unavailable'],
  ] as const)(
    'traduit le résultat %s de la publication des clés en %s, sans déposer la sauvegarde',
    async (inserted, expected) => {
      // Arrange
      doubles.settings.insertKeySetResult = inserted;

      // Act
      const result = await publish();

      // Assert
      expect(result).toEqual({ outcome: expected });
      expect(doubles.keys.insertBackup).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['conflict', 'unavailable'],
    ['failed', 'unavailable'],
  ] as const)(
    'traduit le résultat %s du dépôt de la sauvegarde en %s, sans relire la sauvegarde',
    async (backup, expected) => {
      // Arrange
      doubles.settings.insertBackupResult = backup;

      // Act
      const result = await publish();

      // Assert
      expect(result).toEqual({ outcome: expected });
      expect(doubles.verification.activeKeyBackupExists).not.toHaveBeenCalled();
    },
  );

  it.each([
    [true, 'published'],
    [false, 'bootstrap_closed'],
    [null, 'unavailable'],
  ] as const)(
    'dépôt de la sauvegarde refusé (42501) : la base tranche (existe = %s → %s)',
    async (exists, expected) => {
      // Arrange : 42501 = fenêtre close OU sauvegarde déposée entre-temps
      // par une requête parallèle (relecture 3c-1, N2).
      doubles.settings.insertBackupResult = 'refused';
      doubles.settings.backupExists = exists;

      // Act
      const result = await publish();

      // Assert
      expect(result).toEqual({ outcome: expected });
      expect(doubles.calls.slice(AUTHORIZE_CALLS.length)).toEqual([
        'keys.getStatus',
        'keys.insertKeySet',
        'keys.insertBackup',
        'verification.activeKeyBackupExists',
      ]);
      expect(doubles.verification.activeKeyBackupExists).toHaveBeenCalledExactlyOnceWith(
        TEST_SESSION.userId,
      );
    },
  );

  it('même jeu déjà publié sans sauvegarde : dépose seulement la sauvegarde', async () => {
    // Arrange
    doubles.settings.status = publishedStatus({
      // Copies : la comparaison porte sur les octets, pas sur l'objet.
      activeSigningPublicKey: SIGNING_KEY.slice(),
      activeEncryptionPublicKey: ENCRYPTION_KEY.slice(),
    });
    doubles.settings.backupExists = false;

    // Act
    const result = await publish();

    // Assert
    expect(result).toEqual({ outcome: 'published' });
    expect(doubles.calls.slice(AUTHORIZE_CALLS.length)).toEqual([
      'keys.getStatus',
      'verification.activeKeyBackupExists',
      'keys.insertBackup',
    ]);
    expect(doubles.verification.activeKeyBackupExists).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION.userId,
    );
  });

  it('même jeu déjà publié avec sa sauvegarde (vue par la base) : publié, sans aucune écriture', async () => {
    // Arrange
    doubles.settings.status = publishedStatus();
    doubles.settings.backupExists = true;

    // Act
    const result = await publish();

    // Assert
    expect(result).toEqual({ outcome: 'published' });
    expect(doubles.keys.insertKeySet).not.toHaveBeenCalled();
    expect(doubles.keys.insertBackup).not.toHaveBeenCalled();
  });

  it('même jeu : ignore la sauvegarde vue sous RLS, seule la base fait foi', async () => {
    // Arrange : la RLS dit « présente », la base dit « absente ».
    doubles.settings.status = publishedStatus({ backupStored: true });
    doubles.settings.backupExists = false;

    // Act
    const result = await publish();

    // Assert
    expect(result).toEqual({ outcome: 'published' });
    expect(doubles.keys.insertBackup).toHaveBeenCalledOnce();
  });

  it('même jeu, existence de la sauvegarde illisible : indisponible, sans écriture', async () => {
    // Arrange
    doubles.settings.status = publishedStatus();
    doubles.settings.backupExists = null;

    // Act
    const result = await publish();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.keys.insertKeySet).not.toHaveBeenCalled();
    expect(doubles.keys.insertBackup).not.toHaveBeenCalled();
  });

  it.each([
    ['clé de signature différente', { activeSigningPublicKey: OTHER_KEY }],
    ['clé de chiffrement différente', { activeEncryptionPublicKey: OTHER_KEY }],
    ['clé de chiffrement absente', { activeEncryptionPublicKey: null }],
    ['clé de signature tronquée', { activeSigningPublicKey: SIGNING_KEY.slice(0, 31) }],
    ['autre jeu avec sauvegarde', { activeSigningPublicKey: OTHER_KEY, backupStored: true }],
  ])(
    'AUTRE jeu déjà publié (%s) : key_set_exists sans aucune écriture',
    async (_label, override) => {
      // Arrange
      doubles.settings.status = publishedStatus(override);

      // Act
      const result = await publish();

      // Assert
      expect(result).toEqual({ outcome: 'key_set_exists' });
      expect(doubles.keys.insertKeySet).not.toHaveBeenCalled();
      expect(doubles.keys.insertBackup).not.toHaveBeenCalled();
      expect(doubles.verification.activeKeyBackupExists).not.toHaveBeenCalled();
    },
  );

  it('refuse (indisponible) si l’état des clés est illisible, sans écriture', async () => {
    // Arrange
    doubles.settings.status = null;

    // Act
    const result = await publish();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.keys.insertKeySet).not.toHaveBeenCalled();
    expect(doubles.keys.insertBackup).not.toHaveBeenCalled();
  });

  it('ne remet pas le compteur à zéro (seule la vérification réussie le fait)', async () => {
    // Act
    await publish();

    // Assert
    expect(doubles.calls.some((call) => call.startsWith('limiter.clear'))).toBe(false);
  });
});

describe('publishFirstKeySet : alerte d’un AUTRE jeu de clés (3c-2)', () => {
  /**
   * Publie le formulaire valide.
   *
   * @returns Le résultat.
   */
  function publish() {
    return publishFirstKeySet(doubles.dependencies, TEST_CONTEXT, VALID_PUBLICATION);
  }

  it('jeu différent déjà publié : signale key_set_conflict et prévient le titulaire, sans écriture', async () => {
    // Arrange
    doubles.settings.status = publishedStatus({ activeSigningPublicKey: OTHER_KEY });

    // Act
    const result = await publish();

    // Assert
    expect(result).toEqual({ outcome: 'key_set_exists' });
    expect(warnedEvents()).toEqual(['key_set_conflict']);
    expect(doubles.auth.sentMails).toEqual([{ to: TEST_EMAIL, notice: 'key_set_conflict' }]);
    expect(doubles.calls.slice(AUTHORIZE_CALLS.length)).toEqual([
      'keys.getStatus',
      'admin.getEmail',
      `limiter.consume security_email/identifier/account:${TEST_SESSION.userId}:key_set_conflict`,
      'mail key_set_conflict',
    ]);
    expect(doubles.auth.administration.getEmail).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION.userId,
    );
  });

  it('conflit d’unicité à l’insertion (course entre deux appareils) : même alerte', async () => {
    // Arrange
    doubles.settings.insertKeySetResult = 'conflict';

    // Act
    const result = await publish();

    // Assert
    expect(result).toEqual({ outcome: 'key_set_exists' });
    expect(warnedEvents()).toEqual(['key_set_conflict']);
    expect(doubles.auth.sentMails).toEqual([{ to: TEST_EMAIL, notice: 'key_set_conflict' }]);
    expect(doubles.calls.slice(AUTHORIZE_CALLS.length)).toEqual([
      'keys.getStatus',
      'keys.insertKeySet',
      'admin.getEmail',
      `limiter.consume security_email/identifier/account:${TEST_SESSION.userId}:key_set_conflict`,
      'mail key_set_conflict',
    ]);
    expect(doubles.keys.insertBackup).not.toHaveBeenCalled();
  });

  it('la ligne du journal technique ne contient que le niveau, le code et la date', async () => {
    // Arrange
    doubles.settings.status = publishedStatus({ activeEncryptionPublicKey: OTHER_KEY });

    // Act
    await publish();

    // Assert : ni compte, ni session, ni adresse, ni clé.
    const line = String(warnOutput.mock.calls[0]?.[0]);
    expect(Object.keys(JSON.parse(line) as object).sort()).toEqual(['at', 'event', 'level']);
    expect(line).not.toContain(TEST_SESSION.userId);
    expect(line).not.toContain(TEST_EMAIL);
  });

  it('plafond de l’alerte atteint : signale quand même au journal et refuse, sans email (ADR 0023, D1)', async () => {
    // Arrange
    doubles.settings.status = publishedStatus({ activeSigningPublicKey: OTHER_KEY });
    const alertSubject = `account:${TEST_SESSION.userId}:key_set_conflict`;
    doubles.auth.settings.locked.add(lockKey('security_email', 'identifier', alertSubject));

    // Act
    const result = await publish();

    // Assert : le refus et le signalement ne dépendent pas de l'alerte.
    expect(result).toEqual({ outcome: 'key_set_exists' });
    expect(warnedEvents()).toEqual(['key_set_conflict', 'security_mail_capped']);
    expect(doubles.calls.slice(AUTHORIZE_CALLS.length)).toEqual([
      'keys.getStatus',
      'admin.getEmail',
      `limiter.consume security_email/identifier/${alertSubject}`,
    ]);
    expect(doubles.auth.sentMails).toEqual([]);
    expect(doubles.keys.insertKeySet).not.toHaveBeenCalled();
  });

  it('adresse illisible : signale quand même et refuse, sans email, avec security_mail_unavailable (N4)', async () => {
    // Arrange
    doubles.settings.status = publishedStatus({ activeSigningPublicKey: OTHER_KEY });
    doubles.auth.settings.email = null;

    // Act
    const result = await publish();

    // Assert
    expect(result).toEqual({ outcome: 'key_set_exists' });
    expect(warnedEvents()).toEqual(['key_set_conflict', 'security_mail_unavailable']);
    for (const call of warnOutput.mock.calls) {
      expect(String(call[0])).not.toContain(TEST_SESSION.userId);
    }
    expect(doubles.auth.sentMails).toEqual([]);
  });

  it('échec de l’envoi de l’email : le refus reste key_set_exists (jamais bloquant)', async () => {
    // Arrange
    doubles.settings.insertKeySetResult = 'conflict';
    const send = vi.spyOn(doubles.dependencies.auth.mailer, 'send').mockResolvedValueOnce(false);

    // Act
    const result = await publish();

    // Assert
    expect(result).toEqual({ outcome: 'key_set_exists' });
    expect(send).toHaveBeenCalledOnce();
  });

  it.each<[string, () => void]>([
    ['publication nominale', () => undefined],
    [
      'même jeu déjà publié',
      () => {
        doubles.settings.status = publishedStatus();
        doubles.settings.backupExists = true;
      },
    ],
    [
      'fenêtre d’amorçage close',
      () => {
        doubles.settings.insertKeySetResult = 'refused';
      },
    ],
    [
      'panne de l’insertion',
      () => {
        doubles.settings.insertKeySetResult = 'failed';
      },
    ],
    [
      'entrée invalide',
      () => {
        doubles.settings.status = publishedStatus({ activeSigningPublicKey: OTHER_KEY });
      },
    ],
  ])('aucune alerte ni email dans le cas « %s »', async (label, arrange) => {
    // Arrange
    arrange();

    // Act
    await publishFirstKeySet(
      doubles.dependencies,
      TEST_CONTEXT,
      label === 'entrée invalide'
        ? { ...VALID_PUBLICATION, signingPublicKey: encoded(31) }
        : VALID_PUBLICATION,
    );

    // Assert
    expect(warnedEvents()).toEqual([]);
    expect(doubles.auth.sentMails).toEqual([]);
    expect(doubles.auth.administration.getEmail).not.toHaveBeenCalled();
  });

  it('jeu différent mais session refusée (MFA) : aucune alerte', async () => {
    // Arrange
    doubles.settings.status = publishedStatus({ activeSigningPublicKey: OTHER_KEY });
    doubles.auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];

    // Act
    const result = await publish();

    // Assert
    expect(result).toEqual({ outcome: 'mfa_required' });
    expect(warnedEvents()).toEqual([]);
    expect(doubles.auth.sentMails).toEqual([]);
  });
});

describe('requestDeviceChallenge', () => {
  /**
   * Demande un défi.
   *
   * @returns Le résultat.
   */
  function request() {
    return requestDeviceChallenge(doubles.dependencies, TEST_CONTEXT);
  }

  beforeEach(() => {
    doubles.settings.status = publishedStatus({ backupStored: true });
  });

  it('enregistre et renvoie un défi lié au compte et à la session DE LA SESSION', async () => {
    // Act
    const result = await request();

    // Assert
    expect(result).toEqual({
      outcome: 'issued',
      challenge: {
        userId: TEST_SESSION.userId,
        sessionId: TEST_SESSION.sessionId,
        challenge: ISSUED_CHALLENGE,
      },
    });
    expect(doubles.verification.issueChallenge).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION.userId,
      TEST_SESSION.sessionId,
      ISSUED_CHALLENGE,
    );
    expect(doubles.calls.slice(AUTHORIZE_CALLS.length)).toEqual([
      'keys.getStatus',
      'crypto.generateDeviceChallenge',
      'verification.issueChallenge',
    ]);
  });

  it('refuse sans clé publiée : rien à prouver, aucun défi tiré', async () => {
    // Arrange
    doubles.settings.status = NO_KEYS;

    // Act
    const result = await request();

    // Assert
    expect(result).toEqual({ outcome: 'no_keys' });
    expect(doubles.challengeCrypto.generateDeviceChallenge).not.toHaveBeenCalled();
    expect(doubles.verification.issueChallenge).not.toHaveBeenCalled();
  });

  it('refuse un appareil déjà vérifié, sans tirer de défi', async () => {
    // Arrange
    doubles.settings.status = publishedStatus({ deviceVerified: true });

    // Act
    const result = await request();

    // Assert
    expect(result).toEqual({ outcome: 'already_verified' });
    expect(doubles.verification.issueChallenge).not.toHaveBeenCalled();
  });

  it('ne renvoie pas un défi que la base n’a pas enregistré', async () => {
    // Arrange
    doubles.settings.issueResult = false;

    // Act + Assert
    await expect(request()).resolves.toEqual({ outcome: 'unavailable' });
  });

  it('refuse (indisponible) si l’état des clés est illisible', async () => {
    // Arrange
    doubles.settings.status = null;

    // Act
    const result = await request();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.verification.issueChallenge).not.toHaveBeenCalled();
  });
});

describe('completeDeviceVerification', () => {
  /**
   * Soumet la réponse donnée.
   *
   * @param response - Défi et signature (par défaut valides).
   * @returns Le résultat.
   */
  function complete(response: unknown = VALID_RESPONSE) {
    return completeDeviceVerification(doubles.dependencies, TEST_CONTEXT, response);
  }

  beforeEach(() => {
    doubles.settings.status = publishedStatus({ backupStored: true });
  });

  it('consomme le défi AVANT de vérifier la signature, puis marque l’appareil et efface le compteur du compte', async () => {
    // Act
    const result = await complete();

    // Assert
    expect(result).toEqual({ outcome: 'verified' });
    expect(doubles.calls.slice(AUTHORIZE_CALLS.length)).toEqual([
      'verification.consumeChallenge',
      'keys.getStatus',
      'crypto.verifyDeviceChallenge',
      'verification.markDeviceVerified',
      `limiter.clear device_verification/account:${TEST_SESSION.userId}`,
    ]);
    expect(doubles.verification.consumeChallenge).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION.userId,
      TEST_SESSION.sessionId,
      ISSUED_CHALLENGE,
    );
    expect(doubles.verification.markDeviceVerified).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION.userId,
      TEST_SESSION.sessionId,
    );
  });

  it('vérifie la signature avec le compte et la session de la session, et la clé publique ACTIVE', async () => {
    // Arrange : clé active distincte de toute valeur soumise par le client.
    doubles.settings.status = publishedStatus({ activeSigningPublicKey: OTHER_KEY });

    // Act
    await complete();

    // Assert
    expect(doubles.challengeCrypto.verifyDeviceChallenge).toHaveBeenCalledExactlyOnceWith(
      {
        userId: TEST_SESSION.userId,
        sessionId: TEST_SESSION.sessionId,
        challenge: ISSUED_CHALLENGE,
      },
      SIGNATURE,
      OTHER_KEY,
    );
  });

  it.each([
    ['signature de 63 octets', { signature: encoded(63) }],
    ['défi de 31 octets', { challenge: encoded(31) }],
    ['session fournie par le client', { sessionId: '0190f0f0-0000-7000-8000-0000000000bb' }],
    ['compte fourni par le client', { userId: '0190f0f0-0000-7000-8000-000000000002' }],
  ])('refuse une entrée invalide (%s) sans consommer de défi', async (_label, override) => {
    // Act
    const result = await complete({ ...VALID_RESPONSE, ...override });

    // Assert
    expect(result).toEqual({ outcome: 'invalid_input' });
    expect(touchedKeys()).toBe(false);
  });

  it('défi inconnu, déjà servi ou expiré : expired, sans vérifier la signature', async () => {
    // Arrange
    doubles.settings.consumeResult = 'invalid';

    // Act
    const result = await complete();

    // Assert
    expect(result).toEqual({ outcome: 'expired' });
    expect(doubles.challengeCrypto.verifyDeviceChallenge).not.toHaveBeenCalled();
    expect(doubles.verification.markDeviceVerified).not.toHaveBeenCalled();
  });

  it('panne de la consommation : indisponible, sans vérifier la signature', async () => {
    // Arrange
    doubles.settings.consumeResult = 'failed';

    // Act
    const result = await complete();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.challengeCrypto.verifyDeviceChallenge).not.toHaveBeenCalled();
    expect(doubles.verification.markDeviceVerified).not.toHaveBeenCalled();
  });

  it('signature fausse : rejected, appareil non marqué, compteur conservé', async () => {
    // Arrange
    doubles.settings.signatureValid = false;

    // Act
    const result = await complete();

    // Assert
    expect(result).toEqual({ outcome: 'rejected' });
    expect(doubles.verification.markDeviceVerified).not.toHaveBeenCalled();
    expect(doubles.calls.some((call) => call.startsWith('limiter.clear'))).toBe(false);
  });

  it('sans clé active : no_keys, sans vérifier ni marquer', async () => {
    // Arrange
    doubles.settings.status = NO_KEYS;

    // Act
    const result = await complete();

    // Assert
    expect(result).toEqual({ outcome: 'no_keys' });
    expect(doubles.challengeCrypto.verifyDeviceChallenge).not.toHaveBeenCalled();
    expect(doubles.verification.markDeviceVerified).not.toHaveBeenCalled();
  });

  it('état des clés illisible : indisponible, sans marquer', async () => {
    // Arrange
    doubles.settings.status = null;

    // Act
    const result = await complete();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.verification.markDeviceVerified).not.toHaveBeenCalled();
  });

  it('marquage refusé ou en panne : indisponible, compteur conservé', async () => {
    // Arrange
    doubles.settings.markResult = false;

    // Act
    const result = await complete();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.calls.some((call) => call.startsWith('limiter.clear'))).toBe(false);
  });

  it('reste vérifié si l’effacement du compteur échoue (AttemptLimiterError)', async () => {
    // Arrange
    doubles.auth.settings.limiterFailsOn = 'clear';

    // Act
    const result = await complete();

    // Assert
    expect(result).toEqual({ outcome: 'verified' });
    expect(doubles.verification.markDeviceVerified).toHaveBeenCalledOnce();
  });
});
