/**
 * Tests du contrôle de cohérence des paires de clés reçues
 * (`assertKeyPairsConsistent`, relecture de sécurité de l'ADR 0047, PR B,
 * N5) et de son application aux trois restaurations : sauvegarde par la
 * phrase, sauvegarde par la passkey, transfert entre appareils.
 *
 * Une paire « incohérente » est construite en mêlant deux paires authentiques
 * (clé publique de l'une, clé privée de l'autre) : c'est ce qu'enverrait une
 * source boguée ou malveillante, avec des tailles parfaitement valides.
 */
import { wordlist as FRENCH_BIP39_WORDLIST } from '@scure/bip39/wordlists/french.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createDeviceTransferKeyPair,
  deviceTransferSessionForTarget,
  joinDeviceTransferAsSource,
  openDeviceTransfer,
  sealDeviceTransfer,
} from './device-transfer';
import { CryptoError } from './errors';
import { assertKeyPairsConsistent, generateUserKeyPairs, type UserKeyPairs } from './keys';
import { createPasskeyKeyBackup, restorePasskeyKeyBackup } from './passkey-backup';
import { createKeyBackup, restoreKeyBackup } from './recovery';
import type { SodiumBackend } from './sodium/sodium-backend';
import { loadTestBackend } from './test-support';

const USER_ID = '0190f8f6-0000-7000-8000-0000000000aa';
const TRANSFER_ID = '0190f8f6-0000-7000-8000-0000000000cc';
const CREDENTIAL_ID = 'AAECAwQFBgcICQoLDA0ODw';
// Même phrase que recovery.test.ts : les 12 premiers mots de la liste.
const PHRASE = FRENCH_BIP39_WORDLIST.slice(0, 12).join(' ');

/**
 * Attend une `CryptoError` d'un code donné.
 *
 * @param action - Opération qui doit échouer.
 * @param code - Code attendu.
 */
