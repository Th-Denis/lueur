/**
 * Tests des actions serveur de l'ajout d'un appareil par QR code (ADR 0047,
 * PR B), avec les cas d'usage et la composition remplacés (aucune base,
 * aucun cookie).
 *
 * Règles protégées :
 * - point d'entrée public : toute entrée est revalidée par Zod (règle 13) ;
 *   une entrée invalide est refusée (`invalid`) AVANT d'assembler les
 *   dépendances, de lire la requête ou d'appeler un cas d'usage ;
 * - aucun champ du client ne désigne le compte ou la session (schémas
 *   stricts : `userId`, `sessionId` et tout champ inconnu refusés) ;
 * - résultats fermés : seuls les champs prévus sont renvoyés (jamais un
 *   champ en trop ajouté par le cas d'usage), octets encodés en base64url ;
 *   chaque refus du cas d'usage est rendu tel quel, sans donnée.
 * Les refus sans session, l'ordre « codes confirmés avant la relève » et le
 * parcours complet sont vérifiés de bout en bout (Playwright).
 */
import { bytesToBase64Url } from '@lueur/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createDeviceTransferDependencies: vi.fn(),
  readRequestContext: vi.fn(),
  startDeviceTransfer: vi.fn(),
  joinDeviceTransfer: vi.fn(),
  pollDeviceTransfer: vi.fn(),
  sealDeviceTransfer: vi.fn(),
  deliverDeviceTransfer: vi.fn(),
  cancelDeviceTransfer: vi.fn(),
}));

vi.mock('./composition', () => ({
  createDeviceTransferDependencies: mocks.createDeviceTransferDependencies,
}));
vi.mock('../../auth/interface/composition', () => ({
  readRequestContext: mocks.readRequestContext,
}));
vi.mock('../application/device-transfers', () => ({
  startDeviceTransfer: mocks.startDeviceTransfer,
  joinDeviceTransfer: mocks.joinDeviceTransfer,
  pollDeviceTransfer: mocks.pollDeviceTransfer,
  sealDeviceTransfer: mocks.sealDeviceTransfer,
  deliverDeviceTransfer: mocks.deliverDeviceTransfer,
  cancelDeviceTransfer: mocks.cancelDeviceTransfer,
}));

const {
  cancelDeviceTransferAction,
  deliverDeviceTransferAction,
  joinDeviceTransferAction,
  pollDeviceTransferAction,
  sealDeviceTransferAction,
  startDeviceTransferAction,
} = await import('./device-transfer-actions');

/** Transfert de test (UUID v7). */
const TRANSFER_ID = '0190f0f0-0000-7000-8000-0000000000d1';
/** Échéance renvoyée par le faux cas d'usage. */
const EXPIRES_AT = '2026-12-17T10:05:00.000Z';
/** Octets distincts par champ, pour repérer toute inversion. */
const TARGET_KEY = new Uint8Array(32).fill(0x21);
const SOURCE_KEY = new Uint8Array(32).fill(0x22);
const SIGNING_KEY = new Uint8Array(32).fill(0x02);
const ENCRYPTION_KEY = new Uint8Array(32).fill(0x01);
const ENVELOPE = new Uint8Array(169).fill(0xab);
/** Dépendances factices (opaques pour l'action). */
const DEPENDENCIES = { marker: 'dependencies' };
/** Contexte factice. */
const CONTEXT = { clientIp: '203.0.113.7' };

/** Entrées valides (tailles exactes). */
const START_INPUT = { targetPublicKey: bytesToBase64Url(TARGET_KEY) };
const JOIN_INPUT = {
  transferId: TRANSFER_ID,
  targetPublicKey: bytesToBase64Url(TARGET_KEY),
  sourcePublicKey: bytesToBase64Url(SOURCE_KEY),
};
const REF_INPUT = { transferId: TRANSFER_ID };
const SEAL_INPUT = {
  transferId: TRANSFER_ID,
  envelope: bytesToBase64Url(ENVELOPE),
  signingPublicKey: bytesToBase64Url(SIGNING_KEY),
};

/** Champs que le client ne doit jamais pouvoir imposer. */
const FORBIDDEN_EXTRAS: readonly (readonly [string, Record<string, unknown>])[] = [
  ['compte imposé par le client', { userId: '0190f0f0-0000-7000-8000-000000000002' }],
  ['session imposée par le client', { sessionId: '0190f0f0-0000-7000-8000-0000000000aa' }],
  ['champ inconnu', { extra: true }],
];

