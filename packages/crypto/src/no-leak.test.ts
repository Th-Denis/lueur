/**
 * Tests de non-fuite : aucune erreur levée par les fonctions publiques de
 * `@lueur/crypto` ne contient d'octets de clé, de clair ni de phrase de
 * récupération (règle 5 du CLAUDE.md, `errors.ts`).
 *
 * Méthode : pour chaque chemin d'échec qui manipule un secret, on capture
 * l'erreur et on cherche le secret, sous ses écritures courantes (hexadécimal,
 * base64, liste décimale produite par `String(Uint8Array)`), dans tout ce qui
 * pourrait finir dans un journal ou dans Sentry : message, pile, propriétés
 * propres et cause éventuelle.
 *
 * Plusieurs tests utilisent une implémentation libsodium « bavarde », dont les
 * exceptions contiennent la clé : ils prouvent que `@lueur/crypto` ne relaie
 * jamais l'erreur d'origine (ni dans le message, ni en `cause`).
 */
import { describe, expect, it } from 'vitest';

import { toHex, utf8 } from './bytes';
import { CryptoError } from './errors';
import { openItemReaction, sealItemReaction } from './item-reaction';
import { unwrapContentKey, wrapContentKey } from './key-wrapping';
import { generateUserKeyPairs } from './keys';
import { decryptMedia, encryptMedia, generateContentKey, type MediaContext } from './media';
import { createKeyBackup, restoreKeyBackup, type KeyBackup } from './recovery';
import { signItemForRecipient } from './signature';
import type { SodiumBackend } from './sodium/sodium-backend';
import { loadTestBackend } from './test-support';

const ITEM_ID = '0190f8f6-2c3a-7b1e-9a2b-3c4d5e6f7a8b';
const USER_ID = '0190f8f6-0000-7000-8000-0000000000aa';

/** Phrase de test (mots de la liste française BIP39). */
const PHRASE_WORDS = [
  'abaisser',
  'abandon',
  'abdiquer',
  'abeille',
  'abolir',
  'aborder',
  'aboutir',
  'aboyer',
  'abrasif',
  'abreuver',
  'abriter',
  'abroger',
];

/**
 * Capture l'erreur levée par une fonction.
 *
 * @param action - Fonction censée échouer.
 * @returns L'erreur levée.
 */
function captureError(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  throw new Error('Une erreur était attendue.');
}

/**
 * Rassemble tout ce qu'une erreur pourrait exposer dans un journal.
 *
 * @param error - Erreur capturée.
 * @returns Message, pile, propriétés propres et cause, concaténés.
 */
function everythingLoggable(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }
  const ownProperties = JSON.stringify(error, Object.getOwnPropertyNames(error));
  return [error.message, error.stack ?? '', ownProperties, String(error.cause)].join('\n');
}

/**
 * Écritures courantes d'un secret, telles qu'elles apparaîtraient dans un texte.
 *
 * @param secret - Octets secrets.
 * @returns Hexadécimal, base64 et liste décimale.
 */
function writtenForms(secret: Uint8Array): string[] {
  return [toHex(secret), btoa(String.fromCharCode(...secret)), String(secret)];
}

/**
 * Vérifie qu'une erreur est une `CryptoError` sans cause et sans aucun secret.
 *
 * @param error - Erreur capturée.
 * @param secrets - Octets qui ne doivent jamais apparaître.
 * @param secretTexts - Textes qui ne doivent jamais apparaître.
 */
function expectCleanCryptoError(
  error: unknown,
  secrets: readonly Uint8Array[],
  secretTexts: readonly string[] = [],
): void {
  expect(error).toBeInstanceOf(CryptoError);
  expect((error as Error).cause).toBeUndefined();
  const loggable = everythingLoggable(error);
  for (const form of [...secrets.flatMap(writtenForms), ...secretTexts]) {
    expect(loggable).not.toContain(form);
  }
}

/**
 * Implémentation libsodium dont les exceptions contiennent les clés reçues :
 * le pire cas d'une bibliothèque bavarde.
 *
 * @param sodium - Implémentation réelle.
 * @param derivedKey - Clé renvoyée à la place d'Argon2id (évite une dérivation lente).
 * @returns L'implémentation bavarde.
 */
