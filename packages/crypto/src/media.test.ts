/**
 * Tests du chiffrement des photos et miniatures (media.ts).
 */
import { describe, expect, it } from 'vitest';

import { AEAD_NONCE_BYTES, MAX_MEDIA_BYTES, MEDIA_FORMAT_VERSION } from './constants';
import {
  decryptMedia,
  encryptMedia,
  generateContentKey,
  hashMediaEnvelope,
  type MediaContext,
} from './media';
import type { SodiumBackend } from './sodium/sodium-backend';
import { flipBit, loadTestBackend } from './test-support';

const ITEM_ID = '0190f8f6-2c3a-7b1e-9a2b-3c4d5e6f7a8b';
const OTHER_ITEM_ID = '0190f8f6-2c3a-7b1e-9a2b-3c4d5e6f7a8c';
const PHOTO = Uint8Array.from({ length: 4096 }, (_, index) => index % 251);

/**
 * Prépare un contexte de chiffrement avec une clé neuve.
 *
 * @returns L'implémentation et le contexte d'une photo.
 */
async function setup(): Promise<{
  sodium: Awaited<ReturnType<typeof loadTestBackend>>;
  context: MediaContext;
}> {
  const sodium = await loadTestBackend();
  return {
    sodium,
    context: {
      itemId: ITEM_ID,
      revision: 1,
      part: 'photo',
      contentKey: generateContentKey(sodium),
    },
  };
}

describe('generateContentKey', () => {
  it('génère 32 octets différents à chaque appel', async () => {
    const sodium = await loadTestBackend();
    const first = generateContentKey(sodium);
    expect(first).toHaveLength(32);
    expect(generateContentKey(sodium)).not.toEqual(first);
  });
});

