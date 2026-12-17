/**
 * Tests des cas d'usage de l'ajout d'un appareil par QR code (ADR 0047, PR B),
 * avec des doublures des ports (aucun réseau, aucune base, aucune crypto).
 *
 * Règles protégées :
 * - contrôles communs, dans cet ordre, AVANT tout appel à la base : session
 *   vérifiée, étape MFA, compteur par IP ; compteur épuisé : `throttled` ;
 *   compteur en panne (`AttemptLimiterError`) : refus fermé `unavailable` ;
 *   toute autre erreur : propagée, jamais avalée ;
 * - un seul compteur par IP, le BON pour chaque opération (règle 13) :
 *   `device_transfer` pour l'ouverture et la jonction, `device_transfer_poll`
 *   pour l'interrogation, le dépôt et l'annulation, `key_backup_delivery`
 *   (commun avec la phrase et la passkey) pour la relève ; jamais de
 *   compteur par compte côté web (tenu en base) ;
 * - le compte et la session transmis à la base sont ceux de la SESSION,
 *   jamais une donnée du client ;
 * - ouverture : aucun jeu publié → `no_keys` ; appareil déjà vérifié (état
 *   lu, ou refus 42501 de la base) → `already_verified`, sans appel à la base
 *   dans le premier cas ;
 * - jonction : appareil non vérifié → `not_verified` ; QR périmé, d'un autre
 *   compte ou déjà utilisé → `not_found` (indistincts) ;
 * - dépôt : la clé de signature fournie doit être celle du jeu ACTIF ; sinon
 *   (ou sans jeu actif) `stale_keys` SANS appel à la base ; l'identifiant du
 *   jeu transmis est celui lu en base ;
 * - relève : aucune clé → `no_keys`, appareil déjà vérifié →
 *   `already_verified`, sans appel à la base ; email
 *   `device_transfer_delivered` APRÈS une remise réussie et seulement dans
 *   ce cas, jamais plafonné, jamais bloquant ; clés publiques rendues = jeu
 *   ACTIF lu côté serveur ; budget épuisé → `throttled` ;
 * - annulation : toujours `cancelled` (pas d'énumération), sauf panne.
 * L'ordre « codes confirmés avant la relève » (B1) est imposé par l'interface
 * et prouvé par l'e2e : il n'est pas vérifiable ici.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  KNOWN_FACTOR_ID,
  lockKey,
  TEST_CONTEXT,
  TEST_EMAIL,
  TEST_SESSION,
} from '../../auth/application/test-doubles';
import type { AttemptAction } from '../../../server/security/attempt-limiter';
import {
  ACTIVE_KEY_ID,
  createTransferDoubles,
  ENVELOPE,
  EXPIRES_AT,
  SOURCE_PUBLIC_KEY,
  TARGET_PUBLIC_KEY,
  TRANSFER_ID,
  type TransferDoubles,
} from './device-transfer-doubles';
import {
  cancelDeviceTransfer,
  deliverDeviceTransfer,
  joinDeviceTransfer,
  pollDeviceTransfer,
  sealDeviceTransfer,
  startDeviceTransfer,
} from './device-transfers';
import {
  createKeyDoubles,
  ENCRYPTION_KEY,
  NO_KEYS,
  OTHER_KEY,
  publishedStatus,
  SIGNING_KEY,
  type KeyDoubles,
} from './test-doubles';

let doubles: KeyDoubles;
let transferDoubles: TransferDoubles;

beforeEach(() => {
  doubles = createKeyDoubles();
  transferDoubles = createTransferDoubles(doubles);
  // Journal technique (security_mail_unavailable…) capturé, jamais affiché.
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * Contrôles attendus avant l'appel à la base, pour un compteur donné.
 *
 * @param counter - Compteur par IP de l'opération.
 * @returns Les lignes attendues du journal, dans l'ordre.
 */
function authorizeCalls(counter: AttemptAction): string[] {
  return [
    'auth.getVerifiedSession',
    'auth.listTotpFactors',
    `limiter.consume ${counter}/ip/ip:${TEST_CONTEXT.clientIp}`,
  ];
}

