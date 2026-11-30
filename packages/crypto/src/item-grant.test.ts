/**
 * Tests de `extendItemGrant` (étape 5c-2, ADR 0017) : accès à un item
 * existant donné à un destinataire ajouté après coup.
 *
 * Couvre : aller-retour (le nouveau destinataire ouvre la photo avec
 * `openItemMedia`), ordre des vérifications (accès de l'expéditeur, sa
 * signature, item attendu, révision) AVANT toute ouverture de clé, refus des
 * paramètres mal formés, et refus d'une clé enveloppée substituée par le
 * serveur.
 */
import { describe, expect, it, vi } from 'vitest';

import { CryptoError } from './errors';
import { openItemMedia, sealItem, type SealedGrant } from './item';
import { extendItemGrant, type ExtendItemGrantInput } from './item-grant';
import { wrapContentKey } from './key-wrapping';
import { generateUserKeyPairs, type UserKeyPairs } from './keys';
import { generateContentKey } from './media';
import type { SodiumBackend } from './sodium/sodium-backend';
import { flipBit, loadTestBackend } from './test-support';

const ITEM_ID = '0190f8f6-2c3a-7b1e-9a2b-3c4d5e6f7a8b';
const CALENDAR_ID = '0190f8f6-2c3a-7b1e-9a2b-3c4d5e6f7a8c';
const ALICE_ID = '0190f8f6-0000-7000-8000-0000000000aa';
const BOB_ID = '0190f8f6-0000-7000-8000-0000000000bb';
const PHOTO = Uint8Array.from({ length: 1024 }, (_, index) => index % 251);
const THUMBNAIL = Uint8Array.from({ length: 128 }, (_, index) => (index * 3) % 256);

/** Item scellé par Alice pour elle seule, et entrée de partage vers Bob. */
interface Scenario {
  readonly sodium: SodiumBackend;
  readonly alice: UserKeyPairs;
  readonly bob: UserKeyPairs;
  readonly photoEnvelope: Uint8Array;
  readonly input: ExtendItemGrantInput;
}

/**
 * Prépare un item de révision `revision` scellé par Alice pour elle-même.
 *
 * @param revision - Révision de l'item.
 * @returns Le scénario.
 */
async function setup(revision = 2): Promise<Scenario> {
  const sodium = await loadTestBackend();
  const alice = generateUserKeyPairs(sodium);
  const bob = generateUserKeyPairs(sodium);
  const sealed = sealItem(sodium, {
    itemId: ITEM_ID,
    revision,
    calendarId: CALENDAR_ID,
    senderId: ALICE_ID,
    revealLocal: '2026-12-01T00:00:00',
    mediaType: 'photo',
    photo: PHOTO,
    thumbnail: THUMBNAIL,
    recipients: [{ recipientId: ALICE_ID, encryptionPublicKey: alice.encryption.publicKey }],
    senderSigningPrivateKey: alice.signing.privateKey,
  });
  const [senderGrant] = sealed.grants;
  if (senderGrant === undefined) {
    throw new Error('Accès de l’expéditeur manquant.');
  }
  return {
    sodium,
    alice,
    bob,
    photoEnvelope: sealed.photoEnvelope,
    input: {
      expected: { itemId: ITEM_ID, calendarId: CALENDAR_ID, senderId: ALICE_ID },
      fields: sealed.fields,
      senderGrant,
      senderEncryptionKeyPair: alice.encryption,
      senderSigningKeyPair: alice.signing,
      minimumRevision: 1,
      recipient: { recipientId: BOB_ID, encryptionPublicKey: bob.encryption.publicKey },
    },
  };
}

/**
 * Vérifie qu'une opération lève une `CryptoError` du code attendu.
 *
 * @param action - Opération.
 * @param code - Code attendu.
 */
function expectCode(action: () => unknown, code: CryptoError['code']): void {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(CryptoError);
    expect((error as CryptoError).code).toBe(code);
    return;
  }
  throw new Error(`${code} attendu, aucune erreur levée`);
}

