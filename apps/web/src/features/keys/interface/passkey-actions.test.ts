/**
 * Tests des actions serveur des passkeys (ADR 0032, PR 2 et 3), avec les cas
 * d'usage et la composition remplacés (aucune base, aucun cookie).
 *
 * Règles protégées :
 * - point d'entrée public : toute entrée est revalidée par Zod (règle 13) ;
 *   une entrée invalide est refusée (`invalid`) AVANT d'assembler les
 *   dépendances, de lire la requête ou d'appeler un cas d'usage ;
 * - aucun champ du client ne désigne le compte ou la session (schéma
 *   strict : `userId`, `sessionId` refusés) ;
 * - résultats fermés : seule l'issue du cas d'usage est renvoyée, jamais un
 *   message, une enveloppe ou un identifiant ;
 * - remise (PR 3) : seuls l'enveloppe et les deux clés publiques sont
 *   renvoyées, en base64url ; aucun autre champ (compte, session, jeu de
 *   clés, identifiant de passkey) ; chaque refus du cas d'usage est rendu
 *   tel quel, sans enveloppe.
 * Les refus sans session et l'absence de fuite de la sortie PRF sont vérifiés
 * de bout en bout (e2e/passkeys.spec.ts).
 */
import { bytesToBase64Url } from '@lueur/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createPasskeyDependencies: vi.fn(),
  readRequestContext: vi.fn(),
  registerPasskeyBackup: vi.fn(),
  removePasskeyBackup: vi.fn(),
  listPasskeyBackups: vi.fn(),
  deliverPasskeyBackupToDevice: vi.fn(),
}));

vi.mock('./composition', () => ({ createPasskeyDependencies: mocks.createPasskeyDependencies }));
vi.mock('../../auth/interface/composition', () => ({
  readRequestContext: mocks.readRequestContext,
}));
vi.mock('../application/passkey-backups', () => ({
  registerPasskeyBackup: mocks.registerPasskeyBackup,
  removePasskeyBackup: mocks.removePasskeyBackup,
  listPasskeyBackups: mocks.listPasskeyBackups,
  deliverPasskeyBackupToDevice: mocks.deliverPasskeyBackupToDevice,
}));

const {
  deliverPasskeyBackupAction,
  listPasskeyBackupsAction,
  registerPasskeyBackupAction,
  removePasskeyBackupAction,
} = await import('./passkey-actions');

/** Identifiant de passkey valide (16 octets). */
const CREDENTIAL_ID = 'AAECAwQFBgcICQoLDA0ODw';
/** Entrée d'enregistrement valide (tailles exactes). */
const VALID_INPUT = {
  credentialId: CREDENTIAL_ID,
  envelope: bytesToBase64Url(new Uint8Array(169).fill(4)),
  signingPublicKey: bytesToBase64Url(new Uint8Array(32).fill(2)),
};
/** Remise renvoyée par le faux cas d'usage (octets distincts par champ). */
const DELIVERED_BACKUP = {
  envelope: new Uint8Array(169).fill(0xab),
  signingPublicKey: new Uint8Array(32).fill(2),
  encryptionPublicKey: new Uint8Array(32).fill(1),
};
/** Dépendances factices (opaques pour l'action). */
const DEPENDENCIES = { marker: 'dependencies' };
/** Contexte factice. */
const CONTEXT = { clientIp: '203.0.113.7' };

beforeEach(() => {
  mocks.createPasskeyDependencies.mockResolvedValue(DEPENDENCIES);
  mocks.readRequestContext.mockResolvedValue(CONTEXT);
  mocks.registerPasskeyBackup.mockResolvedValue({ outcome: 'registered' });
  mocks.removePasskeyBackup.mockResolvedValue({ outcome: 'removed' });
  mocks.listPasskeyBackups.mockResolvedValue({ outcome: 'listed', passkeys: [] });
  mocks.deliverPasskeyBackupToDevice.mockResolvedValue({
    outcome: 'delivered',
    backup: DELIVERED_BACKUP,
  });
});

afterEach(() => {
  vi.clearAllMocks();
});

/** Vérifie que rien n'a été assemblé ni appelé. */
function expectNothingCalled(): void {
  expect(mocks.createPasskeyDependencies).not.toHaveBeenCalled();
  expect(mocks.readRequestContext).not.toHaveBeenCalled();
  expect(mocks.registerPasskeyBackup).not.toHaveBeenCalled();
  expect(mocks.removePasskeyBackup).not.toHaveBeenCalled();
  expect(mocks.deliverPasskeyBackupToDevice).not.toHaveBeenCalled();
}