/**
 * Indique si le magasin des transferts a été appelé.
 *
 * @returns `true` si la base a été sollicitée.
 */
function touchedTransfers(): boolean {
  return doubles.calls.some((call) => call.startsWith('transfers.'));
}

/**
 * Indique si l'adresse a été lue ou un email envoyé.
 *
 * @returns `true` si le titulaire a été contacté.
 */
function contactedHolder(): boolean {
  return doubles.calls.some((call) => call === 'admin.getEmail' || call.startsWith('mail '));
}

/** Description d'un cas d'usage pour les refus communs. */
interface UseCase {
  readonly name: string;
  readonly counter: AttemptAction;
  /** Prépare le cas nominal (état des clés attendu). */
  readonly arrange: () => void;
  readonly run: () => Promise<{ outcome: string }>;
  /** Issue nominale. */
  readonly success: string;
}

const USE_CASES: readonly UseCase[] = [
  {
    name: 'startDeviceTransfer',
    counter: 'device_transfer',
    arrange: () => {
      doubles.settings.status = publishedStatus();
    },
    run: () => startDeviceTransfer(transferDoubles.dependencies, TEST_CONTEXT, TARGET_PUBLIC_KEY),
    success: 'started',
  },
  {
    name: 'joinDeviceTransfer',
    counter: 'device_transfer',
    arrange: () => undefined,
    run: () =>
      joinDeviceTransfer(transferDoubles.dependencies, TEST_CONTEXT, {
        transferId: TRANSFER_ID,
        targetPublicKey: TARGET_PUBLIC_KEY,
        sourcePublicKey: SOURCE_PUBLIC_KEY,
      }),
    success: 'joined',
  },
  {
    name: 'pollDeviceTransfer',
    counter: 'device_transfer_poll',
    arrange: () => undefined,
    run: () => pollDeviceTransfer(transferDoubles.dependencies, TEST_CONTEXT, TRANSFER_ID),
    success: 'pending',
  },
  {
    name: 'sealDeviceTransfer',
    counter: 'device_transfer_poll',
    arrange: () => undefined,
    run: () =>
      sealDeviceTransfer(transferDoubles.dependencies, TEST_CONTEXT, {
        transferId: TRANSFER_ID,
        envelope: ENVELOPE,
        signingPublicKey: SIGNING_KEY,
      }),
    success: 'sealed',
  },
  {
    name: 'deliverDeviceTransfer',
    counter: 'key_backup_delivery',
    arrange: () => {
      doubles.settings.status = publishedStatus();
    },
    run: () => deliverDeviceTransfer(transferDoubles.dependencies, TEST_CONTEXT, TRANSFER_ID),
    success: 'delivered',
  },
  {
    name: 'cancelDeviceTransfer',
    counter: 'device_transfer_poll',
    arrange: () => undefined,
    run: () => cancelDeviceTransfer(transferDoubles.dependencies, TEST_CONTEXT, TRANSFER_ID),
    success: 'cancelled',
  },
];

/** Tous les compteurs par IP des transferts (pour vérifier leur séparation). */
const TRANSFER_COUNTERS: readonly AttemptAction[] = [
  'device_transfer',
  'device_transfer_poll',
  'key_backup_delivery',
];

