/**
 * Tests de l'API publique (api.ts) : chaque fonction est liée à
 * l'implémentation libsodium et l'initialisation n'a lieu qu'une fois.
 */
import { describe, expect, it } from 'vitest';

import { createLueurCrypto, loadLueurCrypto } from './api';
import { utf8 } from './bytes';
import { CryptoError } from './errors';
import * as packageEntry from './index';
import { loadTestBackend } from './test-support';

const ITEM_ID = '0190f8f6-2c3a-7b1e-9a2b-3c4d5e6f7a8b';
const USER_ID = '0190f8f6-0000-7000-8000-0000000000aa';

describe('loadLueurCrypto', () => {
  it('charge l’implémentation web une seule fois', async () => {
    const first = await loadLueurCrypto();
    expect(first.backendName).toBe('libsodium-wrappers-sumo');
    expect(await loadLueurCrypto()).toBe(first);
    expect(Object.isFrozen(first)).toBe(true);
  });
});

describe('createLueurCrypto', () => {
  it('enchaîne un envoi complet : clés, scellement, ouverture, empreintes, sauvegarde', async () => {
    // Arrange
    const crypto = createLueurCrypto(await loadTestBackend());
    const sender = crypto.generateUserKeyPairs();
    const recipient = crypto.generateUserKeyPairs();
    const recipientId = '0190f8f6-0000-7000-8000-0000000000bb';

    // Act : côté expéditeur, un seul appel chiffre, enveloppe et signe.
    const sealed = crypto.sealItem({
      itemId: ITEM_ID,
      revision: 1,
      calendarId: '0190f8f6-0000-7000-8000-000000000001',
      senderId: USER_ID,
      revealLocal: '2026-12-24T00:00:00',
      mediaType: 'photo',
      photo: utf8('photo'),
      thumbnail: utf8('mini'),
      recipients: [{ recipientId, encryptionPublicKey: recipient.encryption.publicKey }],
      senderSigningPrivateKey: sender.signing.privateKey,
    });

    // Assert : côté destinataire, ouverture vérifiée de la photo.
    const [grant] = sealed.grants;
    if (grant === undefined) {
      throw new Error('aucun accès scellé');
    }
    const photo = crypto.openItemMedia({
      fields: sealed.fields,
      grant,
      part: 'photo',
      envelope: sealed.photoEnvelope,
      recipientId,
      recipientEncryptionKeyPair: recipient.encryption,
      senderSigningPublicKey: sender.signing.publicKey,
      expected: { itemId: ITEM_ID, calendarId: sealed.fields.calendarId, senderId: USER_ID },
      minimumRevision: 1,
    });
    expect(photo).toEqual(utf8('photo'));
    crypto.wipe(photo);
    expect(photo.every((byte) => byte === 0)).toBe(true);

    // Empreintes et numéro de sécurité
    const mine = { userId: USER_ID, publicKeys: crypto.getPublicKeys(sender) };
    const theirs = { userId: recipientId, publicKeys: crypto.getPublicKeys(recipient) };
    expect(crypto.computeKeyFingerprint(theirs).groups).toHaveLength(6);
    expect(crypto.computeSafetyNumber(mine, theirs)).toEqual(
      crypto.computeSafetyNumber(theirs, mine),
    );

    // Phrase et sauvegarde
    const phrase = crypto.generateRecoveryPhrase().join(' ');
    expect(crypto.pickRecoveryPhraseCheck()).toHaveLength(3);
    const backup = crypto.createKeyBackup({
      keys: sender,
      recoveryPhrase: phrase,
      userId: USER_ID,
    });
    expect(
      crypto.restoreKeyBackup({
        backup,
        recoveryPhrase: crypto.normalizeRecoveryPhrase(phrase),
        userId: USER_ID,
      }),
    ).toEqual(sender);
  });

  it('chiffre et restaure une sauvegarde par passkey (ADR 0032)', async () => {
    // Arrange
    const crypto = createLueurCrypto(await loadTestBackend());
    const keys = crypto.generateUserKeyPairs();
    const input = {
      prfOutput: crypto.randomBytes(32),
      userId: '0190f8f6-0000-7000-8000-0000000000aa',
      credentialId: 'AAECAwQFBgcICQoLDA0ODw',
    };

    // Act
    const envelope = crypto.createPasskeyKeyBackup({ ...input, keys });

    // Assert
    expect(crypto.restorePasskeyKeyBackup({ ...input, envelope })).toEqual(keys);
  });

  it('n’expose aucune fonction élémentaire qui permettrait de déchiffrer sans vérifier', async () => {
    // Relecture de sécurité (N2) : seules sealItem et openItemMedia imposent
    // l'ordre signature → révision → empreinte → déchiffrement.
    const crypto = createLueurCrypto(await loadTestBackend());
    for (const name of [
      'encryptMedia',
      'decryptMedia',
      'generateContentKey',
      'wrapContentKey',
      'unwrapContentKey',
      'signItem',
      'verifyItem',
      'signItemForRecipient',
      'verifyItemForRecipient',
    ]) {
      expect(crypto).not.toHaveProperty(name);
    }
    expect(Object.keys(crypto).sort()).toEqual(
      [
        'backendName',
        'computeKeyFingerprint',
        'computeSafetyNumber',
        'createKeyBackup',
        // ADR 0032 : sauvegarde par passkey (chiffrement authentifié complet).
        'createPasskeyKeyBackup',
        // ADR 0047 : transfert des clés entre appareils (session, scellement,
        // ouverture et effacement complets).
        'createDeviceTransferKeyPair',
        'deviceTransferSessionForTarget',
        'joinDeviceTransferAsSource',
        'openDeviceTransfer',
        'sealDeviceTransfer',
        'wipeDeviceTransferSession',
        'extendItemGrant',
        'generateRecoveryPhrase',
        'generateUserKeyPairs',
        'getPublicKeys',
        'normalizeRecoveryPhrase',
        'openCalendarTitle',
        'openItemMedia',
        // ADR 0036 : réaction sur une photo (scellement et ouverture complets).
        'openItemReaction',
        'pickRecoveryPhraseCheck',
        'randomBytes',
        'restoreKeyBackup',
        'restorePasskeyKeyBackup',
        'sealCalendarTitle',
        'sealItem',
        'sealItemReaction',
        'signContactVerification',
        'signDeviceChallenge',
        'signItemReactionRemoval',
        'verifyContactVerification',
        'verifyItemReactionRemoval',
        'wipe',
      ].sort(),
    );
  });

  it('transfère les clés entre deux appareils (ADR 0047)', async () => {
    const crypto = createLueurCrypto(await loadTestBackend());
    const keys = crypto.generateUserKeyPairs();
    const userId = '0190f8f6-0000-7000-8000-0000000000aa';
    const transferId = '0190f8f6-0000-7000-8000-0000000000cc';
    const targetKeyPair = crypto.createDeviceTransferKeyPair();
    const source = crypto.joinDeviceTransferAsSource({
      userId,
      transferId,
      targetPublicKey: targetKeyPair.publicKey,
    });
    const target = crypto.deviceTransferSessionForTarget({
      userId,
      transferId,
      targetKeyPair,
      sourcePublicKey: source.sourcePublicKey,
    });
    expect(target.confirmationCode).toBe(source.confirmationCode);
    expect(crypto.openDeviceTransfer(target, crypto.sealDeviceTransfer(source, keys))).toEqual(
      keys,
    );
    crypto.wipeDeviceTransferSession(source);
    expect(source.key.every((byte) => byte === 0)).toBe(true);
  });

  it('le point d’entrée du paquet n’exporte aucune fonction élémentaire', () => {
    for (const name of [
      'encryptMedia',
      'decryptMedia',
      'generateContentKey',
      'hashMediaEnvelope',
      'wrapContentKey',
      'unwrapContentKey',
      'signItemForRecipient',
      'verifyItemForRecipient',
      'encodeItemForSignature',
      'sealItem',
      'openItemMedia',
      'sealCalendarTitle',
      'openCalendarTitle',
      'encodeCalendarTitleForSignature',
      'extendItemGrant',
      // ADR 0036 : seules les limites et la taille du scellé sont exportées.
      'sealItemReaction',
      'openItemReaction',
      'encodeItemReactionForSignature',
      'signItemReactionRemoval',
      'verifyItemReactionRemoval',
      'encodeItemReactionRemovalForSignature',
    ]) {
      expect(packageEntry).not.toHaveProperty(name);
    }
  });

  it('signe et revérifie la vérification d’un contact (étape 4c)', async () => {
    const crypto = createLueurCrypto(await loadTestBackend());
    const owner = crypto.generateUserKeyPairs();
    const statement = {
      ownerId: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
      contact: {
        userId: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a6c',
        publicKeys: crypto.getPublicKeys(crypto.generateUserKeyPairs()),
      },
    };
    const signature = crypto.signContactVerification(statement, owner.signing.privateKey);
    expect(crypto.verifyContactVerification(statement, signature, owner.signing.publicKey)).toBe(
      true,
    );
  });

  it('fournit l’aléa des identifiants et refuse une longueur absurde (étape 5c-1)', async () => {
    const crypto = createLueurCrypto(await loadTestBackend());
    const first = crypto.randomBytes(16);
    const second = crypto.randomBytes(16);
    expect(first).toHaveLength(16);
    expect(second).toHaveLength(16);
    // Deux tirages de 128 bits identiques trahiraient une source cassée.
    expect(first).not.toEqual(second);
    expect(crypto.randomBytes(1024)).toHaveLength(1024);
    for (const length of [0, -1, 1025, 1.5, Number.NaN]) {
      expect(() => crypto.randomBytes(length)).toThrow(RangeError);
    }
  });

  it('transforme une panne de la source d’aléa en CryptoError fermée, sans détail (étape 5c-1)', async () => {
    // Arrange : backend dont le générateur lève une erreur porteuse d'un détail.
    const backend = await loadTestBackend();
    const crypto = createLueurCrypto({
      ...backend,
      randomBytes: () => {
        throw new Error('détail interne du générateur');
      },
    });

    // Act
    let caught: unknown;
    try {
      crypto.randomBytes(16);
    } catch (error) {
      caught = error;
    }

    // Assert : code stable, message sans le détail d'origine.
    expect(caught).toBeInstanceOf(CryptoError);
    expect((caught as CryptoError).code).toBe('RANDOM_SOURCE_UNAVAILABLE');
    expect((caught as CryptoError).message).not.toContain('détail interne');
  });

  it('scelle puis ouvre le titre d’un calendrier (étape 5b)', async () => {
    const crypto = createLueurCrypto(await loadTestBackend());
    const owner = crypto.generateUserKeyPairs();
    const calendarId = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a8e';
    const ownerId = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
    const [copy] = crypto.sealCalendarTitle({
      calendarId,
      ownerId,
      titleRevision: 1,
      title: 'Avent de Mamie',
      members: [{ memberId: ownerId, encryptionPublicKey: owner.encryption.publicKey }],
      ownerSigningPrivateKey: owner.signing.privateKey,
    });
    if (copy === undefined) {
      throw new Error('Copie attendue.');
    }
    expect(
      crypto.openCalendarTitle({
        expected: { calendarId, ownerId },
        titleRevision: 1,
        copy,
        memberId: ownerId,
        memberEncryptionKeyPair: owner.encryption,
        ownerSigningPublicKey: owner.signing.publicKey,
        minimumTitleRevision: 1,
      }),
    ).toBe('Avent de Mamie');
  });

  it('scelle puis ouvre une réaction sur une photo, pour l’expéditeur et pour l’auteur (ADR 0036)', async () => {
    // Arrange
    const crypto = createLueurCrypto(await loadTestBackend());
    const sender = crypto.generateUserKeyPairs();
    const author = crypto.generateUserKeyPairs();
    const context = {
      itemId: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a8e',
      itemRevision: 2,
      senderId: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
      authorId: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a6c',
    };
    const content = { emoji: '🎄', comment: 'Merci !' };
    // Act
    const reaction = crypto.sealItemReaction({
      context,
      revision: 1,
      content,
      senderEncryptionPublicKey: sender.encryption.publicKey,
      authorEncryptionPublicKey: author.encryption.publicKey,
      authorSigningPrivateKey: author.signing.privateKey,
    });
    const open = (reader: 'sender' | 'author') =>
      crypto.openItemReaction({
        expected: context,
        reaction,
        reader,
        readerEncryptionKeyPair: reader === 'sender' ? sender.encryption : author.encryption,
        authorSigningPublicKey: author.signing.publicKey,
        minimumRevision: 1,
      });
    // Assert
    expect(open('sender')).toEqual(content);
    expect(open('author')).toEqual(content);
  });

  it('signe puis vérifie le retrait d’une réaction (tombe, ADR 0036)', async () => {
    // Arrange
    const crypto = createLueurCrypto(await loadTestBackend());
    const author = crypto.generateUserKeyPairs();
    const context = {
      itemId: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a8e',
      itemRevision: 2,
      senderId: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
      authorId: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a6c',
    };
    // Act
    const signature = crypto.signItemReactionRemoval({
      context,
      revision: 2,
      authorSigningPrivateKey: author.signing.privateKey,
    });
    const verify = (minimumRevision: number) => {
      crypto.verifyItemReactionRemoval({
        expected: context,
        revision: 2,
        signature,
        authorSigningPublicKey: author.signing.publicKey,
        minimumRevision,
      });
    };
    // Assert
    expect(signature).toHaveLength(64);
    expect(() => {
      verify(2);
    }).not.toThrow();
    expect(() => {
      verify(3);
    }).toThrow(expect.objectContaining({ code: 'STALE_REVISION' }));
  });

  it('refuse de publier des clés mal formées', async () => {
    const crypto = createLueurCrypto(await loadTestBackend());
    const keys = crypto.generateUserKeyPairs();
    expect(() =>
      crypto.getPublicKeys({
        ...keys,
        signing: { ...keys.signing, privateKey: new Uint8Array(32) },
      }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });
});