describe('registerPasskeyBackupAction', () => {
  it('décode l’entrée et la passe au cas d’usage avec les dépendances et le contexte', async () => {
    // Act
    const result = await registerPasskeyBackupAction(VALID_INPUT);

    // Assert
    expect(result).toEqual({ status: 'ok' });
    expect(mocks.registerPasskeyBackup).toHaveBeenCalledExactlyOnceWith(DEPENDENCIES, CONTEXT, {
      credentialId: CREDENTIAL_ID,
      envelope: new Uint8Array(169).fill(4),
      signingPublicKey: new Uint8Array(32).fill(2),
    });
  });

  it.each([
    ['rien', undefined],
    ['null', null],
    ['texte', 'x'],
    [
      'enveloppe de 168 octets',
      { ...VALID_INPUT, envelope: bytesToBase64Url(new Uint8Array(168)) },
    ],
    [
      'enveloppe de 170 octets',
      { ...VALID_INPUT, envelope: bytesToBase64Url(new Uint8Array(170)) },
    ],
    [
      'clé de 31 octets',
      { ...VALID_INPUT, signingPublicKey: bytesToBase64Url(new Uint8Array(31)) },
    ],
    ['identifiant trop court', { ...VALID_INPUT, credentialId: 'AAEC' }],
    ['identifiant non base64url', { ...VALID_INPUT, credentialId: `${CREDENTIAL_ID}+/=` }],
    [
      'compte imposé par le client',
      { ...VALID_INPUT, userId: '0190f0f0-0000-7000-8000-000000000002' },
    ],
    ['session imposée par le client', { ...VALID_INPUT, sessionId: 'x' }],
    ['sortie PRF envoyée', { ...VALID_INPUT, prfOutput: bytesToBase64Url(new Uint8Array(32)) }],
    ['champ manquant', { credentialId: CREDENTIAL_ID, envelope: VALID_INPUT.envelope }],
  ])('refuse (invalid) une entrée invalide (%s), sans rien appeler', async (_label, input) => {
    // Act
    const result = await registerPasskeyBackupAction(input);

    // Assert
    expect(result).toEqual({ status: 'error', reason: 'invalid' });
    expectNothingCalled();
  });

  it.each([
    'stale_keys',
    'limit_reached',
    'not_verified',
    'not_signed_in',
    'mfa_required',
    'throttled',
    'unavailable',
  ] as const)('renvoie le motif fermé %s, et lui seul', async (outcome) => {
    // Arrange
    mocks.registerPasskeyBackup.mockResolvedValueOnce({ outcome });

    // Act
    const result = await registerPasskeyBackupAction(VALID_INPUT);

    // Assert
    expect(result).toEqual({ status: 'error', reason: outcome });
  });
});

describe('removePasskeyBackupAction', () => {
  it('passe l’identifiant validé au cas d’usage', async () => {
    // Act
    const result = await removePasskeyBackupAction({ credentialId: CREDENTIAL_ID });

    // Assert
    expect(result).toEqual({ status: 'ok' });
    expect(mocks.removePasskeyBackup).toHaveBeenCalledExactlyOnceWith(
      DEPENDENCIES,
      CONTEXT,
      CREDENTIAL_ID,
    );
  });

  it.each([
    ['rien', undefined],
    ['identifiant vide', { credentialId: '' }],
    ['identifiant non textuel', { credentialId: 42 }],
    ['compte imposé par le client', { credentialId: CREDENTIAL_ID, userId: 'x' }],
  ])('refuse (invalid) une entrée invalide (%s), sans rien appeler', async (_label, input) => {
    // Act
    const result = await removePasskeyBackupAction(input);

    // Assert
    expect(result).toEqual({ status: 'error', reason: 'invalid' });
    expectNothingCalled();
  });

  it.each(['not_verified', 'not_signed_in', 'mfa_required', 'throttled', 'unavailable'] as const)(
    'renvoie le motif fermé %s',
    async (outcome) => {
      // Arrange
      mocks.removePasskeyBackup.mockResolvedValueOnce({ outcome });

      // Act + Assert
      await expect(removePasskeyBackupAction({ credentialId: CREDENTIAL_ID })).resolves.toEqual({
        status: 'error',
        reason: outcome,
      });
    },
  );
});