describe.each(USE_CASES)('$name : contrôles communs', (useCase) => {
  beforeEach(() => {
    useCase.arrange();
  });

  it('aboutit dans le cas nominal', async () => {
    // Act
    const result = await useCase.run();

    // Assert
    expect(result.outcome).toBe(useCase.success);
  });

  it('refuse sans session, sans rien compter ni appeler la base', async () => {
    // Arrange
    doubles.auth.settings.currentSession = null;

    // Act
    const result = await useCase.run();

    // Assert
    expect(result).toEqual({ outcome: 'not_signed_in' });
    expect(doubles.calls).toEqual(['auth.getVerifiedSession']);
  });

  it('exige l’étape MFA d’une session aal1 dont le compte a un facteur connu, avant tout comptage', async () => {
    // Arrange
    doubles.auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];

    // Act
    const result = await useCase.run();

    // Assert
    expect(result).toEqual({ outcome: 'mfa_required' });
    expect(doubles.calls.some((call) => call.startsWith('limiter.'))).toBe(false);
    expect(doubles.keys.getStatus).not.toHaveBeenCalled();
    expect(touchedTransfers()).toBe(false);
  });

  it('laisse passer une session aal2 avec un facteur connu', async () => {
    // Arrange
    doubles.auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];
    doubles.auth.settings.currentSession = { ...TEST_SESSION, assuranceLevel: 'aal2' };

    // Act
    const result = await useCase.run();

    // Assert
    expect(result.outcome).toBe(useCase.success);
  });

  it('refuse (indisponible) si l’état MFA est illisible, sans comptage', async () => {
    // Arrange
    doubles.auth.settings.totpFactors = null;

    // Act
    const result = await useCase.run();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.calls.some((call) => call.startsWith('limiter.'))).toBe(false);
    expect(touchedTransfers()).toBe(false);
  });

  it(`refuse (throttled) une IP dont le compteur est épuisé, sans lire les clés ni appeler la base`, async () => {
    // Arrange
    doubles.auth.settings.locked.add(lockKey(useCase.counter, 'ip', `ip:${TEST_CONTEXT.clientIp}`));

    // Act
    const result = await useCase.run();

    // Assert
    expect(result).toEqual({ outcome: 'throttled' });
    expect(doubles.calls).toEqual(authorizeCalls(useCase.counter));
  });

  it('refuse (fermé) si le compteur est en panne, sans lire les clés ni appeler la base', async () => {
    // Arrange
    doubles.auth.settings.limiterFailsOn = 'consume';

    // Act
    const result = await useCase.run();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.keys.getStatus).not.toHaveBeenCalled();
    expect(touchedTransfers()).toBe(false);
    expect(contactedHolder()).toBe(false);
  });

  it('propage une erreur inattendue du compteur (autre qu’une panne déclarée)', async () => {
    // Arrange
    vi.spyOn(doubles.auth.dependencies.limiter, 'consume').mockRejectedValueOnce(
      new Error('inattendue'),
    );

    // Act + Assert
    await expect(useCase.run()).rejects.toThrow('inattendue');
    expect(touchedTransfers()).toBe(false);
  });

  it(`ne compte que ${useCase.counter} par IP, jamais par compte ni avec un autre compteur`, async () => {
    // Act
    await useCase.run();

    // Assert
    expect(doubles.calls.filter((call) => call.startsWith('limiter.'))).toEqual([
      `limiter.consume ${useCase.counter}/ip/ip:${TEST_CONTEXT.clientIp}`,
    ]);
  });

  it('n’est pas freinée par les AUTRES compteurs des transferts épuisés (compteurs distincts)', async () => {
    // Arrange
    for (const other of TRANSFER_COUNTERS.filter((counter) => counter !== useCase.counter)) {
      doubles.auth.settings.locked.add(lockKey(other, 'ip', `ip:${TEST_CONTEXT.clientIp}`));
    }

    // Act
    const result = await useCase.run();

    // Assert
    expect(result.outcome).toBe(useCase.success);
  });
});

