/**
 * Vecteurs de test officiels : prouvent que l'implémentation libsodium
 * utilisée produit exactement les résultats attendus par les standards.
 *
 * Sources :
 * - Ed25519 : RFC 8032, section 7.1, TEST 1 et TEST 2 ;
 * - X25519 : RFC 7748, section 6.1 ;
 * - BLAKE2b : RFC 7693, annexe A ;
 * - XChaCha20-Poly1305 : draft-irtf-cfrg-xchacha-03, annexe A.3.1 ;
 * - Argon2id : comparaison avec une implémentation indépendante (@noble/hashes),
 *   car le vecteur de la RFC 9106 utilise un secret et des données associées
 *   que `crypto_pwhash` n'expose pas.
 */
import { argon2id } from '@noble/hashes/argon2.js';
import { blake2b } from '@noble/hashes/blake2.js';
import { describe, expect, it } from 'vitest';

import { fromHex, toHex, utf8 } from './bytes';
import { loadRawSodium, loadTestBackend } from './test-support';

describe('Ed25519 (RFC 8032, section 7.1)', () => {
  it('TEST 1 : clé publique et signature du message vide', async () => {
    // Arrange
    const sodium = await loadTestBackend();
    const seed = fromHex('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60');

    // Act
    const { publicKey, privateKey } = sodium.signSeedKeyPair(seed);
    const signature = sodium.signDetached(new Uint8Array(0), privateKey);

    // Assert
    expect(toHex(publicKey)).toBe(
      'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a',
    );
    expect(toHex(signature)).toBe(
      'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b',
    );
    expect(sodium.verifyDetached(signature, new Uint8Array(0), publicKey)).toBe(true);
  });

  it('TEST 2 : signature d’un message d’un octet', async () => {
    const sodium = await loadTestBackend();
    const { publicKey, privateKey } = sodium.signSeedKeyPair(
      fromHex('4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb'),
    );
    const signature = sodium.signDetached(fromHex('72'), privateKey);

    expect(toHex(publicKey)).toBe(
      '3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c',
    );
    expect(toHex(signature)).toBe(
      '92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00',
    );
  });
});

describe('X25519 (RFC 7748, section 6.1)', () => {
  it('dérive les clés publiques et le secret partagé attendus', async () => {
    // Arrange
    const sodium = await loadRawSodium();
    const alicePrivate = fromHex(
      '77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a',
    );
    const bobPrivate = fromHex('5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb');

    // Act
    const alicePublic = sodium.crypto_scalarmult_base(alicePrivate);
    const bobPublic = sodium.crypto_scalarmult_base(bobPrivate);

    // Assert
    expect(toHex(alicePublic)).toBe(
      '8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a',
    );
    expect(toHex(bobPublic)).toBe(
      'de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f',
    );
    const expectedShared = '4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742';
    expect(toHex(sodium.crypto_scalarmult(alicePrivate, bobPublic))).toBe(expectedShared);
    expect(toHex(sodium.crypto_scalarmult(bobPrivate, alicePublic))).toBe(expectedShared);
  });
});

describe('BLAKE2b (RFC 7693, annexe A)', () => {
  it('BLAKE2b-512("abc")', async () => {
    const sodium = await loadTestBackend();
    expect(toHex(sodium.genericHash(64, utf8('abc')))).toBe(
      'ba80a53f981c4d0d6a2797b69f12f6e94c212f14685ac4b74b12bb6fdbffa2d17d87c5392aab792dc252d5de4533cc9518d38aa8dbf1925ab92386edd4009923',
    );
  });

  it('BLAKE2b-256 avec clé, identique à une implémentation indépendante', async () => {
    const sodium = await loadTestBackend();
    const key = fromHex('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f');
    const message = utf8('Lueur : un calendrier de photos chiffrées');
    expect(toHex(sodium.genericHash(32, message, key))).toBe(
      toHex(blake2b(message, { dkLen: 32, key })),
    );
  });
});

describe('XChaCha20-Poly1305 (draft-irtf-cfrg-xchacha-03, annexe A.3.1)', () => {
  const plaintext = utf8(
    "Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.",
  );
  const additionalData = fromHex('50515253c0c1c2c3c4c5c6c7');
  const key = fromHex('808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f');
  const nonce = fromHex('404142434445464748494a4b4c4d4e4f5051525354555657');
  const expected =
    'bd6d179d3e83d43b9576579493c0e939572a1700252bfaccbed2902c21396cbb731c7f1b0b4aa6440bf3a82f4eda7e39ae64c6708c54c216cb96b72e1213b4522f8c9ba40db5d945b11b69b982c1bb9e3f3fac2bc369488f76b2383565d3fff921f9664c97637da9768812f615c68b13b52e' +
    'c0875924c1c7987947deafd8780acf49';

  it('chiffre exactement comme le vecteur officiel', async () => {
    const sodium = await loadRawSodium();
    const ciphertext = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
      plaintext,
      additionalData,
      null,
      nonce,
      key,
    );
    expect(toHex(ciphertext)).toBe(expected);
  });

  it('déchiffre le vecteur officiel', async () => {
    const sodium = await loadRawSodium();
    const decrypted = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
      null,
      fromHex(expected),
      additionalData,
      nonce,
      key,
    );
    expect(decrypted).toEqual(plaintext);
  });
});

describe('Argon2id (libsodium contre @noble/hashes)', () => {
  it('produit la même clé qu’une implémentation indépendante', async () => {
    // Arrange : paramètres réduits pour que l'implémentation JavaScript pure
    // reste rapide ; la conformité ne dépend pas de la taille des paramètres.
    const sodium = await loadTestBackend();
    const password = utf8('abaisser abandon abdiquer abeille');
    const salt = fromHex('0102030405060708090a0b0c0d0e0f10');
    const opsLimit = 2;
    const memLimitBytes = 8 * 1024 * 1024;

    // Act
    const fromSodium = sodium.pwhashArgon2id(32, password, salt, opsLimit, memLimitBytes);
    const fromNoble = argon2id(password, salt, {
      t: opsLimit,
      m: memLimitBytes / 1024,
      p: 1,
      dkLen: 32,
    });

    // Assert
    expect(toHex(fromSodium)).toBe(toHex(fromNoble));
  });
});
