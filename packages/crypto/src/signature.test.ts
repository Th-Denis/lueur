/**
 * Tests de la signature des items, une par destinataire (signature.ts).
 */
import { describe, expect, it } from 'vitest';

import { toHex } from './bytes';
import {
  assertItemSignatureFields,
  encodeItemForSignature,
  signItemForRecipient,
  verifyItemForRecipient,
  type ItemSignatureFields,
  type RecipientGrant,
} from './signature';
import { flipBit, loadTestBackend } from './test-support';

const SENDER_SEED = new Uint8Array(32).fill(7);
const OTHER_SEED = new Uint8Array(32).fill(8);

/** Accès de Bob (destinataire). */
const BOB_GRANT: RecipientGrant = {
  recipientId: '0190f8f6-0000-7000-8000-0000000000bb',
  wrappedKey: new Uint8Array(80).fill(1),
};

/** Accès de l'expéditeur pour lui-même. */
const SENDER_GRANT: RecipientGrant = {
  recipientId: '0190f8f6-0000-7000-8000-0000000000aa',
  wrappedKey: new Uint8Array(80).fill(2),
};

/** Item de référence, entièrement déterministe. */
const FIELDS: ItemSignatureFields = {
  itemId: '0190f8f6-2c3a-7b1e-9a2b-3c4d5e6f7a8b',
  revision: 1,
  calendarId: '0190f8f6-0000-7000-8000-000000000001',
  senderId: '0190f8f6-0000-7000-8000-0000000000aa',
  revealLocal: '2026-12-01T00:00:00',
  mediaType: 'photo',
  photoHash: new Uint8Array(32).fill(0x11),
  thumbnailHash: new Uint8Array(32).fill(0x22),
};

describe('signItemForRecipient et verifyItemForRecipient', () => {
  it('acceptent la signature de l’expéditeur pour ce destinataire', async () => {
    // Arrange
    const sodium = await loadTestBackend();
    const sender = sodium.signSeedKeyPair(SENDER_SEED);

    // Act
    const signature = signItemForRecipient(sodium, FIELDS, BOB_GRANT, sender.privateKey);

    // Assert
    expect(signature).toHaveLength(64);
    expect(() => {
      verifyItemForRecipient(sodium, FIELDS, BOB_GRANT, signature, sender.publicKey);
    }).not.toThrow();
  });

  it('produisent la même signature pour le même item (Ed25519 déterministe)', async () => {
    // Pourquoi c'est une garantie : une signature dépendant d'un aléa
    // exposerait la clé privée en cas d'aléa faible ou réutilisé.
    const sodium = await loadTestBackend();
    const sender = sodium.signSeedKeyPair(SENDER_SEED);
    expect(signItemForRecipient(sodium, FIELDS, BOB_GRANT, sender.privateKey)).toEqual(
      signItemForRecipient(sodium, FIELDS, BOB_GRANT, sender.privateKey),
    );
  });

  it('gardent un encodage stable (format v1 figé)', async () => {
    // Une modification de l'encodage invaliderait toutes les signatures déjà
    // stockées : elle exige une nouvelle version de format.
    const sodium = await loadTestBackend();
    const encoded = encodeItemForSignature(sodium, FIELDS, BOB_GRANT);
    expect(toHex(sodium.genericHash(32, encoded))).toMatchInlineSnapshot(
      `"1edc982e0482f007c903a1a55070d0a7a5e2f8cfb5e9828ce051a5e003ba2c25"`,
    );
  });

  it('refusent la signature d’un destinataire présentée pour un autre', async () => {
    // Arrange : le serveur tente de réutiliser la signature de Bob pour
    // l'accès de l'expéditeur.
    const sodium = await loadTestBackend();
    const sender = sodium.signSeedKeyPair(SENDER_SEED);
    const bobSignature = signItemForRecipient(sodium, FIELDS, BOB_GRANT, sender.privateKey);

    // Act + Assert
    expect(() => {
      verifyItemForRecipient(sodium, FIELDS, SENDER_GRANT, bobSignature, sender.publicKey);
    }).toThrow(expect.objectContaining({ code: 'INVALID_SIGNATURE' }));
  });

  const fieldChanges: [string, Partial<ItemSignatureFields>][] = [
    ['l’item', { itemId: '0190f8f6-2c3a-7b1e-9a2b-3c4d5e6f7a8c' }],
    ['la révision', { revision: 2 }],
    ['le calendrier', { calendarId: '0190f8f6-0000-7000-8000-000000000002' }],
    ['l’expéditeur', { senderId: '0190f8f6-0000-7000-8000-0000000000ab' }],
    ['la date de révélation', { revealLocal: '2026-11-30T00:00:00' }],
    ['l’empreinte de la photo', { photoHash: flipBit(FIELDS.photoHash, 31, 7) }],
    ['l’empreinte de la miniature', { thumbnailHash: flipBit(FIELDS.thumbnailHash, 0) }],
    [
      'l’ordre des empreintes (miniature présentée comme photo)',
      { photoHash: FIELDS.thumbnailHash, thumbnailHash: FIELDS.photoHash },
    ],
  ];

  it.each(fieldChanges)('refusent un item dont %s a changé', async (_label, change) => {
    const sodium = await loadTestBackend();
    const sender = sodium.signSeedKeyPair(SENDER_SEED);
    const signature = signItemForRecipient(sodium, FIELDS, BOB_GRANT, sender.privateKey);
    expect(() => {
      verifyItemForRecipient(
        sodium,
        { ...FIELDS, ...change },
        BOB_GRANT,
        signature,
        sender.publicKey,
      );
    }).toThrow(expect.objectContaining({ code: 'INVALID_SIGNATURE' }));
  });

  const grantChanges: [string, Partial<RecipientGrant>][] = [
    ['le destinataire', { recipientId: SENDER_GRANT.recipientId }],
    [
      'la clé enveloppée (substitution par le serveur)',
      { wrappedKey: flipBit(BOB_GRANT.wrappedKey, 79, 7) },
    ],
    ['la longueur de la clé enveloppée', { wrappedKey: BOB_GRANT.wrappedKey.subarray(0, 79) }],
  ];

  it.each(grantChanges)('refusent un accès dont %s a changé', async (_label, change) => {
    const sodium = await loadTestBackend();
    const sender = sodium.signSeedKeyPair(SENDER_SEED);
    const signature = signItemForRecipient(sodium, FIELDS, BOB_GRANT, sender.privateKey);
    expect(() => {
      verifyItemForRecipient(
        sodium,
        FIELDS,
        { ...BOB_GRANT, ...change },
        signature,
        sender.publicKey,
      );
    }).toThrow(expect.objectContaining({ code: 'INVALID_SIGNATURE' }));
  });

  it('refusent la clé publique d’un autre utilisateur', async () => {
    const sodium = await loadTestBackend();
    const signature = signItemForRecipient(
      sodium,
      FIELDS,
      BOB_GRANT,
      sodium.signSeedKeyPair(SENDER_SEED).privateKey,
    );
    expect(() => {
      verifyItemForRecipient(
        sodium,
        FIELDS,
        BOB_GRANT,
        signature,
        sodium.signSeedKeyPair(OTHER_SEED).publicKey,
      );
    }).toThrow(expect.objectContaining({ code: 'INVALID_SIGNATURE' }));
  });

  it.each([0, 31, 63])('refusent une signature altérée à l’octet %i', async (index) => {
    const sodium = await loadTestBackend();
    const sender = sodium.signSeedKeyPair(SENDER_SEED);
    const signature = signItemForRecipient(sodium, FIELDS, BOB_GRANT, sender.privateKey);
    expect(() => {
      verifyItemForRecipient(
        sodium,
        FIELDS,
        BOB_GRANT,
        flipBit(signature, index),
        sender.publicKey,
      );
    }).toThrow(expect.objectContaining({ code: 'INVALID_SIGNATURE' }));
  });

  it.each([new Uint8Array(0), new Uint8Array(63), new Uint8Array(65), 'signature'])(
    'refusent une signature mal formée (%#)',
    async (signature) => {
      const sodium = await loadTestBackend();
      const sender = sodium.signSeedKeyPair(SENDER_SEED);
      expect(() => {
        verifyItemForRecipient(
          sodium,
          FIELDS,
          BOB_GRANT,
          signature as Uint8Array,
          sender.publicKey,
        );
      }).toThrow(expect.objectContaining({ code: 'INVALID_SIGNATURE' }));
    },
  );

  it('refusent des clés mal formées', async () => {
    const sodium = await loadTestBackend();
    expect(() => signItemForRecipient(sodium, FIELDS, BOB_GRANT, new Uint8Array(32))).toThrow(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    );
    expect(() => {
      verifyItemForRecipient(sodium, FIELDS, BOB_GRANT, new Uint8Array(64), new Uint8Array(31));
    }).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });
});

