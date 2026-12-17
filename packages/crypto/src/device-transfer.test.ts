/**
 * Tests du transfert des clés entre appareils par QR code (ADR 0047) :
 * aller-retour source → cible, codes de confirmation identiques des deux
 * côtés et différents si le serveur substitue une clé, refus d'une enveloppe
 * altérée, d'un autre transfert, d'un autre compte, d'un format inconnu,
 * d'une session du mauvais côté ou effacée, validation des entrées et
 * effacement des secrets (clé privée éphémère de la source, clés de session).
 */
import { describe, expect, it, vi } from 'vitest';

import {
  createDeviceTransferKeyPair,
  DEVICE_TRANSFER_ENVELOPE_BYTES,
  deviceTransferSessionForTarget,
  joinDeviceTransferAsSource,
  openDeviceTransfer,
  sealDeviceTransfer,
  wipeDeviceTransferSession,
} from './device-transfer';
import { CryptoError } from './errors';
import { generateUserKeyPairs } from './keys';
import type { SodiumBackend } from './sodium/sodium-backend';
import { flipBit, loadTestBackend } from './test-support';

const USER_ID = '0190f8f6-0000-7000-8000-0000000000aa';
const OTHER_USER_ID = '0190f8f6-0000-7000-8000-0000000000bb';
const TRANSFER_ID = '0190f8f6-0000-7000-8000-0000000000cc';
const OTHER_TRANSFER_ID = '0190f8f6-0000-7000-8000-0000000000dd';

/**
 * Établit les deux côtés d'un transfert honnête.
 *
 * @param sodium - Implémentation libsodium.
 * @returns Les sessions de la source et de la cible, et la paire de la cible.
 */
function establish(sodium: SodiumBackend): {
  source: ReturnType<typeof joinDeviceTransferAsSource>;
  target: ReturnType<typeof deviceTransferSessionForTarget>;
} {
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
  return { source, target };
}

/**
 * Attend une `CryptoError` d'un code donné.
 *
 * @param action - Opération qui doit échouer.
 * @param code - Code attendu.
 */
function expectCode(action: () => unknown, code: CryptoError['code']): void {
  expect(action).toThrow(CryptoError);
  try {
    action();
  } catch (error) {
    expect((error as CryptoError).code).toBe(code);
  }
}