describe('startDeviceTransfer', () => {
  /**
   * Ouvre un transfert avec la clé éphémère de test.
   *
   * @returns L'issue.
   */
  function start() {
    return startDeviceTransfer(transferDoubles.dependencies, TEST_CONTEXT, TARGET_PUBLIC_KEY);
  }

  beforeEach(() => {
    // Nouvel appareil : jeu publié, appareil de la session non vérifié.
    doubles.settings.status = publishedStatus();
  });

  it('contrôle, lit l’état PUIS ouvre le transfert pour le compte et la session de la SESSION', async () => {
    // Act
    const result = await start();

    // Assert
    expect(result).toEqual({ outcome: 'started', transferId: TRANSFER_ID, expiresAt: EXPIRES_AT });
    expect(doubles.calls).toEqual([
      ...authorizeCalls('device_transfer'),
      'keys.getStatus',
      'transfers.start',
    ]);
    expect(doubles.keys.getStatus).toHaveBeenCalledExactlyOnceWith(TEST_SESSION);
    expect(transferDoubles.transfers.start).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION.userId,
      TEST_SESSION.sessionId,
      TARGET_PUBLIC_KEY,
    );
  });

  it('refuse (no_keys) un compte sans jeu publié, sans appeler la base', async () => {
    // Arrange
    doubles.settings.status = NO_KEYS;

    // Act
    const result = await start();

    // Assert
    expect(result).toEqual({ outcome: 'no_keys' });
    expect(touchedTransfers()).toBe(false);
  });

  it('refuse (already_verified) un appareil déjà vérifié, sans appeler la base', async () => {
    // Arrange
    doubles.settings.status = publishedStatus({ deviceVerified: true });

    // Act
    const result = await start();

    // Assert
    expect(result).toEqual({ outcome: 'already_verified' });
    expect(touchedTransfers()).toBe(false);
  });

  it('refuse (indisponible) si l’état des clés est illisible, sans appeler la base', async () => {
    // Arrange
    doubles.settings.status = null;

    // Act
    const result = await start();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(touchedTransfers()).toBe(false);
  });

  it.each([
    [{ status: 'forbidden' } as const, 'already_verified'],
    [{ status: 'throttled' } as const, 'throttled'],
    [{ status: 'failed' } as const, 'unavailable'],
  ])('traduit la réponse %j de la base en %s', async (started, expected) => {
    // Arrange
    transferDoubles.settings.startResult = started;

    // Act
    const result = await start();

    // Assert
    expect(result).toEqual({ outcome: expected });
  });

  it('propage une erreur inattendue de la base', async () => {
    // Arrange
    transferDoubles.transfers.start.mockRejectedValueOnce(new Error('inattendue'));

    // Act + Assert
    await expect(start()).rejects.toThrow('inattendue');
  });
});

describe('joinDeviceTransfer', () => {
  /**
   * Rejoint le transfert de test.
   *
   * @returns L'issue.
   */
  function join() {
    return joinDeviceTransfer(transferDoubles.dependencies, TEST_CONTEXT, {
      transferId: TRANSFER_ID,
      targetPublicKey: TARGET_PUBLIC_KEY,
      sourcePublicKey: SOURCE_PUBLIC_KEY,
    });
  }

  it('rejoint pour le compte et la session de la SESSION et rend l’appareil à confirmer', async () => {
    // Act
    const result = await join();

    // Assert
    expect(result).toEqual({
      outcome: 'joined',
      deviceName: 'Firefox sur Linux',
      devicePlatform: 'web',
      deviceCreatedAt: '2026-12-17T09:59:00.000Z',
      expiresAt: EXPIRES_AT,
    });
    expect(doubles.calls).toEqual([...authorizeCalls('device_transfer'), 'transfers.join']);
    expect(transferDoubles.transfers.join).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION.userId,
      TEST_SESSION.sessionId,
      TRANSFER_ID,
      TARGET_PUBLIC_KEY,
      SOURCE_PUBLIC_KEY,
    );
  });

  it.each([
    [{ status: 'forbidden' } as const, 'not_verified'],
    [{ status: 'not_found' } as const, 'not_found'],
    [{ status: 'throttled' } as const, 'throttled'],
    [{ status: 'failed' } as const, 'unavailable'],
  ])('traduit la réponse %j de la base en %s', async (joined, expected) => {
    // Arrange
    transferDoubles.settings.joinResult = joined;

    // Act
    const result = await join();

    // Assert
    expect(result).toEqual({ outcome: expected });
  });

  it('propage une erreur inattendue de la base', async () => {
    // Arrange
    transferDoubles.transfers.join.mockRejectedValueOnce(new Error('inattendue'));

    // Act + Assert
    await expect(join()).rejects.toThrow('inattendue');
  });
});