/** Identifiants de transfert invalides. */
const INVALID_TRANSFER_IDS: readonly (readonly [string, unknown])[] = [
  ['identifiant vide', ''],
  ['identifiant non UUID', 'pas-un-uuid'],
  ['identifiant non textuel', 42],
  ['identifiant avec injection', `${TRANSFER_ID}' or '1'='1`],
];

beforeEach(() => {
  mocks.createDeviceTransferDependencies.mockResolvedValue(DEPENDENCIES);
  mocks.readRequestContext.mockResolvedValue(CONTEXT);
  mocks.startDeviceTransfer.mockResolvedValue({
    outcome: 'started',
    transferId: TRANSFER_ID,
    expiresAt: EXPIRES_AT,
  });
  mocks.joinDeviceTransfer.mockResolvedValue({
    outcome: 'joined',
    deviceName: 'Firefox sur Linux',
    devicePlatform: 'web',
    deviceCreatedAt: '2026-12-17T09:59:00.000Z',
    expiresAt: EXPIRES_AT,
  });
  mocks.pollDeviceTransfer.mockResolvedValue({
    outcome: 'pending',
    sourcePublicKey: null,
    sealed: false,
  });
  mocks.sealDeviceTransfer.mockResolvedValue({ outcome: 'sealed' });
  mocks.deliverDeviceTransfer.mockResolvedValue({
    outcome: 'delivered',
    envelope: ENVELOPE,
    signingPublicKey: SIGNING_KEY,
    encryptionPublicKey: ENCRYPTION_KEY,
  });
  mocks.cancelDeviceTransfer.mockResolvedValue({ outcome: 'cancelled' });
});

afterEach(() => {
  vi.clearAllMocks();
});

/** Vérifie que rien n'a été assemblé ni appelé. */
function expectNothingCalled(): void {
  expect(mocks.createDeviceTransferDependencies).not.toHaveBeenCalled();
  expect(mocks.readRequestContext).not.toHaveBeenCalled();
  expect(mocks.startDeviceTransfer).not.toHaveBeenCalled();
  expect(mocks.joinDeviceTransfer).not.toHaveBeenCalled();
  expect(mocks.pollDeviceTransfer).not.toHaveBeenCalled();
  expect(mocks.sealDeviceTransfer).not.toHaveBeenCalled();
  expect(mocks.deliverDeviceTransfer).not.toHaveBeenCalled();
  expect(mocks.cancelDeviceTransfer).not.toHaveBeenCalled();
}

/** Refus communs à toutes les actions. */
const COMMON_OUTCOMES = ['not_signed_in', 'mfa_required', 'throttled', 'unavailable'] as const;

describe('startDeviceTransferAction', () => {
  it('décode la clé et la passe au cas d’usage, puis rend l’identifiant et l’échéance seuls', async () => {
    // Act
    const result = await startDeviceTransferAction(START_INPUT);

    // Assert
    expect(result).toStrictEqual({ status: 'ok', transferId: TRANSFER_ID, expiresAt: EXPIRES_AT });
    expect(mocks.startDeviceTransfer).toHaveBeenCalledExactlyOnceWith(
      DEPENDENCIES,
      CONTEXT,
      TARGET_KEY,
    );
  });

  it('ne rend jamais un champ en trop ajouté par le cas d’usage', async () => {
    // Arrange
    mocks.startDeviceTransfer.mockResolvedValueOnce({
      outcome: 'started',
      transferId: TRANSFER_ID,
      expiresAt: EXPIRES_AT,
      userId: 'compte-secret',
    });

    // Act
    const result = await startDeviceTransferAction(START_INPUT);

    // Assert
    expect(Object.keys(result).sort()).toEqual(['expiresAt', 'status', 'transferId']);
  });

  it.each<readonly [string, unknown]>([
    ['rien', undefined],
    ['null', null],
    ['texte', 'x'],
    ['clé manquante', {}],
    ['clé de 31 octets', { targetPublicKey: bytesToBase64Url(new Uint8Array(31)) }],
    ['clé de 33 octets', { targetPublicKey: bytesToBase64Url(new Uint8Array(33)) }],
    ['clé non base64url', { targetPublicKey: `${START_INPUT.targetPublicKey}+/=` }],
    ['clé non textuelle', { targetPublicKey: 42 }],
    ...FORBIDDEN_EXTRAS.map(([label, extra]) => [label, { ...START_INPUT, ...extra }] as const),
  ])('refuse (invalid) une entrée invalide (%s), sans rien appeler', async (_label, input) => {
    // Act
    const result = await startDeviceTransferAction(input);

    // Assert
    expect(result).toEqual({ status: 'error', reason: 'invalid' });
    expectNothingCalled();
  });

  it.each([...COMMON_OUTCOMES, 'no_keys', 'already_verified'] as const)(
    'renvoie le motif fermé %s, et lui seul',
    async (outcome) => {
      // Arrange
      mocks.startDeviceTransfer.mockResolvedValueOnce({ outcome });

      // Act
      const result = await startDeviceTransferAction(START_INPUT);

      // Assert
      expect(result).toStrictEqual({ status: 'error', reason: outcome });
    },
  );
});