function expectCode(action: () => unknown, code: CryptoError['code']): void {
  let caught: unknown = null;
  try {
    action();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(CryptoError);
  expect((caught as CryptoError).code).toBe(code);
}

/**
 * Paires dont la clé publique de CHIFFREMENT n'est pas celle de la clé
 * privée (clé publique d'un autre compte).
 *
 * @param sodium - Implémentation libsodium.
 * @returns Les paires incohérentes.
 */
function mismatchedEncryption(sodium: SodiumBackend): UserKeyPairs {
  const keys = generateUserKeyPairs(sodium);
  const other = generateUserKeyPairs(sodium);
  return {
    encryption: { publicKey: other.encryption.publicKey, privateKey: keys.encryption.privateKey },
    signing: keys.signing,
  };
}

/**
 * Paires dont la clé privée de SIGNATURE porte en fin une clé publique qui
 * n'est pas celle de sa graine (graine d'un compte, clé publique d'un autre),
 * la clé publique déclarée restant égale à cette fin.
 *
 * @param sodium - Implémentation libsodium.
 * @returns Les paires incohérentes.
 */
function mismatchedSigning(sodium: SodiumBackend): UserKeyPairs {
  const keys = generateUserKeyPairs(sodium);
  const other = generateUserKeyPairs(sodium);
  const privateKey = keys.signing.privateKey.slice();
  privateKey.set(other.signing.publicKey, 32);
  return {
    encryption: keys.encryption,
    signing: { publicKey: other.signing.publicKey.slice(), privateKey },
  };
}

// Le banc libsodium est partagé entre les tests : chaque espion est retiré.
afterEach(() => {
  vi.restoreAllMocks();
});

describe('assertKeyPairsConsistent', () => {
  it('accepte des paires authentiques', async () => {
    const sodium = await loadTestBackend();
    expect(() => {
      assertKeyPairsConsistent(sodium, generateUserKeyPairs(sodium));
    }).not.toThrow();
  });

  it('refuse une clé publique de chiffrement qui n’est pas celle de la clé privée', async () => {
    const sodium = await loadTestBackend();
    expectCode(() => {
      assertKeyPairsConsistent(sodium, mismatchedEncryption(sodium));
    }, 'DECRYPTION_FAILED');
  });

  it('refuse une clé privée de signature dont la fin n’est pas la clé publique de sa graine', async () => {
    const sodium = await loadTestBackend();
    expectCode(() => {
      assertKeyPairsConsistent(sodium, mismatchedSigning(sodium));
    }, 'DECRYPTION_FAILED');
  });

  it('refuse une clé publique de signature déclarée différente de la clé privée', async () => {
    const sodium = await loadTestBackend();
    const keys = generateUserKeyPairs(sodium);
    const other = generateUserKeyPairs(sodium);
    expectCode(() => {
      assertKeyPairsConsistent(sodium, {
        encryption: keys.encryption,
        signing: { publicKey: other.signing.publicKey, privateKey: keys.signing.privateKey },
      });
    }, 'DECRYPTION_FAILED');
  });

  it('refuse une taille fausse avant tout calcul', async () => {
    const sodium = await loadTestBackend();
    const keys = generateUserKeyPairs(sodium);
    const seed = vi.spyOn(sodium, 'signSeedKeyPair');
    expectCode(() => {
      assertKeyPairsConsistent(sodium, {
        ...keys,
        encryption: { ...keys.encryption, publicKey: new Uint8Array(31) },
      });
    }, 'INVALID_INPUT');
    expect(seed).not.toHaveBeenCalled();
  });

  it('efface la copie de la graine et la clé privée recalculée', async () => {
    const sodium = await loadTestBackend();
    const keys = generateUserKeyPairs(sodium);
    const wipe = vi.spyOn(sodium, 'wipe');
    assertKeyPairsConsistent(sodium, keys);
    const sizes = wipe.mock.calls.map(([buffer]) => buffer.length).sort((a, b) => a - b);
    expect(sizes).toEqual([32, 64]);
    // Jamais les clés de l'appelant : il les range ensuite.
    expect(wipe.mock.calls.some(([buffer]) => buffer === keys.signing.privateKey)).toBe(false);
    expect(keys.signing.privateKey.some((byte) => byte !== 0)).toBe(true);
  });

  it('efface aussi la graine quand le recalcul échoue (OPERATION_FAILED)', async () => {
    const sodium = await loadTestBackend();
    const keys = generateUserKeyPairs(sodium);
    vi.spyOn(sodium, 'signSeedKeyPair').mockImplementation(() => {
      throw new Error('panne simulée');
    });
    const wipe = vi.spyOn(sodium, 'wipe');
    expectCode(() => {
      assertKeyPairsConsistent(sodium, keys);
    }, 'OPERATION_FAILED');
    expect(wipe.mock.calls.map(([buffer]) => buffer.length)).toEqual([32]);
  });

  it('refuse une clé publique de chiffrement de petit ordre avec le même code qu’une paire incohérente', async () => {
    const sodium = await loadTestBackend();
    const keys = generateUserKeyPairs(sodium);
    expectCode(() => {
      assertKeyPairsConsistent(sodium, {
        ...keys,
        encryption: { ...keys.encryption, publicKey: new Uint8Array(32) },
      });
    }, 'DECRYPTION_FAILED');
  });

  it('refuse une ouverture qui ne rend pas la sonde', async () => {
    const sodium = await loadTestBackend();
    vi.spyOn(sodium, 'boxSealOpen').mockReturnValue(new Uint8Array(32).fill(1));
    expectCode(() => {
      assertKeyPairsConsistent(sodium, generateUserKeyPairs(sodium));
    }, 'DECRYPTION_FAILED');
  });
});

describe('restaurations : clés incohérentes refusées et effacées', () => {
  /**
   * Tailles des tampons effacés, triées.
   *
   * @param wipe - Espion de `sodium.wipe`.
   * @returns Les tailles.
   */
  function wipedSizes(wipe: { mock: { calls: [Uint8Array][] } }): number[] {
    return wipe.mock.calls.map(([buffer]) => buffer.length).sort((a, b) => a - b);
  }

  it.each([
    ['clé de chiffrement', mismatchedEncryption],
    ['clé de signature', mismatchedSigning],
  ])('transfert entre appareils (%s)', async (_label, mismatched) => {
    const sodium = await loadTestBackend();
    const targetKeyPair = createDeviceTransferKeyPair(sodium);
    const source = joinDeviceTransferAsSource(sodium, {
      userId: USER_ID,
      transferId: TRANSFER_ID,
      targetPublicKey: targetKeyPair.publicKey,
    });
    const target = deviceTransferSessionForTarget(sodium, {
      userId: USER_ID,
      transferId: TRANSFER_ID,
      targetKeyPair,
      sourcePublicKey: source.sourcePublicKey,
    });
    const envelope = sealDeviceTransfer(sodium, source, mismatched(sodium));
    const wipe = vi.spyOn(sodium, 'wipe');

    expectCode(() => openDeviceTransfer(sodium, target, envelope), 'DECRYPTION_FAILED');
    // Clair (128), graine et clé recalculée du contrôle (32, 64), puis les
    // deux clés privées reçues (32, 64) : décompte exact, doublons compris,
    // pour qu'un oubli d'effacement chez l'appelant fasse échouer le test.
    expect(wipedSizes(wipe)).toEqual([32, 32, 64, 64, 128]);
  });

  it.each([
    ['clé de chiffrement', mismatchedEncryption],
    ['clé de signature', mismatchedSigning],
  ])('sauvegarde par passkey (%s)', async (_label, mismatched) => {
    const sodium = await loadTestBackend();
    const prfOutput = sodium.randomBytes(32);
    const envelope = createPasskeyKeyBackup(sodium, {
      keys: mismatched(sodium),
      prfOutput,
      userId: USER_ID,
      credentialId: CREDENTIAL_ID,
    });
    const wipe = vi.spyOn(sodium, 'wipe');

    expectCode(
      () =>
        restorePasskeyKeyBackup(sodium, {
          envelope,
          prfOutput,
          userId: USER_ID,
          credentialId: CREDENTIAL_ID,
        }),
      'DECRYPTION_FAILED',
    );
    // Clé dérivée de la PRF (32) en plus du décompte du transfert.
    expect(wipedSizes(wipe)).toEqual([32, 32, 32, 64, 64, 128]);
  });

  it.each([
    ['clé de chiffrement', mismatchedEncryption],
    ['clé de signature', mismatchedSigning],
  ])('sauvegarde par la phrase (%s)', async (_label, mismatched) => {
    const sodium = await loadTestBackend();
    const backup = createKeyBackup(sodium, {
      keys: mismatched(sodium),
      recoveryPhrase: PHRASE,
      userId: USER_ID,
    });
    const wipe = vi.spyOn(sodium, 'wipe');

    expectCode(
      () => restoreKeyBackup(sodium, { backup, recoveryPhrase: PHRASE, userId: USER_ID }),
      'DECRYPTION_FAILED',
    );
    // Phrase en octets passée à Argon2id (96 ici) et clé dérivée (32), en
    // plus du décompte du transfert.
    expect(wipedSizes(wipe)).toEqual([32, 32, 32, 64, 64, 96, 128]);
  });

  it('la restauration par la phrase accepte toujours des clés authentiques (les deux autres : leurs propres tests)', async () => {
    const sodium = await loadTestBackend();
    const keys = generateUserKeyPairs(sodium);
    const backup = createKeyBackup(sodium, { keys, recoveryPhrase: PHRASE, userId: USER_ID });
    expect(restoreKeyBackup(sodium, { backup, recoveryPhrase: PHRASE, userId: USER_ID })).toEqual(
      keys,
    );
  });
});