describe('pollDeviceTransfer', () => {
  /**
   * Interroge le transfert de test.
   *
   * @returns L'issue.
   */
  function poll() {
    return pollDeviceTransfer(transferDoubles.dependencies, TEST_CONTEXT, TRANSFER_ID);
  }

  it('interroge pour le compte et la session de la SESSION, sans lire l’état des clés', async () => {
    // Act
    const result = await poll();

    // Assert
    expect(result).toEqual({ outcome: 'pending', sourcePublicKey: null, sealed: false });
    expect(doubles.calls).toEqual([...authorizeCalls('device_transfer_poll'), 'transfers.poll']);
    expect(transferDoubles.transfers.poll).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION.userId,
      TEST_SESSION.sessionId,
      TRANSFER_ID,
    );
  });

  it('rend la clé de la source et l’état du dépôt une fois le transfert rejoint et scellé', async () => {
    // Arrange
    transferDoubles.settings.pollResult = {
      status: 'pending',
      sourcePublicKey: SOURCE_PUBLIC_KEY,
      sealed: true,
    };

    // Act
    const result = await poll();

    // Assert
    expect(result).toEqual({
      outcome: 'pending',
      sourcePublicKey: SOURCE_PUBLIC_KEY,
      sealed: true,
    });
  });

  it.each([
    [{ status: 'not_found' } as const, 'not_found'],
    [{ status: 'failed' } as const, 'unavailable'],
  ])('traduit la réponse %j de la base en %s', async (polled, expected) => {
    // Arrange
    transferDoubles.settings.pollResult = polled;

    // Act
    const result = await poll();

    // Assert
    expect(result).toEqual({ outcome: expected });
  });
});

describe('sealDeviceTransfer', () => {
  /**
   * Dépose l'enveloppe de test.
   *
   * @param signingPublicKey - Clé de signature du jeu chiffré (par défaut, l'active).
   * @returns L'issue.
   */
  function seal(signingPublicKey: Uint8Array = SIGNING_KEY) {
    return sealDeviceTransfer(transferDoubles.dependencies, TEST_CONTEXT, {
      transferId: TRANSFER_ID,
      envelope: ENVELOPE,
      signingPublicKey,
    });
  }

  it('lit le jeu actif PUIS dépose avec l’identifiant du jeu lu en base, pour la SESSION', async () => {
    // Act
    const result = await seal();

    // Assert
    expect(result).toEqual({ outcome: 'sealed' });
    expect(doubles.calls).toEqual([
      ...authorizeCalls('device_transfer_poll'),
      'transfers.activeKeySet',
      'transfers.seal',
    ]);
    expect(transferDoubles.transfers.activeKeySet).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION.userId,
    );
    expect(transferDoubles.transfers.seal).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION.userId,
      TEST_SESSION.sessionId,
      TRANSFER_ID,
      ENVELOPE,
      ACTIVE_KEY_ID,
    );
  });

  it.each([
    ['une clé d’un AUTRE jeu', OTHER_KEY],
    ['une clé plus longue qui commence comme l’active', new Uint8Array(33).fill(2)],
    ['une clé plus courte qui commence comme l’active', new Uint8Array(31).fill(2)],
    [
      'une clé qui ne diffère que du dernier octet',
      Uint8Array.from([...SIGNING_KEY.slice(0, 31), 3]),
    ],
  ])('refuse (stale_keys) %s, sans appeler le dépôt', async (_label, key) => {
    // Act
    const result = await seal(key);

    // Assert
    expect(result).toEqual({ outcome: 'stale_keys' });
    expect(transferDoubles.transfers.seal).not.toHaveBeenCalled();
  });

  it('refuse (stale_keys) s’il n’y a aucun jeu actif, sans appeler le dépôt', async () => {
    // Arrange
    transferDoubles.settings.activeKeySet = null;

    // Act
    const result = await seal();

    // Assert
    expect(result).toEqual({ outcome: 'stale_keys' });
    expect(transferDoubles.transfers.seal).not.toHaveBeenCalled();
  });

  it('refuse (indisponible) si le jeu actif est illisible, sans appeler le dépôt', async () => {
    // Arrange
    transferDoubles.settings.activeKeySet = 'failed';

    // Act
    const result = await seal();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(transferDoubles.transfers.seal).not.toHaveBeenCalled();
  });

  it.each([
    ['forbidden', 'not_verified'],
    ['not_found', 'not_found'],
    ['stale_keys', 'stale_keys'],
    ['failed', 'unavailable'],
  ] as const)('traduit la réponse %j de la base en %s', async (sealed, expected) => {
    // Arrange
    transferDoubles.settings.sealResult = sealed;

    // Act
    const result = await seal();

    // Assert
    expect(result).toEqual({ outcome: expected });
  });
});