describe('joinDeviceTransferAction', () => {
  it('décode l’entrée, la passe au cas d’usage et rend l’appareil à confirmer, sans l’échéance', async () => {
    // Act
    const result = await joinDeviceTransferAction(JOIN_INPUT);

    // Assert
    expect(result).toStrictEqual({
      status: 'ok',
      deviceName: 'Firefox sur Linux',
      devicePlatform: 'web',
      deviceCreatedAt: '2026-12-17T09:59:00.000Z',
    });
    expect(mocks.joinDeviceTransfer).toHaveBeenCalledExactlyOnceWith(DEPENDENCIES, CONTEXT, {
      transferId: TRANSFER_ID,
      targetPublicKey: TARGET_KEY,
      sourcePublicKey: SOURCE_KEY,
    });
  });

  it('ne rend jamais un champ en trop ajouté par le cas d’usage', async () => {
    // Arrange
    mocks.joinDeviceTransfer.mockResolvedValueOnce({
      outcome: 'joined',
      deviceName: 'Firefox sur Linux',
      devicePlatform: 'web',
      deviceCreatedAt: '2026-12-17T09:59:00.000Z',
      expiresAt: EXPIRES_AT,
      targetUserId: 'compte-secret',
    });

    // Act
    const result = await joinDeviceTransferAction(JOIN_INPUT);

    // Assert
    expect(Object.keys(result).sort()).toEqual([
      'deviceCreatedAt',
      'deviceName',
      'devicePlatform',
      'status',
    ]);
  });

  it.each<readonly [string, unknown]>([
    ['rien', undefined],
    ['null', null],
    ['transfert manquant', { ...JOIN_INPUT, transferId: undefined }],
    ...INVALID_TRANSFER_IDS.map(
      ([label, transferId]) => [label, { ...JOIN_INPUT, transferId }] as const,
    ),
    [
      'clé cible de 31 octets',
      { ...JOIN_INPUT, targetPublicKey: bytesToBase64Url(new Uint8Array(31)) },
    ],
    [
      'clé source de 33 octets',
      { ...JOIN_INPUT, sourcePublicKey: bytesToBase64Url(new Uint8Array(33)) },
    ],
    [
      'clé source manquante',
      { transferId: TRANSFER_ID, targetPublicKey: JOIN_INPUT.targetPublicKey },
    ],
    ...FORBIDDEN_EXTRAS.map(([label, extra]) => [label, { ...JOIN_INPUT, ...extra }] as const),
  ])('refuse (invalid) une entrée invalide (%s), sans rien appeler', async (_label, input) => {
    // Act
    const result = await joinDeviceTransferAction(input);

    // Assert
    expect(result).toEqual({ status: 'error', reason: 'invalid' });
    expectNothingCalled();
  });

  it.each([...COMMON_OUTCOMES, 'not_found', 'not_verified'] as const)(
    'renvoie le motif fermé %s, et lui seul',
    async (outcome) => {
      // Arrange
      mocks.joinDeviceTransfer.mockResolvedValueOnce({ outcome });

      // Act
      const result = await joinDeviceTransferAction(JOIN_INPUT);

      // Assert
      expect(result).toStrictEqual({ status: 'error', reason: outcome });
    },
  );
});

/**
 * Entrées invalides des actions qui ne prennent que l'identifiant du
 * transfert (interrogation, relève, annulation).
 */