describe('listPasskeyBackupsAction', () => {
  it('renvoie la liste du cas d’usage', async () => {
    // Arrange
    const passkeys = [
      {
        credentialId: CREDENTIAL_ID,
        createdAt: '2026-12-01T09:00:00Z',
        lastUsedAt: null,
        forActiveKeySet: true,
      },
    ];
    mocks.listPasskeyBackups.mockResolvedValueOnce({ outcome: 'listed', passkeys });

    // Act + Assert
    await expect(listPasskeyBackupsAction()).resolves.toEqual({ status: 'ok', passkeys });
    expect(mocks.listPasskeyBackups).toHaveBeenCalledExactlyOnceWith(DEPENDENCIES);
  });

  it.each(['not_verified', 'not_signed_in', 'mfa_required', 'unavailable'] as const)(
    'renvoie le motif fermé %s',
    async (outcome) => {
      // Arrange
      mocks.listPasskeyBackups.mockResolvedValueOnce({ outcome });

      // Act + Assert
      await expect(listPasskeyBackupsAction()).resolves.toEqual({
        status: 'error',
        reason: outcome,
      });
    },
  );
});

describe('deliverPasskeyBackupAction', () => {
  it('passe l’identifiant validé au cas d’usage et rend l’enveloppe et les clés publiques en base64url', async () => {
    // Act
    const result = await deliverPasskeyBackupAction({ credentialId: CREDENTIAL_ID });

    // Assert : exactement ces quatre champs, rien d'autre.
    expect(result).toStrictEqual({
      status: 'ok',
      envelope: bytesToBase64Url(DELIVERED_BACKUP.envelope),
      signingPublicKey: bytesToBase64Url(DELIVERED_BACKUP.signingPublicKey),
      encryptionPublicKey: bytesToBase64Url(DELIVERED_BACKUP.encryptionPublicKey),
    });
    expect(mocks.deliverPasskeyBackupToDevice).toHaveBeenCalledExactlyOnceWith(
      DEPENDENCIES,
      CONTEXT,
      CREDENTIAL_ID,
    );
  });

  it('ne rend jamais un champ en trop ajouté par le cas d’usage', async () => {
    // Arrange : le cas d'usage renverrait (à tort) des champs supplémentaires.
    mocks.deliverPasskeyBackupToDevice.mockResolvedValueOnce({
      outcome: 'delivered',
      backup: { ...DELIVERED_BACKUP, userKeyId: 'jeu-secret', prfOutput: 'sortie-prf' },
      userId: 'compte-secret',
    });

    // Act
    const result = await deliverPasskeyBackupAction({ credentialId: CREDENTIAL_ID });

    // Assert
    expect(Object.keys(result).sort()).toEqual([
      'encryptionPublicKey',
      'envelope',
      'signingPublicKey',
      'status',
    ]);
    expect(JSON.stringify(result)).not.toMatch(/secret|sortie-prf/);
  });

  it.each([
    ['rien', undefined],
    ['null', null],
    ['texte', CREDENTIAL_ID],
    ['identifiant vide', { credentialId: '' }],
    ['identifiant trop court', { credentialId: 'AAEC' }],
    ['identifiant non base64url', { credentialId: `${CREDENTIAL_ID}+/=` }],
    ['identifiant non textuel', { credentialId: 42 }],
    ['compte imposé par le client', { credentialId: CREDENTIAL_ID, userId: 'x' }],
    ['session imposée par le client', { credentialId: CREDENTIAL_ID, sessionId: 'x' }],
    [
      'sortie PRF envoyée',
      { credentialId: CREDENTIAL_ID, prfOutput: bytesToBase64Url(new Uint8Array(32)) },
    ],
  ])('refuse (invalid) une entrée invalide (%s), sans rien appeler', async (_label, input) => {
    // Act
    const result = await deliverPasskeyBackupAction(input);

    // Assert
    expect(result).toEqual({ status: 'error', reason: 'invalid' });
    expectNothingCalled();
  });

  it.each([
    'no_keys',
    'no_backup',
    'already_verified',
    'not_signed_in',
    'mfa_required',
    'throttled',
    'unavailable',
  ] as const)('renvoie le motif fermé %s, sans enveloppe', async (outcome) => {
    // Arrange
    mocks.deliverPasskeyBackupToDevice.mockResolvedValueOnce({ outcome });

    // Act
    const result = await deliverPasskeyBackupAction({ credentialId: CREDENTIAL_ID });

    // Assert
    expect(result).toStrictEqual({ status: 'error', reason: outcome });
  });
});