describe('deliverDeviceTransfer', () => {
  /**
   * Relève l'enveloppe du transfert de test.
   *
   * @returns L'issue.
   */
  function deliver() {
    return deliverDeviceTransfer(transferDoubles.dependencies, TEST_CONTEXT, TRANSFER_ID);
  }

  beforeEach(() => {
    // Nouvel appareil : jeu publié, appareil de la session non vérifié.
    doubles.settings.status = publishedStatus();
  });

  it('contrôle, lit l’état, relève PUIS prévient le titulaire, dans cet ordre', async () => {
    // Act
    const result = await deliver();

    // Assert
    expect(result).toEqual({
      outcome: 'delivered',
      envelope: ENVELOPE,
      signingPublicKey: SIGNING_KEY,
      encryptionPublicKey: ENCRYPTION_KEY,
    });
    expect(doubles.calls).toEqual([
      ...authorizeCalls('key_backup_delivery'),
      'keys.getStatus',
      'transfers.deliver',
      'admin.getEmail',
      'mail device_transfer_delivered',
    ]);
    expect(doubles.auth.sentMails).toEqual([
      { to: TEST_EMAIL, notice: 'device_transfer_delivered' },
    ]);
  });

  it('relève pour le compte et la session de la SESSION', async () => {
    // Act
    await deliver();

    // Assert
    expect(doubles.keys.getStatus).toHaveBeenCalledExactlyOnceWith(TEST_SESSION);
    expect(transferDoubles.transfers.deliver).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION.userId,
      TEST_SESSION.sessionId,
      TRANSFER_ID,
    );
  });

  it('rend les clés publiques du jeu ACTIF lu côté serveur (contrôle après ouverture)', async () => {
    // Arrange : le jeu actif a d'autres clés que les constantes du test.
    const activeSigning = new Uint8Array(32).fill(0x31);
    const activeEncryption = new Uint8Array(32).fill(0x32);
    doubles.settings.status = publishedStatus({
      activeSigningPublicKey: activeSigning,
      activeEncryptionPublicKey: activeEncryption,
    });

    // Act
    const result = await deliver();

    // Assert
    expect(result).toEqual({
      outcome: 'delivered',
      envelope: ENVELOPE,
      signingPublicKey: activeSigning,
      encryptionPublicKey: activeEncryption,
    });
  });

  it('l’alerte n’est jamais plafonnée : email même compteur security_email verrouillé', async () => {
    // Arrange
    doubles.auth.settings.locked.add(
      lockKey(
        'security_email',
        'identifier',
        `account:${TEST_SESSION.userId}:device_transfer_delivered`,
      ),
    );

    // Act
    const result = await deliver();

    // Assert
    expect(result.outcome).toBe('delivered');
    expect(doubles.auth.sentMails).toHaveLength(1);
    expect(doubles.calls.some((call) => call.includes('security_email'))).toBe(false);
  });

  it('remet l’enveloppe même si l’email n’a pas pu partir (jamais bloquant)', async () => {
    // Arrange
    vi.spyOn(doubles.dependencies.auth.mailer, 'send').mockResolvedValueOnce(false);

    // Act
    const result = await deliver();

    // Assert
    expect(result.outcome).toBe('delivered');
  });

  it.each([
    [{ status: 'not_found' } as const, 'not_found'],
    [{ status: 'limit_reached' } as const, 'throttled'],
    [{ status: 'stale_keys' } as const, 'stale_keys'],
    [{ status: 'failed' } as const, 'unavailable'],
  ])(
    'traduit la réponse %j en %s, sans lire l’adresse ni envoyer d’email',
    async (delivered, expected) => {
      // Arrange
      transferDoubles.settings.deliverResult = delivered;

      // Act
      const result = await deliver();

      // Assert
      expect(result).toEqual({ outcome: expected });
      expect(contactedHolder()).toBe(false);
      expect(doubles.calls.at(-1)).toBe('transfers.deliver');
    },
  );

  it.each([
    ['aucune clé publiée', NO_KEYS],
    ['clé de chiffrement absente', publishedStatus({ activeEncryptionPublicKey: null })],
    ['clé de signature absente', publishedStatus({ activeSigningPublicKey: null })],
  ])('refuse (no_keys) : %s, sans appeler la base ni prévenir', async (_label, status) => {
    // Arrange
    doubles.settings.status = status;

    // Act
    const result = await deliver();

    // Assert
    expect(result).toEqual({ outcome: 'no_keys' });
    expect(touchedTransfers()).toBe(false);
    expect(contactedHolder()).toBe(false);
  });

  it('refuse (already_verified) un appareil déjà vérifié, sans appeler la base ni prévenir', async () => {
    // Arrange
    doubles.settings.status = publishedStatus({ deviceVerified: true });

    // Act
    const result = await deliver();

    // Assert
    expect(result).toEqual({ outcome: 'already_verified' });
    expect(touchedTransfers()).toBe(false);
    expect(contactedHolder()).toBe(false);
  });

  it('refuse (indisponible) si l’état des clés est illisible, sans appeler la base ni prévenir', async () => {
    // Arrange
    doubles.settings.status = null;

    // Act
    const result = await deliver();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(touchedTransfers()).toBe(false);
    expect(contactedHolder()).toBe(false);
  });

  it('propage une erreur inattendue de la relève, sans prévenir', async () => {
    // Arrange
    transferDoubles.transfers.deliver.mockRejectedValueOnce(new Error('inattendue'));

    // Act + Assert
    await expect(deliver()).rejects.toThrow('inattendue');
    expect(contactedHolder()).toBe(false);
  });
});

