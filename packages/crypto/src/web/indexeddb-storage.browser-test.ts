/**
 * Tests du coffre local dans un vrai navigateur (Chromium, Vitest en mode
 * navigateur) : IndexedDB conserve la clé AES-GCM non extractable, et le
 * coffre restitue les clés après réouverture de la base.
 *
 * Lancement : `pnpm --filter @lueur/crypto test:browser`.
 */
import { describe, expect, it } from 'vitest';

import { createLueurCrypto } from '../api';
import { loadSodiumBackend } from '../sodium/backend';
import { openBrowserKeyVault } from './index';
import { createIndexedDbKeyVaultStorage } from './indexeddb-storage';

/** Compte fictif. */
const USER_ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';

describe('coffre local dans le navigateur', () => {
  it('enregistre, relit, puis oublie les clés d’un compte', async () => {
    const crypto = createLueurCrypto(await loadSodiumBackend());
    const keys = crypto.generateUserKeyPairs();
    const vault = await openBrowserKeyVault();
    await vault.save(USER_ID, keys);

    // Nouveau coffre, nouvelle connexion à la base : les clés y sont toujours.
    const reopened = await openBrowserKeyVault();
    expect(await reopened.load(USER_ID)).toEqual(keys);

    await reopened.remove(USER_ID);
    expect(await reopened.load(USER_ID)).toBeNull();
  });

  it('conserve dans IndexedDB une clé non extractable', async () => {
    const crypto = createLueurCrypto(await loadSodiumBackend());
    const vault = await openBrowserKeyVault();
    await vault.save(USER_ID, crypto.generateUserKeyPairs());
    const record = await createIndexedDbKeyVaultStorage().get(USER_ID);
    expect(record?.wrappingKey).toBeInstanceOf(CryptoKey);
    expect(record?.wrappingKey.extractable).toBe(false);
    await expect(
      globalThis.crypto.subtle.exportKey('raw', record?.wrappingKey ?? ({} as CryptoKey)),
    ).rejects.toThrow();
    await vault.remove(USER_ID);
  });
});