describe('encodeItemForSignature : validation des champs', () => {
  const invalidFields: [string, Partial<ItemSignatureFields>][] = [
    ['un identifiant d’item non canonique', { itemId: 'item-1' }],
    ['une révision nulle', { revision: 0 }],
    ['une révision non entière', { revision: 1.5 }],
    ['une révision au-delà de 2^32 − 1', { revision: 2 ** 32 }],
    ['un calendrier non canonique', { calendarId: 'CAL' }],
    ['un expéditeur non canonique', { senderId: '' }],
    ['une date avec fuseau', { revealLocal: '2026-12-01T00:00:00Z' }],
    ['une date sans secondes', { revealLocal: '2026-12-01T00:00' }],
    ['une date avec espace au lieu de T', { revealLocal: '2026-12-01 00:00:00' }],
    ['un mois impossible', { revealLocal: '2026-13-01T00:00:00' }],
    ['une date qui n’est pas une chaîne', { revealLocal: 20261201 as unknown as string }],
    ['un type de média inconnu', { mediaType: 'audio' as 'photo' }],
    ['une empreinte de photo trop courte', { photoHash: new Uint8Array(31) }],
    ['une empreinte de photo absente', { photoHash: undefined as unknown as Uint8Array }],
    ['une empreinte de miniature trop longue', { thumbnailHash: new Uint8Array(33) }],
  ];

  it.each(invalidFields)('refuse %s', async (_label, change) => {
    const sodium = await loadTestBackend();
    const fields = { ...FIELDS, ...change };
    expect(() => {
      assertItemSignatureFields(fields);
    }).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    expect(() => encodeItemForSignature(sodium, fields, BOB_GRANT)).toThrow(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    );
  });

  const invalidGrants: [string, RecipientGrant][] = [
    ['un destinataire non canonique', { recipientId: 'bob', wrappedKey: new Uint8Array(80) }],
    [
      'une clé enveloppée absente',
      { recipientId: BOB_GRANT.recipientId, wrappedKey: undefined as unknown as Uint8Array },
    ],
  ];

  it.each(invalidGrants)('refuse %s', async (_label, grant) => {
    const sodium = await loadTestBackend();
    expect(() => encodeItemForSignature(sodium, FIELDS, grant)).toThrow(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    );
  });
});
