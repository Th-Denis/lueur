/**
 * Tests de la sauvegarde des clés par passkey (ADR 0032) : aller-retour,
 * refus d'une autre passkey, d'un autre compte, d'un autre identifiant de
 * passkey, d'une enveloppe altérée ou d'un format inconnu, validation des
 * entrées, effacement des secrets intermédiaires, entrée PRF fixe.
 */
import { describe, expect, it, vi } from 'vitest';

import { utf8 } from './bytes';
import { generateUserKeyPairs } from './keys';
import {
  createPasskeyKeyBackup,
  PASSKEY_BACKUP_ENVELOPE_BYTES,
  passkeyPrfInput,
  restorePasskeyKeyBackup,
} from './passkey-backup';
import { flipBit, loadTestBackend } from './test-support';

const USER_ID = '0190f8f6-0000-7000-8000-0000000000aa';
const OTHER_USER_ID = '0190f8f6-0000-7000-8000-0000000000bb';
/** Identifiant de passkey réaliste (16 octets en base64url). */
const CREDENTIAL_ID = 'AAECAwQFBgcICQoLDA0ODw';
const OTHER_CREDENTIAL_ID = 'EBESExQVFhcYGRobHB0eHw';

describe('sauvegarde par passkey', () => {
  it('chiffre puis restaure exactement les mêmes clés', async () => {
    // Arrange
    const sodium = await loadTestBackend();
    const keys = generateUserKeyPairs(sodium);
    const prfOutput = sodium.randomBytes(32);

    // Act
    const envelope = createPasskeyKeyBackup(sodium, {
      keys,
      prfOutput,
      userId: USER_ID,
      credentialId: CREDENTIAL_ID,
    });
    const restored = restorePasskeyKeyBackup(sodium, {
      envelope,
      prfOutput,
      userId: USER_ID,
      credentialId: CREDENTIAL_ID,
    });

    // Assert
    expect(envelope.length).toBe(PASSKEY_BACKUP_ENVELOPE_BYTES);
    expect(envelope[0]).toBe(1);
    expect(restored).toEqual(keys);
  });

  it('deux sauvegardes des mêmes clés diffèrent (nonce aléatoire)', async () => {
    const sodium = await loadTestBackend();
    const keys = generateUserKeyPairs(sodium);
    const prfOutput = sodium.randomBytes(32);
    const input = { keys, prfOutput, userId: USER_ID, credentialId: CREDENTIAL_ID };

    expect(createPasskeyKeyBackup(sodium, input)).not.toEqual(
      createPasskeyKeyBackup(sodium, input),
    );
  });

  it('refuse une autre passkey, un autre compte, un autre identifiant de passkey', async () => {
    // Arrange
    const sodium = await loadTestBackend();
    const keys = generateUserKeyPairs(sodium);
    const prfOutput = sodium.randomBytes(32);
    const envelope = createPasskeyKeyBackup(sodium, {
      keys,
      prfOutput,
      userId: USER_ID,
      credentialId: CREDENTIAL_ID,
    });
    const base = { envelope, prfOutput, userId: USER_ID, credentialId: CREDENTIAL_ID };

    // Act + Assert
    expect(() =>
      restorePasskeyKeyBackup(sodium, { ...base, prfOutput: sodium.randomBytes(32) }),
    ).toThrow(expect.objectContaining({ code: 'DECRYPTION_FAILED' }));
    expect(() => restorePasskeyKeyBackup(sodium, { ...base, userId: OTHER_USER_ID })).toThrow(
      expect.objectContaining({ code: 'DECRYPTION_FAILED' }),
    );
    expect(() =>
      restorePasskeyKeyBackup(sodium, { ...base, credentialId: OTHER_CREDENTIAL_ID }),
    ).toThrow(expect.objectContaining({ code: 'DECRYPTION_FAILED' }));
  });

  it('refuse une enveloppe altérée, tronquée ou d’un format inconnu', async () => {
    const sodium = await loadTestBackend();
    const keys = generateUserKeyPairs(sodium);
    const prfOutput = sodium.randomBytes(32);
    const envelope = createPasskeyKeyBackup(sodium, {
      keys,
      prfOutput,
      userId: USER_ID,
      credentialId: CREDENTIAL_ID,
    });
    const base = { prfOutput, userId: USER_ID, credentialId: CREDENTIAL_ID };

    expect(() =>
      restorePasskeyKeyBackup(sodium, { ...base, envelope: flipBit(envelope, 40) }),
    ).toThrow(expect.objectContaining({ code: 'DECRYPTION_FAILED' }));
    expect(() =>
      restorePasskeyKeyBackup(sodium, { ...base, envelope: envelope.subarray(1) }),
    ).toThrow(expect.objectContaining({ code: 'DECRYPTION_FAILED' }));
    const future = envelope.slice();
    future[0] = 2;
    expect(() => restorePasskeyKeyBackup(sodium, { ...base, envelope: future })).toThrow(
      expect.objectContaining({ code: 'UNSUPPORTED_FORMAT_VERSION' }),
    );
  });

  it('refuse une sortie PRF de mauvaise taille et des identifiants invalides', async () => {
    const sodium = await loadTestBackend();
    const keys = generateUserKeyPairs(sodium);
    const base = {
      keys,
      prfOutput: sodium.randomBytes(32),
      userId: USER_ID,
      credentialId: CREDENTIAL_ID,
    };

    for (const input of [
      { ...base, prfOutput: sodium.randomBytes(31) },
      { ...base, userId: 'pas-un-uuid' },
      { ...base, credentialId: 'court' },
      { ...base, credentialId: 'avec+des/caractères=' },
    ]) {
      expect(() => createPasskeyKeyBackup(sodium, input)).toThrow(
        expect.objectContaining({ code: 'INVALID_INPUT' }),
      );
    }
  });

  it('efface la clé dérivée et la copie en clair des clés privées', async () => {
    // Arrange : espion sur wipe.
    const sodium = await loadTestBackend();
    const keys = generateUserKeyPairs(sodium);
    const wipe = vi.spyOn(sodium, 'wipe');

    // Act
    createPasskeyKeyBackup(sodium, {
      keys,
      prfOutput: sodium.randomBytes(32),
      userId: USER_ID,
      credentialId: CREDENTIAL_ID,
    });

    // Assert : clé (32 octets) et clair (128 octets) effacés.
    const sizes = wipe.mock.calls.map(([buffer]) => buffer.length).sort((a, b) => a - b);
    expect(sizes).toEqual([32, 128]);
    wipe.mockRestore();
  });

  it('à la restauration, efface la clé dérivée et le clair déchiffré', async () => {
    const sodium = await loadTestBackend();
    const keys = generateUserKeyPairs(sodium);
    const prfOutput = sodium.randomBytes(32);
    const envelope = createPasskeyKeyBackup(sodium, {
      keys,
      prfOutput,
      userId: USER_ID,
      credentialId: CREDENTIAL_ID,
    });
    const wipe = vi.spyOn(sodium, 'wipe');

    restorePasskeyKeyBackup(sodium, {
      envelope,
      prfOutput,
      userId: USER_ID,
      credentialId: CREDENTIAL_ID,
    });

    const sizes = wipe.mock.calls.map(([buffer]) => buffer.length).sort((a, b) => a - b);
    // Clé dérivée (32), clair (128), puis le contrôle de cohérence : graine
    // Ed25519 (32) et clé privée recalculée (64).
    expect(sizes).toEqual([32, 32, 64, 128]);
    wipe.mockRestore();
  });

  it('utilise une entrée PRF fixe, étiquetée par domaine', () => {
    expect(passkeyPrfInput()).toEqual(utf8('lueur/passkey-prf/v1'));
  });
});