function leakyBackend(sodium: SodiumBackend, derivedKey: Uint8Array): SodiumBackend {
  return {
    ...sodium,
    aeadDecrypt: (_ciphertext, _additionalData, _nonce, key) => {
      throw new Error(`échec AEAD, clé ${toHex(key)}`);
    },
    boxSealOpen: (_ciphertext, _publicKey, privateKey) => {
      throw new Error(`échec sealed box, clé privée ${toHex(privateKey)}`);
    },
    pwhashArgon2id: (_keyLength, password) => {
      // La phrase (mot de passe) est effacée par l'appelant après usage : on
      // renvoie une clé fixe connue du test.
      expect(password.length).toBeGreaterThan(0);
      return derivedKey.slice();
    },
  };
}

describe('non-fuite des secrets dans les erreurs', () => {
  it('decryptMedia ne révèle ni la clé utilisée, ni la bonne clé, ni le clair', async () => {
    // Arrange
    const sodium = await loadTestBackend();
    const plaintext = utf8('photo très privée');
    const context: MediaContext = {
      itemId: ITEM_ID,
      revision: 1,
      part: 'photo',
      contentKey: generateContentKey(sodium),
    };
    const envelope = encryptMedia(sodium, plaintext, context);
    const wrongKey = generateContentKey(sodium);

    // Act
    const error = captureError(() =>
      decryptMedia(sodium, envelope, { ...context, contentKey: wrongKey }),
    );

    // Assert
    expectCleanCryptoError(error, [wrongKey, context.contentKey, plaintext]);
  });

  it('decryptMedia ne relaie pas l’erreur d’une libsodium qui citerait la clé', async () => {
    const sodium = await loadTestBackend();
    const context: MediaContext = {
      itemId: ITEM_ID,
      revision: 1,
      part: 'thumbnail',
      contentKey: generateContentKey(sodium),
    };
    const envelope = encryptMedia(sodium, Uint8Array.of(1, 2, 3), context);
    const error = captureError(() =>
      decryptMedia(leakyBackend(sodium, new Uint8Array(32)), envelope, context),
    );
    expectCleanCryptoError(error, [context.contentKey]);
    expect(error).toMatchObject({ code: 'DECRYPTION_FAILED' });
  });

  it('unwrapContentKey ne révèle ni la clé privée de l’inconnu, ni la clé de contenu', async () => {
    // Arrange
    const sodium = await loadTestBackend();
    const recipient = sodium.boxKeyPair();
    const stranger = sodium.boxKeyPair();
    const contentKey = generateContentKey(sodium);
    const wrapped = wrapContentKey(sodium, contentKey, recipient.publicKey);

    // Act
    const realError = captureError(() => unwrapContentKey(sodium, wrapped, stranger));
    const leakyError = captureError(() =>
      unwrapContentKey(leakyBackend(sodium, new Uint8Array(32)), wrapped, recipient),
    );

    // Assert
    expectCleanCryptoError(realError, [stranger.privateKey, recipient.privateKey, contentKey]);
    expectCleanCryptoError(leakyError, [recipient.privateKey, contentKey]);
  });

  it('unwrapContentKey ne révèle pas un contenu de sealed box de taille inattendue', async () => {
    const sodium = await loadTestBackend();
    const recipient = sodium.boxKeyPair();
    const unexpectedContent = sodium.randomBytes(31);
    const shortOpen = { ...sodium, boxSealOpen: () => unexpectedContent.slice() };
    const wrapped = wrapContentKey(sodium, generateContentKey(sodium), recipient.publicKey);
    const error = captureError(() => unwrapContentKey(shortOpen, wrapped, recipient));
    expectCleanCryptoError(error, [unexpectedContent, recipient.privateKey]);
  });

  it('les erreurs de taille de clé ne citent jamais les octets reçus', async () => {
    // Arrange : clés aléatoires d'une taille fausse, pour que leur écriture
    // soit reconnaissable si elle apparaissait dans le message.
    const sodium = await loadTestBackend();
    const shortContentKey = sodium.randomBytes(31);
    const shortSigningKey = sodium.randomBytes(63);
    const shortBoxPrivateKey = sodium.randomBytes(31);
    const keys = generateUserKeyPairs(sodium);
    const recipient = sodium.boxKeyPair();

    // Act
    const errors = [
      captureError(() =>
        encryptMedia(sodium, Uint8Array.of(1), {
          itemId: ITEM_ID,
          revision: 1,
          part: 'photo',
          contentKey: shortContentKey,
        }),
      ),
      captureError(() => wrapContentKey(sodium, shortContentKey, recipient.publicKey)),
      captureError(() =>
        unwrapContentKey(sodium, new Uint8Array(80), {
          publicKey: recipient.publicKey,
          privateKey: shortBoxPrivateKey,
        }),
      ),
      captureError(() =>
        signItemForRecipient(
          sodium,
          {
            itemId: ITEM_ID,
            revision: 1,
            calendarId: '0190f8f6-0000-7000-8000-000000000001',
            senderId: USER_ID,
            revealLocal: '2026-12-01T00:00:00',
            mediaType: 'photo',
            photoHash: new Uint8Array(32),
            thumbnailHash: new Uint8Array(32),
          },
          { recipientId: USER_ID, wrappedKey: new Uint8Array(80) },
          shortSigningKey,
        ),
      ),
      captureError(() =>
        createKeyBackup(sodium, {
          keys: { ...keys, signing: { ...keys.signing, privateKey: shortSigningKey } },
          recoveryPhrase: PHRASE_WORDS.join(' '),
          userId: USER_ID,
        }),
      ),
    ];

    // Assert
    for (const error of errors) {
      expect(error).toMatchObject({ code: 'INVALID_INPUT' });
      expectCleanCryptoError(error, [
        shortContentKey,
        shortSigningKey,
        shortBoxPrivateKey,
        keys.encryption.privateKey,
      ]);
    }
  });

  it('restoreKeyBackup ne révèle ni la clé dérivée, ni la phrase, ni un de ses mots', async () => {
    // Arrange : clé dérivée fixée par l'implémentation bavarde (pas
    // d'Argon2id réel), sauvegarde de taille et de version valides.
    const sodium = await loadTestBackend();
    const derivedKey = sodium.randomBytes(32);
    const envelope = new Uint8Array(1 + 24 + 128 + 16);
    envelope[0] = 1;
    const backup: KeyBackup = {
      envelope,
      kdfParams: {
        algorithm: 'argon2id13',
        opsLimit: 3,
        memLimitBytes: 64 * 1024 * 1024,
        salt: sodium.randomBytes(16),
      },
    };
    const phrase = PHRASE_WORDS.join(' ');

    // Act
    const error = captureError(() =>
      restoreKeyBackup(leakyBackend(sodium, derivedKey), {
        backup,
        recoveryPhrase: phrase,
        userId: USER_ID,
      }),
    );

    // Assert
    expect(error).toMatchObject({ code: 'DECRYPTION_FAILED' });
    expectCleanCryptoError(error, [derivedKey, utf8(phrase)], [phrase, ...PHRASE_WORDS]);
  });
  it('openItemReaction ne révèle ni la clé privée du lecteur, ni le mot, ni l’emoji (ADR 0036)', async () => {
    // Arrange : réaction valide ; un lecteur qui n'est pas destinataire, puis
    // une libsodium bavarde qui citerait la clé privée du vrai lecteur.
    const sodium = await loadTestBackend();
    const sender = generateUserKeyPairs(sodium);
    const author = generateUserKeyPairs(sodium);
    const stranger = generateUserKeyPairs(sodium);
    const context = {
      itemId: ITEM_ID,
      itemRevision: 1,
      senderId: USER_ID,
      authorId: '0190f8f6-0000-7000-8000-0000000000bb',
    };
    const comment = 'mot très privé pour Mamie';
    const emoji = '🤫';
    const reaction = sealItemReaction(sodium, {
      context,
      revision: 1,
      content: { emoji, comment },
      senderEncryptionPublicKey: sender.encryption.publicKey,
      authorEncryptionPublicKey: author.encryption.publicKey,
      authorSigningPrivateKey: author.signing.privateKey,
    });
    const openInput = {
      expected: context,
      reaction,
      reader: 'sender' as const,
      readerEncryptionKeyPair: sender.encryption,
      authorSigningPublicKey: author.signing.publicKey,
      minimumRevision: 1,
    };

    // Act
    const strangerError = captureError(() =>
      openItemReaction(sodium, { ...openInput, readerEncryptionKeyPair: stranger.encryption }),
    );
    const leakyError = captureError(() =>
      openItemReaction(leakyBackend(sodium, new Uint8Array(32)), openInput),
    );

    // Assert
    for (const error of [strangerError, leakyError]) {
      expect(error).toMatchObject({ code: 'DECRYPTION_FAILED' });
      expectCleanCryptoError(
        error,
        [stranger.encryption.privateKey, sender.encryption.privateKey, utf8(comment)],
        [comment, emoji],
      );
    }
  });
});
