/**
 * Tests de l'implémentation web de l'interface libsodium (backend.ts) : le
 * contrat commun aux deux plateformes est respecté.
 */
import { describe, expect, it } from 'vitest';

import { utf8 } from '../bytes';
import { loadSodiumBackend } from './backend';

describe('loadSodiumBackend (web)', () => {
  it('initialise libsodium une seule fois', async () => {
    const first = await loadSodiumBackend();
    expect(first.name).toBe('libsodium-wrappers-sumo');
    expect(await loadSodiumBackend()).toBe(first);
  });

  it('renvoie false, sans exception, pour une signature de mauvaise taille', async () => {
    // libsodium.js lève dans ce cas ; l'interface promet `false`.
    const sodium = await loadSodiumBackend();
    const { publicKey } = sodium.signKeyPair();
    expect(sodium.verifyDetached(new Uint8Array(10), utf8('message'), publicKey)).toBe(false);
  });

  it('efface un tampon avec sodium_memzero', async () => {
    const sodium = await loadSodiumBackend();
    const secret = Uint8Array.of(1, 2, 3);
    sodium.wipe(secret);
    expect(secret).toEqual(new Uint8Array(3));
  });

  it('lève une exception si une sealed box ne s’ouvre pas', async () => {
    const sodium = await loadSodiumBackend();
    const pair = sodium.boxKeyPair();
    expect(() => sodium.boxSealOpen(new Uint8Array(80), pair.publicKey, pair.privateKey)).toThrow();
  });
});