const INVALID_REF_INPUTS: readonly (readonly [string, unknown])[] = [
  ['rien', undefined],
  ['null', null],
  ['texte', TRANSFER_ID],
  ['transfert manquant', {}],
  ...INVALID_TRANSFER_IDS.map(([label, transferId]) => [label, { transferId }] as const),
  ...FORBIDDEN_EXTRAS.map(([label, extra]) => [label, { ...REF_INPUT, ...extra }] as const),
];

describe('pollDeviceTransferAction', () => {
  it('passe l’identifiant validé au cas d’usage et rend « en attente » sans clé avant la jonction', async () => {
    // Act
    const result = await pollDeviceTransferAction(REF_INPUT);

    // Assert
    expect(result).toStrictEqual({ status: 'ok', sourcePublicKey: null, sealed: false });
    expect(mocks.pollDeviceTransfer).toHaveBeenCalledExactlyOnceWith(
      DEPENDENCIES,
      CONTEXT,
      TRANSFER_ID,
    );
  });

  it('rend la clé de la source en base64url et l’état du dépôt, et rien d’autre', async () => {
    // Arrange
    mocks.pollDeviceTransfer.mockResolvedValueOnce({
      outcome: 'pending',
      sourcePublicKey: SOURCE_KEY,
      sealed: true,
      envelope: ENVELOPE,
    });

    // Act
    const result = await pollDeviceTransferAction(REF_INPUT);

    // Assert : jamais l'enveloppe ici, même si le cas d'usage en rendait une.
    expect(result).toStrictEqual({
      status: 'ok',
      sourcePublicKey: bytesToBase64Url(SOURCE_KEY),
      sealed: true,
    });
  });

  it.each(INVALID_REF_INPUTS)(
    'refuse (invalid) une entrée invalide (%s), sans rien appeler',
    async (_label, input) => {
      // Act
      const result = await pollDeviceTransferAction(input);

      // Assert
      expect(result).toEqual({ status: 'error', reason: 'invalid' });
      expectNothingCalled();
    },
  );

  it.each([...COMMON_OUTCOMES, 'not_found'] as const)(
    'renvoie le motif fermé %s, et lui seul',
    async (outcome) => {
      // Arrange
      mocks.pollDeviceTransfer.mockResolvedValueOnce({ outcome });

      // Act
      const result = await pollDeviceTransferAction(REF_INPUT);

      // Assert
      expect(result).toStrictEqual({ status: 'error', reason: outcome });
    },
  );
});

describe('sealDeviceTransferAction', () => {
  it('décode l’enveloppe et la clé, les passe au cas d’usage et rend « ok » seul', async () => {
    // Act
    const result = await sealDeviceTransferAction(SEAL_INPUT);

    // Assert
    expect(result).toStrictEqual({ status: 'ok' });
    expect(mocks.sealDeviceTransfer).toHaveBeenCalledExactlyOnceWith(DEPENDENCIES, CONTEXT, {
      transferId: TRANSFER_ID,
      envelope: ENVELOPE,
      signingPublicKey: SIGNING_KEY,
    });
  });

  it.each<readonly [string, unknown]>([
    ['rien', undefined],
    ['null', null],
    ...INVALID_TRANSFER_IDS.map(
      ([label, transferId]) => [label, { ...SEAL_INPUT, transferId }] as const,
    ),
    ['enveloppe de 168 octets', { ...SEAL_INPUT, envelope: bytesToBase64Url(new Uint8Array(168)) }],
    ['enveloppe de 170 octets', { ...SEAL_INPUT, envelope: bytesToBase64Url(new Uint8Array(170)) }],
    [
      'enveloppe manquante',
      { transferId: TRANSFER_ID, signingPublicKey: SEAL_INPUT.signingPublicKey },
    ],
    ['clé de 31 octets', { ...SEAL_INPUT, signingPublicKey: bytesToBase64Url(new Uint8Array(31)) }],
    ['identifiant du jeu imposé par le client', { ...SEAL_INPUT, userKeyId: 'x' }],
    ...FORBIDDEN_EXTRAS.map(([label, extra]) => [label, { ...SEAL_INPUT, ...extra }] as const),
  ])('refuse (invalid) une entrée invalide (%s), sans rien appeler', async (_label, input) => {
    // Act
    const result = await sealDeviceTransferAction(input);

    // Assert
    expect(result).toEqual({ status: 'error', reason: 'invalid' });
    expectNothingCalled();
  });

  it.each([...COMMON_OUTCOMES, 'stale_keys', 'not_found', 'not_verified'] as const)(
    'renvoie le motif fermé %s, et lui seul',
    async (outcome) => {
      // Arrange
      mocks.sealDeviceTransfer.mockResolvedValueOnce({ outcome });

      // Act
      const result = await sealDeviceTransferAction(SEAL_INPUT);

      // Assert
      expect(result).toStrictEqual({ status: 'error', reason: outcome });
    },
  );
});