describe('extendItemGrant', () => {
  it('donne à Bob un accès qu’il ouvre avec openItemMedia, sans rechiffrer la photo', async () => {
    const { sodium, bob, alice, photoEnvelope, input } = await setup();

    const grant = extendItemGrant(sodium, input);

    expect(grant.recipientId).toBe(BOB_ID);
    expect(grant.wrappedKey).toHaveLength(80);
    expect(grant.signature).toHaveLength(64);
    const photo = openItemMedia(sodium, {
      expected: input.expected,
      fields: input.fields,
      grant,
      part: 'photo',
      envelope: photoEnvelope,
      recipientId: BOB_ID,
      recipientEncryptionKeyPair: bob.encryption,
      senderSigningPublicKey: alice.signing.publicKey,
      minimumRevision: 2,
    });
    expect(photo).toEqual(PHOTO);
  });

  it('accepte une révision égale à la révision minimale', async () => {
    const { sodium, input } = await setup(3);
    expect(() => extendItemGrant(sodium, { ...input, minimumRevision: 3 })).not.toThrow();
  });

  it('refuse une révision plus ancienne que la dernière vue (STALE_REVISION)', async () => {
    const { sodium, input } = await setup(2);
    expectCode(() => extendItemGrant(sodium, { ...input, minimumRevision: 3 }), 'STALE_REVISION');
  });

  it.each([
    ['revealLocal', { revealLocal: '2026-12-02T00:00:00' }],
    ['revision', { revision: 3 }],
    ['empreinte de la photo', { photoHash: new Uint8Array(32) }],
  ])('refuse des champs altérés par le serveur (%s) : INVALID_SIGNATURE', async (_label, patch) => {
    const { sodium, input } = await setup();
    expectCode(
      () => extendItemGrant(sodium, { ...input, fields: { ...input.fields, ...patch } }),
      'INVALID_SIGNATURE',
    );
  });

  it('refuse une clé enveloppée substituée par le serveur, avant de l’ouvrir', async () => {
    const { sodium, alice, input } = await setup();
    // Le serveur remplace la clé enveloppée par une clé qu'il connaît.
    const forged = wrapContentKey(sodium, generateContentKey(sodium), alice.encryption.publicKey);
    const unwrap = vi.spyOn(sodium, 'boxSealOpen');
    expectCode(
      () =>
        extendItemGrant(sodium, {
          ...input,
          senderGrant: { ...input.senderGrant, wrappedKey: forged },
        }),
      'INVALID_SIGNATURE',
    );
    expect(unwrap).not.toHaveBeenCalled();
  });

  it('refuse une signature altérée', async () => {
    const { sodium, input } = await setup();
    const senderGrant: SealedGrant = {
      ...input.senderGrant,
      signature: flipBit(input.senderGrant.signature, 0),
    };
    expectCode(() => extendItemGrant(sodium, { ...input, senderGrant }), 'INVALID_SIGNATURE');
  });

  it('refuse un accès qui n’est pas celui de l’expéditeur', async () => {
    const { sodium, input } = await setup();
    expectCode(
      () =>
        extendItemGrant(sodium, {
          ...input,
          senderGrant: { ...input.senderGrant, recipientId: BOB_ID },
        }),
      'INVALID_SIGNATURE',
    );
  });

  it.each([
    ['autre item', { itemId: '0190f8f6-2c3a-7b1e-9a2b-3c4d5e6f7a99' }],
    ['autre calendrier', { calendarId: '0190f8f6-2c3a-7b1e-9a2b-3c4d5e6f7a98' }],
  ])('refuse un item signé différent de celui attendu (%s)', async (_label, patch) => {
    const { sodium, input } = await setup();
    expectCode(
      () => extendItemGrant(sodium, { ...input, expected: { ...input.expected, ...patch } }),
      'INVALID_SIGNATURE',
    );
  });

  it('refuse une signature vérifiée avec une autre clé que celle de l’expéditeur', async () => {
    const { sodium, bob, input } = await setup();
    expectCode(
      () => extendItemGrant(sodium, { ...input, senderSigningKeyPair: bob.signing }),
      'INVALID_SIGNATURE',
    );
  });

  it('refuse une clé qui ne s’ouvre pas avec la paire fournie (DECRYPTION_FAILED)', async () => {
    const { sodium, bob, input } = await setup();
    expectCode(
      () => extendItemGrant(sodium, { ...input, senderEncryptionKeyPair: bob.encryption }),
      'DECRYPTION_FAILED',
    );
  });

  it('refuse de donner un accès à l’expéditeur lui-même', async () => {
    const { sodium, alice, input } = await setup();
    expectCode(
      () =>
        extendItemGrant(sodium, {
          ...input,
          recipient: { recipientId: ALICE_ID, encryptionPublicKey: alice.encryption.publicKey },
        }),
      'INVALID_INPUT',
    );
  });

  it.each([
    [
      'identifiant d’item attendu',
      (i: ExtendItemGrantInput) => ({ ...i, expected: { ...i.expected, itemId: 'x' } }),
    ],
    [
      'calendrier attendu',
      (i: ExtendItemGrantInput) => ({ ...i, expected: { ...i.expected, calendarId: 'x' } }),
    ],
    [
      'expéditeur attendu',
      (i: ExtendItemGrantInput) => ({ ...i, expected: { ...i.expected, senderId: 'x' } }),
    ],
    [
      'destinataire',
      (i: ExtendItemGrantInput) => ({ ...i, recipient: { ...i.recipient, recipientId: 'x' } }),
    ],
    [
      'clé publique du destinataire',
      (i: ExtendItemGrantInput) => ({
        ...i,
        recipient: { ...i.recipient, encryptionPublicKey: new Uint8Array(31) },
      }),
    ],
    ['révision minimale NaN', (i: ExtendItemGrantInput) => ({ ...i, minimumRevision: Number.NaN })],
    ['révision minimale 0', (i: ExtendItemGrantInput) => ({ ...i, minimumRevision: 0 })],
  ])('refuse un paramètre mal formé (%s) : INVALID_INPUT', async (_label, patch) => {
    const { sodium, input } = await setup();
    expectCode(() => extendItemGrant(sodium, patch(input)), 'INVALID_INPUT');
  });

  it('efface la clé de contenu même si la signature pour Bob échoue', async () => {
    const { sodium, input } = await setup();
    const wipe = vi.spyOn(sodium, 'wipe');
    vi.spyOn(sodium, 'signDetached').mockImplementationOnce(() => {
      throw new Error('panne simulée');
    });
    expect(() => extendItemGrant(sodium, input)).toThrow();
    expect(wipe).toHaveBeenCalledTimes(1);
  });
});