describe('transfert des clés entre appareils', () => {
  it('la cible retrouve exactement les clés de la source, avec le même code des deux côtés', async () => {
    // Arrange
    const sodium = await loadTestBackend();
    const keys = generateUserKeyPairs(sodium);
    const { source, target } = establish(sodium);

    // Act
    const envelope = sealDeviceTransfer(sodium, source, keys);
    const received = openDeviceTransfer(sodium, target, envelope);

    // Assert
    expect(source.confirmationCode).toMatch(/^\d{6}$/);
    expect(target.confirmationCode).toBe(source.confirmationCode);
    expect(envelope.length).toBe(DEVICE_TRANSFER_ENVELOPE_BYTES);
    expect(envelope[0]).toBe(1);
    expect(received).toEqual(keys);
  });

  it('deux transferts honnêtes ont des codes et des clés indépendants', async () => {
    const sodium = await loadTestBackend();
    const first = establish(sodium);
    const second = establish(sodium);
    // Codes égaux possibles par hasard (1 sur 10^6) : on compare les clés.
    expect(first.source.key).not.toEqual(second.source.key);
    expect(first.source.sourcePublicKey).not.toEqual(second.source.sourcePublicKey);
  });

  it('clé de la source substituée par le serveur : codes différents et enveloppe illisible', async () => {
    // Arrange : le serveur remplace la clé publique de la source par la sienne.
    const sodium = await loadTestBackend();
    const keys = generateUserKeyPairs(sodium);
    const targetKeyPair = createDeviceTransferKeyPair(sodium);
    const source = joinDeviceTransferAsSource(sodium, {
      userId: USER_ID,
      transferId: TRANSFER_ID,
      targetPublicKey: targetKeyPair.publicKey,
    });
    const attacker = createDeviceTransferKeyPair(sodium);

    // Act
    const target = deviceTransferSessionForTarget(sodium, {
      userId: USER_ID,
      transferId: TRANSFER_ID,
      targetKeyPair,
      sourcePublicKey: attacker.publicKey,
    });

    // Assert : la vraie enveloppe ne s'ouvre pas chez une cible abusée, et les
    // clés de session diffèrent (donc les codes, sauf collision 1 sur 10^6).
    expect(target.key).not.toEqual(source.key);
    expectCode(
      () => openDeviceTransfer(sodium, target, sealDeviceTransfer(sodium, source, keys)),
      'DECRYPTION_FAILED',
    );
  });

  it('refuse une enveloppe altérée', async () => {
    const sodium = await loadTestBackend();
    const { source, target } = establish(sodium);
    const envelope = sealDeviceTransfer(sodium, source, generateUserKeyPairs(sodium));
    expectCode(
      () => openDeviceTransfer(sodium, target, flipBit(envelope, 60)),
      'DECRYPTION_FAILED',
    );
    expectCode(() => openDeviceTransfer(sodium, target, flipBit(envelope, 5)), 'DECRYPTION_FAILED');
  });

  it('refuse une enveloppe d’un autre transfert ou d’un autre compte', async () => {
    const sodium = await loadTestBackend();
    const keys = generateUserKeyPairs(sodium);
    const { source, target } = establish(sodium);
    const envelope = sealDeviceTransfer(sodium, source, keys);
    expectCode(
      () => openDeviceTransfer(sodium, { ...target, transferId: OTHER_TRANSFER_ID }, envelope),
      'DECRYPTION_FAILED',
    );
    expectCode(
      () => openDeviceTransfer(sodium, { ...target, userId: OTHER_USER_ID }, envelope),
      'DECRYPTION_FAILED',
    );
  });

  it('refuse une taille ou une version d’enveloppe inconnue', async () => {
    const sodium = await loadTestBackend();
    const { source, target } = establish(sodium);
    const envelope = sealDeviceTransfer(sodium, source, generateUserKeyPairs(sodium));
    expectCode(() => openDeviceTransfer(sodium, target, envelope.subarray(1)), 'DECRYPTION_FAILED');
    const future = envelope.slice();
    future[0] = 2;
    expectCode(() => openDeviceTransfer(sodium, target, future), 'UNSUPPORTED_FORMAT_VERSION');
  });

  it('refuse une session du mauvais côté', async () => {
    const sodium = await loadTestBackend();
    const keys = generateUserKeyPairs(sodium);
    const { source, target } = establish(sodium);
    expectCode(() => sealDeviceTransfer(sodium, target, keys), 'INVALID_INPUT');
    const envelope = sealDeviceTransfer(sodium, source, keys);
    expectCode(() => openDeviceTransfer(sodium, source, envelope), 'INVALID_INPUT');
  });

  it('une session effacée ne chiffre ni ne déchiffre plus rien', async () => {
    const sodium = await loadTestBackend();
    const keys = generateUserKeyPairs(sodium);
    const { source, target } = establish(sodium);
    const envelope = sealDeviceTransfer(sodium, source, keys);

    wipeDeviceTransferSession(sodium, source);
    wipeDeviceTransferSession(sodium, target);

    expect(source.key.every((byte) => byte === 0)).toBe(true);
    expectCode(() => sealDeviceTransfer(sodium, source, keys), 'INVALID_INPUT');
    expectCode(() => openDeviceTransfer(sodium, target, envelope), 'INVALID_INPUT');
  });

  it('valide les identifiants et les clés publiques', async () => {
    const sodium = await loadTestBackend();
    const pair = createDeviceTransferKeyPair(sodium);
    const join = (overrides: Record<string, unknown>): unknown =>
      joinDeviceTransferAsSource(sodium, {
        userId: USER_ID,
        transferId: TRANSFER_ID,
        targetPublicKey: pair.publicKey,
        ...overrides,
      });
    expectCode(() => join({ userId: 'pas-un-uuid' }), 'INVALID_INPUT');
    expectCode(() => join({ transferId: '' }), 'INVALID_INPUT');
    expectCode(() => join({ targetPublicKey: new Uint8Array(31) }), 'INVALID_INPUT');
    expectCode(() => join({ targetPublicKey: 'clé' }), 'INVALID_INPUT');
    // Point d'ordre faible (clé nulle) : refusé par crypto_kx.
    expectCode(() => join({ targetPublicKey: new Uint8Array(32) }), 'INVALID_INPUT');
  });

  it('refuse une clé de la source invalide (point d’ordre faible) ou de mauvaise taille', async () => {
    const sodium = await loadTestBackend();
    const targetKeyPair = createDeviceTransferKeyPair(sodium);
    const open = (sourcePublicKey: Uint8Array): unknown =>
      deviceTransferSessionForTarget(sodium, {
        userId: USER_ID,
        transferId: TRANSFER_ID,
        targetKeyPair,
        sourcePublicKey,
      });
    expectCode(() => open(new Uint8Array(32)), 'INVALID_INPUT');
    expectCode(() => open(new Uint8Array(33)), 'INVALID_INPUT');
  });

  it('refuse une clé de la source identique à celle de la cible (miroir)', async () => {
    const sodium = await loadTestBackend();
    const targetKeyPair = createDeviceTransferKeyPair(sodium);
    expectCode(
      () =>
        deviceTransferSessionForTarget(sodium, {
          userId: USER_ID,
          transferId: TRANSFER_ID,
          targetKeyPair,
          sourcePublicKey: targetKeyPair.publicKey,
        }),
      'INVALID_INPUT',
    );
  });

  it('efface la clé privée éphémère de la source et les clés de session', async () => {
    // Arrange : espion sur l'effacement.
    const real = await loadTestBackend();
    const wiped: Uint8Array[] = [];
    let sourcePrivateKey: Uint8Array | undefined;
    const sessionKeys: Uint8Array[] = [];
    const spying: SodiumBackend = {
      ...real,
      kxKeyPair: () => {
        const pair = real.kxKeyPair();
        sourcePrivateKey = pair.privateKey;
        return pair;
      },
      kxClientSessionKeys: (...args) => {
        const keys = real.kxClientSessionKeys(...args);
        sessionKeys.push(keys.sharedRx, keys.sharedTx);
        return keys;
      },
      wipe: (buffer) => {
        wiped.push(buffer);
        real.wipe(buffer);
      },
    };
    const target = createDeviceTransferKeyPair(real);

    // Act
    joinDeviceTransferAsSource(spying, {
      userId: USER_ID,
      transferId: TRANSFER_ID,
      targetPublicKey: target.publicKey,
    });

    // Assert
    expect(sourcePrivateKey).toBeDefined();
    expect(wiped).toContain(sourcePrivateKey);
    for (const key of sessionKeys) {
      expect(wiped).toContain(key);
      expect(key.every((byte) => byte === 0)).toBe(true);
    }
  });

  it('efface la copie en clair des clés privées au scellement', async () => {
    const real = await loadTestBackend();
    const { source } = establish(real);
    const wipe = vi.fn((buffer: Uint8Array) => {
      real.wipe(buffer);
    });
    sealDeviceTransfer({ ...real, wipe }, source, generateUserKeyPairs(real));
    expect(wipe).toHaveBeenCalledTimes(1);
    const [plaintext] = wipe.mock.calls[0] ?? [];
    expect(plaintext?.length).toBe(128);
    expect(plaintext?.every((byte) => byte === 0)).toBe(true);
  });

  it('une erreur de libsodium devient une CryptoError sans détail', async () => {
    const real = await loadTestBackend();
    const broken: SodiumBackend = {
      ...real,
      kxKeyPair: () => {
        throw new Error('détail interne');
      },
    };
    expectCode(() => createDeviceTransferKeyPair(broken), 'OPERATION_FAILED');
  });

  it('efface la clé dérivée si la dérivation du code échoue', async () => {
    // Arrange : le BLAKE2b du code (16 octets) échoue après celui de la clé.
    const real = await loadTestBackend();
    const derived: Uint8Array[] = [];
    const broken: SodiumBackend = {
      ...real,
      genericHash: (length, message, key) => {
        if (length === 16) {
          throw new Error('détail interne');
        }
        const out = real.genericHash(length, message, key);
        derived.push(out);
        return out;
      },
    };
    const target = createDeviceTransferKeyPair(real);

    // Act / Assert
    expectCode(
      () =>
        joinDeviceTransferAsSource(broken, {
          userId: USER_ID,
          transferId: TRANSFER_ID,
          targetPublicKey: target.publicKey,
        }),
      'OPERATION_FAILED',
    );
    const key = derived.at(-1);
    expect(key?.length).toBe(32);
    expect(key?.every((byte) => byte === 0)).toBe(true);
  });

  it('refuse le transfert sans crypto_kx (mobile, ADR 0047)', async () => {
    const real = await loadTestBackend();
    const mobile: SodiumBackend = { ...real, keyExchangeAvailable: false };
    const target = createDeviceTransferKeyPair(real);
    expectCode(() => createDeviceTransferKeyPair(mobile), 'OPERATION_FAILED');
    expectCode(
      () =>
        joinDeviceTransferAsSource(mobile, {
          userId: USER_ID,
          transferId: TRANSFER_ID,
          targetPublicKey: target.publicKey,
        }),
      'OPERATION_FAILED',
    );
    expectCode(
      () =>
        deviceTransferSessionForTarget(mobile, {
          userId: USER_ID,
          transferId: TRANSFER_ID,
          targetKeyPair: target,
          sourcePublicKey: target.publicKey,
        }),
      'OPERATION_FAILED',
    );
  });
});
