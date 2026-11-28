/**
 * Vérifie que les tailles redéclarées dans constants.ts sont exactement celles
 * de libsodium (la version mobile n'exporte pas toutes les constantes).
 */
import { describe, expect, it } from 'vitest';

import {
  AEAD_KEY_BYTES,
  AEAD_NONCE_BYTES,
  AEAD_TAG_BYTES,
  BOX_PRIVATE_KEY_BYTES,
  BOX_PUBLIC_KEY_BYTES,
  BOX_SEED_BYTES,
  PWHASH_SALT_BYTES,
  SEALED_BOX_OVERHEAD_BYTES,
  SIGN_PRIVATE_KEY_BYTES,
  SIGN_PUBLIC_KEY_BYTES,
  SIGN_SEED_BYTES,
  SIGNATURE_BYTES,
} from './constants';
import { loadRawSodium } from './test-support';

describe('constantes de taille', () => {
  it('correspondent aux constantes de libsodium', async () => {
    const sodium = await loadRawSodium();
    expect({
      AEAD_KEY_BYTES,
      AEAD_NONCE_BYTES,
      AEAD_TAG_BYTES,
      BOX_PRIVATE_KEY_BYTES,
      BOX_PUBLIC_KEY_BYTES,
      BOX_SEED_BYTES,
      PWHASH_SALT_BYTES,
      SEALED_BOX_OVERHEAD_BYTES,
      SIGN_PRIVATE_KEY_BYTES,
      SIGN_PUBLIC_KEY_BYTES,
      SIGN_SEED_BYTES,
      SIGNATURE_BYTES,
    }).toEqual({
      AEAD_KEY_BYTES: sodium.crypto_aead_xchacha20poly1305_ietf_KEYBYTES,
      AEAD_NONCE_BYTES: sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES,
      AEAD_TAG_BYTES: sodium.crypto_aead_xchacha20poly1305_ietf_ABYTES,
      BOX_PRIVATE_KEY_BYTES: sodium.crypto_box_SECRETKEYBYTES,
      BOX_PUBLIC_KEY_BYTES: sodium.crypto_box_PUBLICKEYBYTES,
      BOX_SEED_BYTES: sodium.crypto_box_SEEDBYTES,
      PWHASH_SALT_BYTES: sodium.crypto_pwhash_SALTBYTES,
      SEALED_BOX_OVERHEAD_BYTES: sodium.crypto_box_SEALBYTES,
      SIGN_PRIVATE_KEY_BYTES: sodium.crypto_sign_SECRETKEYBYTES,
      SIGN_PUBLIC_KEY_BYTES: sodium.crypto_sign_PUBLICKEYBYTES,
      SIGN_SEED_BYTES: sodium.crypto_sign_SEEDBYTES,
      SIGNATURE_BYTES: sodium.crypto_sign_BYTES,
    });
  });
});