describe('deliverDeviceTransferAction', () => {
  it('passe l’identifiant validé au cas d’usage et rend l’enveloppe et les clés publiques en base64url', async () => {
    // Act
    const result = await deliverDeviceTransferAction(REF_INPUT);

    // Assert : exactement ces quatre champs, rien d'autre.
    expect(result).toStrictEqual({
      status: 'ok',
      envelope: bytesToBase64Url(ENVELOPE),
      signingPublicKey: bytesToBase64Url(SIGNING_KEY),
      encryptionPublicKey: bytesToBase64Url(ENCRYPTION_KEY),
    });
    expect(mocks.deliverDeviceTransfer).toHaveBeenCalledExactlyOnceWith(
      DEPENDENCIES,
      CONTEXT,
      TRANSFER_ID,
    );
  });

  it('ne rend jamais un champ en trop ajouté par le cas d’usage', async () => {
    // Arrange
    mocks.deliverDeviceTransfer.mockResolvedValueOnce({
      outcome: 'delivered',
      envelope: ENVELOPE,
      signingPublicKey: SIGNING_KEY,
      encryptionPublicKey: ENCRYPTION_KEY,
      userKeyId: 'jeu-secret',
      userId: 'compte-secret',
    });

    // Act
    const result = await deliverDeviceTransferAction(REF_INPUT);

    // Assert
    expect(Object.keys(result).sort()).toEqual([
      'encryptionPublicKey',
      'envelope',
      'signingPublicKey',
      'status',
    ]);
    expect(JSON.stringify(result)).not.toMatch(/secret/);
  });

  it.each(INVALID_REF_INPUTS)(
    'refuse (invalid) une entrée invalide (%s), sans rien appeler',
    async (_label, input) => {
      // Act
      const result = await deliverDeviceTransferAction(input);

      // Assert
      expect(result).toEqual({ status: 'error', reason: 'invalid' });
      expectNothingCalled();
    },
  );

  it.each([...COMMON_OUTCOMES, 'no_keys', 'already_verified', 'not_found', 'stale_keys'] as const)(
    'renvoie le motif fermé %s, sans enveloppe',
    async (outcome) => {
      // Arrange
      mocks.deliverDeviceTransfer.mockResolvedValueOnce({ outcome });

      // Act
      const result = await deliverDeviceTransferAction(REF_INPUT);

      // Assert
      expect(result).toStrictEqual({ status: 'error', reason: outcome });
    },
  );
});

describe('cancelDeviceTransferAction', () => {
  it('passe l’identifiant validé au cas d’usage et rend « ok » seul', async () => {
    // Act
    const result = await cancelDeviceTransferAction(REF_INPUT);

    // Assert
    expect(result).toStrictEqual({ status: 'ok' });
    expect(mocks.cancelDeviceTransfer).toHaveBeenCalledExactlyOnceWith(
      DEPENDENCIES,
      CONTEXT,
      TRANSFER_ID,
    );
  });

  it.each(INVALID_REF_INPUTS)(
    'refuse (invalid) une entrée invalide (%s), sans rien appeler',
    async (_label, input) => {
      // Act
      const result = await cancelDeviceTransferAction(input);

      // Assert
      expect(result).toEqual({ status: 'error', reason: 'invalid' });
      expectNothingCalled();
    },
  );

  it.each(COMMON_OUTCOMES)('renvoie le motif fermé %s, et lui seul', async (outcome) => {
    // Arrange
    mocks.cancelDeviceTransfer.mockResolvedValueOnce({ outcome });

    // Act
    const result = await cancelDeviceTransferAction(REF_INPUT);

    // Assert
    expect(result).toStrictEqual({ status: 'error', reason: outcome });
  });
});