describe('cancelDeviceTransfer', () => {
  /**
   * Annule le transfert de test.
   *
   * @returns L'issue.
   */
  function cancel() {
    return cancelDeviceTransfer(transferDoubles.dependencies, TEST_CONTEXT, TRANSFER_ID);
  }

  it('annule pour le compte et la session de la SESSION', async () => {
    // Act
    const result = await cancel();

    // Assert
    expect(result).toEqual({ outcome: 'cancelled' });
    expect(doubles.calls).toEqual([...authorizeCalls('device_transfer_poll'), 'transfers.cancel']);
    expect(transferDoubles.transfers.cancel).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION.userId,
      TEST_SESSION.sessionId,
      TRANSFER_ID,
    );
  });

  it('rend la même issue « cancelled » qu’il y ait eu un transfert ou non (pas d’énumération)', async () => {
    // Arrange
    transferDoubles.settings.cancelResult = true;
    const withTransfer = await cancel();
    transferDoubles.settings.cancelResult = false;

    // Act
    const withoutTransfer = await cancel();

    // Assert
    expect(withoutTransfer).toEqual(withTransfer);
    expect(withoutTransfer).toEqual({ outcome: 'cancelled' });
  });

  it('refuse (indisponible) si la base est en panne', async () => {
    // Arrange
    transferDoubles.settings.cancelResult = 'failed';

    // Act
    const result = await cancel();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
  });
});
