/**
 * Tests des actions serveur des passkeys (ADR 0032, PR 2), avec les cas
 * d'usage et la composition remplacés (aucune base, aucun cookie).
 *
 * Règles protégées :
 * - point d'entrée public : toute entrée est revalidée par Zod (règle 13) ;
 *   une entrée invalide est refusée (`invalid`) AVANT d'assembler les
 *   dépendances, de lire la requête ou d'appeler un cas d'usage ;
 * - aucun champ du client ne désigne le compte ou la session (schéma
 *   strict : `userId`, `sessionId` refusés) ;
 * - résultats fermés : seule l'issue du cas d'usage est renvoyée, jamais un
 *   message, une enveloppe ou un identifiant.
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
}));

vi.mock('./composition', () => ({ createPasskeyDependencies: mocks.createPasskeyDependencies }));
vi.mock('../../auth/interface/composition', () => ({
  readRequestContext: mocks.readRequestContext,
}));
vi.mock('../application/passkey-backups', () => ({
  registerPasskeyBackup: mocks.registerPasskeyBackup,
  removePasskeyBackup: mocks.removePasskeyBackup,
  listPasskeyBackups: mocks.listPasskeyBackups,
}));

const { listPasskeyBackupsAction, registerPasskeyBackupAction, removePasskeyBackupAction } =
  await import('./passkey-actions');

/** Identifiant de passkey valide (16 octets). */
const CREDENTIAL_ID = 'AAECAwQFBgcICQoLDA0ODw';
/** Entrée d'enregistrement valide (tailles exactes). */
const VALID_INPUT = {
  credentialId: CREDENTIAL_ID,
  envelope: bytesToBase64Url(new Uint8Array(169).fill(4)),
  signingPublicKey: bytesToBase64Url(new Uint8Array(32).fill(2)),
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