describe('encryptMedia et decryptMedia', () => {
  it('font l’aller-retour d’une photo', async () => {
    // Arrange
    const { sodium, context } = await setup();

    // Act
    const envelope = encryptMedia(sodium, PHOTO, context);

    // Assert
    expect(envelope[0]).toBe(MEDIA_FORMAT_VERSION);
    expect(envelope).toHaveLength(1 + AEAD_NONCE_BYTES + PHOTO.length + 16);
    expect(decryptMedia(sodium, envelope, context)).toEqual(PHOTO);
  });

  it('accepte un média vide et la miniature', async () => {
    const { sodium, context } = await setup();
    const thumbnail = { ...context, part: 'thumbnail' as const };
    expect(
      decryptMedia(sodium, encryptMedia(sodium, new Uint8Array(0), thumbnail), thumbnail),
    ).toEqual(new Uint8Array(0));
  });

  it('produit un chiffré différent à chaque fois (nonce aléatoire)', async () => {
    const { sodium, context } = await setup();
    expect(encryptMedia(sodium, PHOTO, context)).not.toEqual(encryptMedia(sodium, PHOTO, context));
  });

  it('ne laisse jamais le clair apparaître dans le chiffré', async () => {
    const { sodium, context } = await setup();
    const marker = new TextEncoder().encode('SECRET-PHOTO-CONTENT');
    const envelope = encryptMedia(sodium, marker, context);
    expect(Buffer.from(envelope).includes(Buffer.from(marker))).toBe(false);
  });

  it.each([
    ['la version', 0],
    ['le nonce', 1],
    ['le chiffré', 1 + AEAD_NONCE_BYTES + 10],
    ['l’étiquette', -1],
  ])('refuse un fichier dont %s a été altéré d’un bit', async (_label, position) => {
    // Arrange
    const { sodium, context } = await setup();
    const envelope = encryptMedia(sodium, PHOTO, context);
    const index = position < 0 ? envelope.length + position : position;

    // Act
    const tampered = flipBit(envelope, index);

    // Assert
    const expectedCode = index === 0 ? 'UNSUPPORTED_FORMAT_VERSION' : 'DECRYPTION_FAILED';
    expect(() => decryptMedia(sodium, tampered, context)).toThrow(
      expect.objectContaining({ code: expectedCode }),
    );
  });

  it('refuse le fichier d’un autre item (échange par le serveur)', async () => {
    const { sodium, context } = await setup();
    const envelope = encryptMedia(sodium, PHOTO, context);
    expect(() => decryptMedia(sodium, envelope, { ...context, itemId: OTHER_ITEM_ID })).toThrow(
      expect.objectContaining({ code: 'DECRYPTION_FAILED' }),
    );
  });

  it('refuse la photo d’une autre révision du même item (ancienne version rejouée)', async () => {
    // Arrange : la révision 1 a été remplacée par la révision 2.
    const { sodium, context } = await setup();
    const oldEnvelope = encryptMedia(sodium, PHOTO, context);

    // Act + Assert : la révision fait partie des données associées.
    expect(() => decryptMedia(sodium, oldEnvelope, { ...context, revision: 2 })).toThrow(
      expect.objectContaining({ code: 'DECRYPTION_FAILED' }),
    );
  });

  it('accepte la plus grande révision représentable (2^32 − 1)', async () => {
    const { sodium, context } = await setup();
    const last = { ...context, revision: 0xffffffff };
    expect(decryptMedia(sodium, encryptMedia(sodium, PHOTO, last), last)).toEqual(PHOTO);
  });

  it.each([
    ['0', 0],
    ['négative', -1],
    ['non entière (1,5)', 1.5],
    ['2^32', 2 ** 32],
    ['NaN', Number.NaN],
    ['sous forme de chaîne', '1'],
    ['absente', undefined],
  ])('refuse une révision %s', async (_label, revision) => {
    const { sodium, context } = await setup();
    const invalid = { ...context, revision } as unknown as MediaContext;
    expect(() => encryptMedia(sodium, PHOTO, invalid)).toThrow(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    );
    expect(() => decryptMedia(sodium, new Uint8Array(64), invalid)).toThrow(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    );
  });

  it('refuse une miniature présentée comme photo', async () => {
    const { sodium, context } = await setup();
    const envelope = encryptMedia(sodium, PHOTO, { ...context, part: 'thumbnail' });
    expect(() => decryptMedia(sodium, envelope, context)).toThrow(
      expect.objectContaining({ code: 'DECRYPTION_FAILED' }),
    );
  });

  it('refuse une autre clé', async () => {
    const { sodium, context } = await setup();
    const envelope = encryptMedia(sodium, PHOTO, context);
    expect(() =>
      decryptMedia(sodium, envelope, { ...context, contentKey: generateContentKey(sodium) }),
    ).toThrow(expect.objectContaining({ code: 'DECRYPTION_FAILED' }));
  });

  it.each([new Uint8Array(0), new Uint8Array(40), 'pas des octets'])(
    'refuse une enveloppe tronquée ou mal formée (%#)',
    async (envelope) => {
      const { sodium, context } = await setup();
      expect(() => decryptMedia(sodium, envelope as Uint8Array, context)).toThrow(
        expect.objectContaining({ code: 'DECRYPTION_FAILED' }),
      );
    },
  );

  it('refuse un média de plus de 25 Mio', async () => {
    const { sodium, context } = await setup();
    expect(() => encryptMedia(sodium, new Uint8Array(MAX_MEDIA_BYTES + 1), context)).toThrow(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    );
  });

  it.each([
    ['un identifiant non canonique', { itemId: ITEM_ID.toUpperCase() }],
    ['un rôle inconnu', { part: 'video' }],
    ['une clé trop courte', { contentKey: new Uint8Array(16) }],
  ])('refuse %s', async (_label, override) => {
    const { sodium, context } = await setup();
    const invalid = { ...context, ...override } as MediaContext;
    expect(() => encryptMedia(sodium, PHOTO, invalid)).toThrow(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    );
    expect(() => decryptMedia(sodium, new Uint8Array(64), invalid)).toThrow(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    );
  });

  it.each([2, 0xff])(
    'refuse une enveloppe de version future (%i) sans tenter de la déchiffrer',
    async (futureVersion) => {
      // Arrange : enveloppe v1 valide dont seul l'octet de version change, et
      // espion sur le déchiffrement AEAD.
      const { sodium, context } = await setup();
      const envelope = encryptMedia(sodium, PHOTO, context).slice();
      envelope[0] = futureVersion;
      let decryptAttempts = 0;
      const spying: SodiumBackend = {
        ...sodium,
        aeadDecrypt: (...args) => {
          decryptAttempts += 1;
          return sodium.aeadDecrypt(...args);
        },
      };

      // Act + Assert : le format est reconnu comme inconnu avant toute
      // opération cryptographique (aucun oracle sur un format non maîtrisé).
      expect(() => decryptMedia(spying, envelope, context)).toThrow(
        expect.objectContaining({ code: 'UNSUPPORTED_FORMAT_VERSION' }),
      );
      expect(decryptAttempts).toBe(0);
    },
  );

  it('tire un nonce différent pour la photo et la miniature d’un même item', async () => {
    // Arrange : même clé de contenu pour les deux rôles, comme en production.
    const { sodium, context } = await setup();
    const thumbnail = { ...context, part: 'thumbnail' as const };

    // Act
    const photoNonce = encryptMedia(sodium, PHOTO, context).subarray(1, 1 + AEAD_NONCE_BYTES);
    const thumbnailNonce = encryptMedia(sodium, PHOTO, thumbnail).subarray(1, 1 + AEAD_NONCE_BYTES);

    // Assert : une réutilisation de nonce avec la même clé exposerait le XOR
    // des deux clairs.
    expect(photoNonce).toHaveLength(AEAD_NONCE_BYTES);
    expect(photoNonce).not.toEqual(thumbnailNonce);
  });

  it('refuse un média qui n’est pas un tableau d’octets', async () => {
    const { sodium, context } = await setup();
    expect(() => encryptMedia(sodium, 'photo' as unknown as Uint8Array, context)).toThrow(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    );
  });
});

describe('hashMediaEnvelope', () => {
  it('renvoie l’empreinte BLAKE2b-256 de l’enveloppe complète', async () => {
    // Arrange
    const { sodium, context } = await setup();
    const envelope = encryptMedia(sodium, PHOTO, context);

    // Act
    const hash = hashMediaEnvelope(sodium, envelope);

    // Assert : 32 octets, déterministe, et sensible au dernier octet.
    expect(hash).toHaveLength(32);
    expect(hash).toEqual(sodium.genericHash(32, envelope));
    expect(hashMediaEnvelope(sodium, envelope)).toEqual(hash);
    expect(hashMediaEnvelope(sodium, flipBit(envelope, envelope.length - 1))).not.toEqual(hash);
  });

  it('refuse une valeur qui n’est pas un tableau d’octets', async () => {
    const sodium = await loadTestBackend();
    expect(() => hashMediaEnvelope(sodium, 'fichier' as unknown as Uint8Array)).toThrow(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    );
  });
});
