/**
 * Tests de l'enveloppement des clés de contenu (key-wrapping.ts).
 */
import { describe, expect, it } from 'vitest';

import { WRAPPED_KEY_BYTES, unwrapContentKey, wrapContentKey } from './key-wrapping';
import { generateUserKeyPairs } from './keys';
import { decryptMedia, encryptMedia, generateContentKey } from './media';
import { flipBit, loadTestBackend } from './test-support';

describe('wrapContentKey et unwrapContentKey', () => {
  it('permettent au destinataire, et à lui seul, de récupérer la clé', async () => {
    // Arrange
    const sodium = await loadTestBackend();
    const recipient = sodium.boxKeyPair();
    const stranger = sodium.boxKeyPair();
    const contentKey = generateContentKey(sodium);

    // Act
    const wrapped = wrapContentKey(sodium, contentKey, recipient.publicKey);

    // Assert
    expect(wrapped).toHaveLength(WRAPPED_KEY_BYTES);
    expect(unwrapContentKey(sodium, wrapped, recipient)).toEqual(contentKey);
    expect(() => unwrapContentKey(sodium, wrapped, stranger)).toThrow(
      expect.objectContaining({ code: 'DECRYPTION_FAILED' }),
    );
  });

  it('permet à l’expéditeur, aussi destinataire de son item, de relire sa photo', async () => {
    // Arrange : l'expéditeur enveloppe la clé pour Bob et pour lui-même
    // (specs, section 4, étape 4), avec ses vraies paires de clés.
    const sodium = await loadTestBackend();
    const sender = generateUserKeyPairs(sodium);
    const bob = generateUserKeyPairs(sodium);
    const contentKey = generateContentKey(sodium);
    const context = {
      itemId: '0190f8f6-2c3a-7b1e-9a2b-3c4d5e6f7a8b',
      revision: 1,
      part: 'photo' as const,
      contentKey,
    };
    const envelope = encryptMedia(sodium, Uint8Array.of(9, 8, 7), context);
    const forSender = wrapContentKey(sodium, contentKey, sender.encryption.publicKey);
    const forBob = wrapContentKey(sodium, contentKey, bob.encryption.publicKey);

    // Act
    const senderKey = unwrapContentKey(sodium, forSender, sender.encryption);

    // Assert : même clé que Bob, photo lisible, et aucun des deux ne peut
    // ouvrir l'enveloppe destinée à l'autre.
    expect(senderKey).toEqual(unwrapContentKey(sodium, forBob, bob.encryption));
    expect(decryptMedia(sodium, envelope, { ...context, contentKey: senderKey })).toEqual(
      Uint8Array.of(9, 8, 7),
    );
    expect(() => unwrapContentKey(sodium, forBob, sender.encryption)).toThrow(
      expect.objectContaining({ code: 'DECRYPTION_FAILED' }),
    );
    expect(() => unwrapContentKey(sodium, forSender, bob.encryption)).toThrow(
      expect.objectContaining({ code: 'DECRYPTION_FAILED' }),
    );
  });

  it('produit une enveloppe différente à chaque fois (clé éphémère)', async () => {
    const sodium = await loadTestBackend();
    const recipient = sodium.boxKeyPair();
    const contentKey = generateContentKey(sodium);
    expect(wrapContentKey(sodium, contentKey, recipient.publicKey)).not.toEqual(
      wrapContentKey(sodium, contentKey, recipient.publicKey),
    );
  });

  it.each([0, 40, WRAPPED_KEY_BYTES - 1])(
    'refuse une enveloppe altérée à l’octet %i',
    async (index) => {
      const sodium = await loadTestBackend();
      const recipient = sodium.boxKeyPair();
      const wrapped = wrapContentKey(sodium, generateContentKey(sodium), recipient.publicKey);
      expect(() => unwrapContentKey(sodium, flipBit(wrapped, index), recipient)).toThrow(
        expect.objectContaining({ code: 'DECRYPTION_FAILED' }),
      );
    },
  );

  it('refuse une enveloppe de mauvaise taille', async () => {
    const sodium = await loadTestBackend();
    const recipient = sodium.boxKeyPair();
    expect(() => unwrapContentKey(sodium, new Uint8Array(79), recipient)).toThrow(
      expect.objectContaining({ code: 'DECRYPTION_FAILED' }),
    );
  });

  it('refuse une sealed box valide qui ne contient pas 32 octets', async () => {
    // Arrange : enveloppe de la bonne taille totale mais construite à la main
    // autour d'un contenu de 32 octets, puis d'un faux backend qui renverrait
    // un contenu de 31 octets (défense en profondeur).
    const sodium = await loadTestBackend();
    const recipient = sodium.boxKeyPair();
    const wrapped = wrapContentKey(sodium, generateContentKey(sodium), recipient.publicKey);
    const shortOpen = { ...sodium, boxSealOpen: () => new Uint8Array(31) };

    // Act + Assert
    expect(() => unwrapContentKey(shortOpen, wrapped, recipient)).toThrow(
      expect.objectContaining({ code: 'DECRYPTION_FAILED' }),
    );
  });

  it('refuse des clés mal formées', async () => {
    const sodium = await loadTestBackend();
    const recipient = sodium.boxKeyPair();
    expect(() => wrapContentKey(sodium, new Uint8Array(31), recipient.publicKey)).toThrow(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    );
    expect(() => wrapContentKey(sodium, generateContentKey(sodium), new Uint8Array(31))).toThrow(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    );
    expect(() =>
      unwrapContentKey(sodium, new Uint8Array(WRAPPED_KEY_BYTES), {
        publicKey: recipient.publicKey,
        privateKey: new Uint8Array(1),
      }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });
});
