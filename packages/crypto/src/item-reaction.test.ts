/**
 * Tests de la réaction chiffrée d'un destinataire sur une photo (ADR 0036, D2).
 *
 * Règles protégées :
 * - la réaction est remplie à 2 048 octets puis scellée deux fois (expéditeur
 *   et auteur) : les deux scellés font toujours 2 096 octets, quelle que soit
 *   la longueur du mot ou la présence d'un emoji (le serveur n'apprend rien) ;
 * - l'expéditeur et l'auteur ouvrent chacun leur copie, et seulement la leur ;
 * - la signature de l'auteur lie la réaction à l'item, à l'expéditeur, à
 *   l'auteur, à la révision et aux deux scellés ; rien n'est ouvert avant
 *   qu'elle soit vérifiée ;
 * - une ancienne révision (rejeu) est refusée ;
 * - la réaction est liée à la révision de la photo commentée : elle ne
 *   peut pas être reportée sur une version remplacée de la photo ;
 * - le retrait (« tombe ») est signé par l'auteur, avec un domaine distinct :
 *   une signature de réaction ne vaut pas tombe, et inversement ;
 * - un contenu ouvert qui n'a pas la forme produite par Lueur est refusé ;
 * - toute entrée invalide est refusée avant le moindre scellement.
 */
import { describe, expect, it } from 'vitest';

import { concatBytes, lengthPrefixed, uint32, utf8 } from './bytes';
import { DOMAIN } from './constants';
import { CryptoError } from './errors';
import {
  encodeItemReactionForSignature,
  encodeItemReactionRemovalForSignature,
  MAX_REACTION_COMMENT_BYTES,
  MAX_REACTION_COMMENT_CHARACTERS,
  MAX_REACTION_EMOJI_BYTES,
  MAX_REACTION_EMOJI_CHARACTERS,
  openItemReaction,
  SEALED_ITEM_REACTION_BYTES,
  sealItemReaction,
  signItemReactionRemoval,
  verifyItemReactionRemoval,
  type ItemReactionContent,
  type OpenItemReactionInput,
  type SealedItemReaction,
  type SealItemReactionInput,
  type VerifyItemReactionRemovalInput,
} from './item-reaction';
import { generateUserKeyPairs } from './keys';
import type { SodiumBackend } from './sodium/sodium-backend';
import { flipBit, loadTestBackend } from './test-support';

/** Identifiants fictifs (UUID canoniques). */
const ITEM_ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a8e';
const OTHER_ITEM_ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a9f';
const SENDER_ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const AUTHOR_ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a6c';
const OTHER_ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a7d';

/** Révision de la photo commentée. */
const ITEM_REVISION = 2;

/** Contexte valide commun aux tests. */
const CONTEXT = {
  itemId: ITEM_ID,
  itemRevision: ITEM_REVISION,
  senderId: SENDER_ID,
  authorId: AUTHOR_ID,
} as const;

/** Taille du bloc rempli, avant scellement (2 096 − 48). */
const PADDED_BYTES = 2048;

/** Révision utilisée par défaut. */
const REVISION = 3;

/**
 * Renvoie le code d'une `CryptoError` levée par `operation`.
 *
 * @param operation - Opération censée échouer.
 * @returns Le code de l'erreur.
 */
function errorCode(operation: () => unknown): string {
  try {
    operation();
  } catch (error) {
    if (error instanceof CryptoError) {
      return error.code;
    }
    throw error;
  }
  throw new Error('Aucune erreur levée.');
}

/**
 * Prépare un expéditeur, un auteur, une réaction scellée et les paramètres
 * d'ouverture de l'expéditeur.
 *
 * @param content - Contenu à sceller.
 * @returns libsodium, clés, paramètres de scellement, réaction et ouverture.
 */
async function setUp(content: ItemReactionContent = { emoji: '❤️', comment: 'Magnifique !' }) {
  const sodium = await loadTestBackend();
  const sender = generateUserKeyPairs(sodium);
  const author = generateUserKeyPairs(sodium);
  const sealInput: SealItemReactionInput = {
    context: CONTEXT,
    revision: REVISION,
    content,
    senderEncryptionPublicKey: sender.encryption.publicKey,
    authorEncryptionPublicKey: author.encryption.publicKey,
    authorSigningPrivateKey: author.signing.privateKey,
  };
  const reaction = sealItemReaction(sodium, sealInput);
  const senderInput: OpenItemReactionInput = {
    expected: CONTEXT,
    reaction,
    reader: 'sender',
    readerEncryptionKeyPair: sender.encryption,
    authorSigningPublicKey: author.signing.publicKey,
    minimumRevision: 1,
  };
  const authorInput: OpenItemReactionInput = {
    ...senderInput,
    reader: 'author',
    readerEncryptionKeyPair: author.encryption,
  };
  return { sodium, sender, author, sealInput, reaction, senderInput, authorInput };
}

type Context = Awaited<ReturnType<typeof setUp>>;

/**
 * Scelle un bloc arbitraire pour l'expéditeur et pour l'auteur, et le signe
 * comme le ferait l'auteur (pour tester le contrôle du remplissage).
 *
 * @param sodium - libsodium.
 * @param context - Clés et paramètres d'ouverture.
 * @param padded - Bloc à sceller à la place d'une réaction remplie.
 * @returns Les paramètres d'ouverture de l'expéditeur avec cette réaction forgée.
 */
function forgeReaction(
  sodium: SodiumBackend,
  context: Context,
  padded: Uint8Array,
): OpenItemReactionInput {
  const sealedForSender = sodium.boxSeal(padded, context.sender.encryption.publicKey);
  const sealedForAuthor = sodium.boxSeal(padded, context.author.encryption.publicKey);
  const message = encodeItemReactionForSignature(sodium, {
    context: CONTEXT,
    revision: REVISION,
    sealedForSender,
    sealedForAuthor,
  });
  const signature = sodium.signDetached(message, context.author.signing.privateKey);
  return {
    ...context.senderInput,
    reaction: { revision: REVISION, sealedForSender, sealedForAuthor, signature },
  };
}

/**
 * Construit un bloc rempli au format v1 (version, emoji, longueur du mot, mot).
 *
 * @param emoji - Octets de l'emoji.
 * @param comment - Octets du mot.
 * @param version - Premier octet (1 pour un bloc valide).
 * @returns Le bloc de 2 048 octets.
 */
function block(emoji: number[], comment: number[], version = 1): Uint8Array {
  const padded = new Uint8Array(PADDED_BYTES);
  padded[0] = version;
  padded[1] = emoji.length;
  padded.set(emoji, 2);
  new DataView(padded.buffer).setUint16(2 + emoji.length, comment.length, false);
  padded.set(comment, 4 + emoji.length);
  return padded;
}

/**
 * Enveloppe libsodium d'un compteur d'appels à `boxSealOpen`.
 *
 * @param sodium - Implémentation réelle.
 * @returns L'implémentation espionne et une fonction qui lit le compteur.
 */
function spyOnSealOpen(sodium: SodiumBackend): { spying: SodiumBackend; calls: () => number } {
  let count = 0;
  const spying: SodiumBackend = {
    ...sodium,
    boxSealOpen: (...args: Parameters<SodiumBackend['boxSealOpen']>) => {
      count += 1;
      return sodium.boxSealOpen(...args);
    },
  };
  return { spying, calls: () => count };
}

describe('sealItemReaction : aller-retour', () => {
  it('l’expéditeur et l’auteur ouvrent chacun leur copie avec le même contenu', async () => {
    // Arrange
    const context = await setUp();
    // Act
    const forSender = openItemReaction(context.sodium, context.senderInput);
    const forAuthor = openItemReaction(context.sodium, context.authorInput);
    // Assert
    expect(forSender).toEqual({ emoji: '❤️', comment: 'Magnifique !' });
    expect(forAuthor).toEqual(forSender);
    expect(context.reaction.revision).toBe(REVISION);
    expect(context.reaction.signature).toHaveLength(64);
  });

  it.each<[string, ItemReactionContent]>([
    ['un emoji seul', { emoji: '🎄', comment: null }],
    ['un mot seul', { emoji: null, comment: 'Merci Mamie' }],
    ['un emoji et un mot', { emoji: '😍', comment: 'Trop beau' }],
    ['un emoji composé par jointures (famille)', { emoji: '👨‍👩‍👧‍👦', comment: null }],
    ['un drapeau (paire d’indicateurs régionaux)', { emoji: '🇫🇷', comment: null }],
    ['un emoji avec couleur de peau', { emoji: '👍🏽', comment: null }],
    ['des accents et des espaces insécables', { emoji: null, comment: 'Été à Noël, très ému' }],
    ['8 emojis de 4 octets (32 octets, la limite)', { emoji: '😀'.repeat(8), comment: null }],
    [
      'un mot de 500 caractères, dont des emojis de 4 octets',
      { emoji: '🎁', comment: '🎁'.repeat(250) + 'é'.repeat(250) },
    ],
    ['un mot de 500 emojis de 4 octets (2 000 octets)', { emoji: null, comment: '🎁'.repeat(500) }],
  ])('restitue exactement %s, pour les deux lecteurs', async (_label, content) => {
    const context = await setUp(content);
    expect(openItemReaction(context.sodium, context.senderInput)).toEqual(content);
    expect(openItemReaction(context.sodium, context.authorInput)).toEqual(content);
  });

  it('ne révèle pas la longueur : scellés de 2 096 octets pour un emoji seul ou 500 caractères', async () => {
    // Arrange + Act
    const tiny = await setUp({ emoji: '👍', comment: null });
    const huge = await setUp({ emoji: '👨‍👩‍👧‍👦', comment: '🎁'.repeat(500) });
    // Assert
    expect(SEALED_ITEM_REACTION_BYTES).toBe(2096);
    for (const { reaction } of [tiny, huge]) {
      expect(reaction.sealedForSender).toHaveLength(SEALED_ITEM_REACTION_BYTES);
      expect(reaction.sealedForAuthor).toHaveLength(SEALED_ITEM_REACTION_BYTES);
    }
  });

  it('scelle différemment à chaque appel et pour chaque lecteur (paire éphémère neuve)', async () => {
    const context = await setUp();
    const again = sealItemReaction(context.sodium, context.sealInput);
    expect(again.sealedForSender).not.toEqual(context.reaction.sealedForSender);
    expect(again.sealedForAuthor).not.toEqual(context.reaction.sealedForAuthor);
    expect(context.reaction.sealedForSender).not.toEqual(context.reaction.sealedForAuthor);
  });
});

describe('sealItemReaction : entrées refusées', () => {
  it.each<[string, ItemReactionContent]>([
    ['un contenu vide (null et null)', { emoji: null, comment: null }],
    ['un emoji en chaîne vide', { emoji: '', comment: 'Bravo' }],
    ['un mot en chaîne vide', { emoji: '🎄', comment: '' }],
    ['un emoji de 9 points de code', { emoji: 'a'.repeat(9), comment: null }],
    ['9 emojis de 4 octets (36 octets)', { emoji: '😀'.repeat(9), comment: null }],
    ['un mot de 501 caractères', { emoji: null, comment: 'a'.repeat(501) }],
    ['une moitié de paire isolée dans l’emoji', { emoji: '\uD83C', comment: null }],
    ['une moitié de paire isolée dans le mot', { emoji: null, comment: 'ok \uDF84' }],
    ['un emoji non textuel', { emoji: 42 as unknown as string, comment: null }],
    ['un mot non textuel', { emoji: null, comment: undefined as unknown as string }],
  ])('refuse %s', async (_label, content) => {
    const context = await setUp();
    expect(
      errorCode(() => sealItemReaction(context.sodium, { ...context.sealInput, content })),
    ).toBe('INVALID_INPUT');
  });

  it('expose des limites cohérentes avec le format (8 points de code, 32 octets, 500 caractères)', () => {
    expect(MAX_REACTION_EMOJI_CHARACTERS).toBe(8);
    expect(MAX_REACTION_EMOJI_BYTES).toBe(32);
    expect(MAX_REACTION_COMMENT_CHARACTERS).toBe(500);
  });

  it('refuse un identifiant non canonique ou un auteur égal à l’expéditeur', async () => {
    const context = await setUp();
    const { sodium, sealInput } = context;
    const contexts = [
      { ...CONTEXT, itemId: ITEM_ID.toUpperCase() },
      { ...CONTEXT, senderId: 'expediteur' },
      { ...CONTEXT, authorId: `{${AUTHOR_ID}}` },
      { ...CONTEXT, authorId: SENDER_ID },
      { ...CONTEXT, itemRevision: 0 },
      { ...CONTEXT, itemRevision: 2 ** 32 },
      { ...CONTEXT, itemRevision: 1.5 },
    ];
    for (const badContext of contexts) {
      expect(errorCode(() => sealItemReaction(sodium, { ...sealInput, context: badContext }))).toBe(
        'INVALID_INPUT',
      );
    }
  });

  it.each([0, -1, 1.5, 2 ** 32, Number.NaN])('refuse la révision %s', async (revision) => {
    const context = await setUp();
    expect(
      errorCode(() => sealItemReaction(context.sodium, { ...context.sealInput, revision })),
    ).toBe('INVALID_INPUT');
  });

  it('accepte la révision maximale 2^32 − 1', async () => {
    const context = await setUp();
    const reaction = sealItemReaction(context.sodium, {
      ...context.sealInput,
      revision: 2 ** 32 - 1,
    });
    expect(openItemReaction(context.sodium, { ...context.senderInput, reaction })).toEqual({
      emoji: '❤️',
      comment: 'Magnifique !',
    });
  });

  it('refuse des clés de mauvaise taille, sans rien sceller', async () => {
    // Arrange : espion sur boxSeal pour prouver qu'aucun scellement n'a lieu.
    const context = await setUp();
    let sealCalls = 0;
    const spying: SodiumBackend = {
      ...context.sodium,
      boxSeal: (...args: Parameters<SodiumBackend['boxSeal']>) => {
        sealCalls += 1;
        return context.sodium.boxSeal(...args);
      },
    };
    const variants: Partial<SealItemReactionInput>[] = [
      { senderEncryptionPublicKey: new Uint8Array(31) },
      { authorEncryptionPublicKey: new Uint8Array(33) },
      { authorSigningPrivateKey: new Uint8Array(32) },
      { content: { emoji: null, comment: null } },
    ];
    // Act + Assert
    for (const variant of variants) {
      expect(errorCode(() => sealItemReaction(spying, { ...context.sealInput, ...variant }))).toBe(
        'INVALID_INPUT',
      );
    }
    expect(sealCalls).toBe(0);
  });

  it.each(['boxSeal', 'signDetached', 'genericHash'] as const)(
    'convertit une panne de libsodium (%s) en OPERATION_FAILED',
    async (method) => {
      const context = await setUp();
      const failing: SodiumBackend = {
        ...context.sodium,
        [method]: () => {
          throw new Error('panne');
        },
      };
      expect(errorCode(() => sealItemReaction(failing, context.sealInput))).toBe(
        'OPERATION_FAILED',
      );
    },
  );
});

describe('encodeItemReactionForSignature', () => {
  it('construit le message canonique documenté (domaine, champs préfixés, révision sur 4 octets)', async () => {
    // Arrange
    const { sodium, reaction } = await setUp();
    // Act
    const message = encodeItemReactionForSignature(sodium, {
      context: CONTEXT,
      revision: REVISION,
      sealedForSender: reaction.sealedForSender,
      sealedForAuthor: reaction.sealedForAuthor,
    });
    // Assert : reconstruit à la main, dans l'ordre de l'ADR 0036 (D2).
    const expected = concatBytes(
      lengthPrefixed(utf8('lueur/item-reaction/v1')),
      lengthPrefixed(utf8(ITEM_ID)),
      uint32(ITEM_REVISION),
      lengthPrefixed(utf8(SENDER_ID)),
      lengthPrefixed(utf8(AUTHOR_ID)),
      uint32(REVISION),
      lengthPrefixed(sodium.genericHash(32, reaction.sealedForSender)),
      lengthPrefixed(sodium.genericHash(32, reaction.sealedForAuthor)),
    );
    expect(message).toEqual(expected);
    expect(DOMAIN.itemReaction).toBe('lueur/item-reaction/v1');
    // Taille fixe : 4 champs texte, deux révisions, deux empreintes.
    expect(message).toHaveLength(4 + 22 + 3 * (4 + 36) + 2 * 4 + 2 * (4 + 32));
  });

  it('a un domaine distinct de tous les autres domaines de signature', () => {
    const domains = Object.values(DOMAIN);
    expect(domains.filter((domain) => domain === DOMAIN.itemReaction)).toHaveLength(1);
  });

  it('refuse un scellé de mauvaise taille', async () => {
    const { sodium, reaction } = await setUp();
    expect(
      errorCode(() =>
        encodeItemReactionForSignature(sodium, {
          context: CONTEXT,
          revision: REVISION,
          sealedForSender: reaction.sealedForSender,
          sealedForAuthor: reaction.sealedForAuthor.subarray(0, 2095),
        }),
      ),
    ).toBe('INVALID_INPUT');
  });
});

describe('openItemReaction : signature', () => {
  it('refuse un autre item, un autre expéditeur, un autre auteur ou une autre révision, sans rien ouvrir', async () => {
    // Arrange
    const context = await setUp();
    const { spying, calls } = spyOnSealOpen(context.sodium);
    const { senderInput, reaction } = context;
    const variants: OpenItemReactionInput[] = [
      { ...senderInput, expected: { ...CONTEXT, itemId: OTHER_ITEM_ID } },
      // Autre révision de la photo : réaction laissée sur une version remplacée.
      { ...senderInput, expected: { ...CONTEXT, itemRevision: ITEM_REVISION + 1 } },
      { ...senderInput, expected: { ...CONTEXT, itemRevision: ITEM_REVISION - 1 } },
      { ...senderInput, expected: { ...CONTEXT, senderId: OTHER_ID } },
      { ...senderInput, expected: { ...CONTEXT, authorId: OTHER_ID } },
      { ...senderInput, reaction: { ...reaction, revision: REVISION + 1 } },
      { ...senderInput, reaction: { ...reaction, revision: REVISION - 1 } },
    ];
    // Act + Assert
    for (const input of variants) {
      expect(errorCode(() => openItemReaction(spying, input))).toBe('INVALID_SIGNATURE');
    }
    expect(calls()).toBe(0);
  });

  it('refuse un bit inversé dans l’un ou l’autre scellé, ou dans la signature, sans rien ouvrir', async () => {
    const context = await setUp();
    const { spying, calls } = spyOnSealOpen(context.sodium);
    const { reaction } = context;
    const variants: SealedItemReaction[] = [
      { ...reaction, sealedForSender: flipBit(reaction.sealedForSender, 1000) },
      { ...reaction, sealedForSender: flipBit(reaction.sealedForSender, 0, 7) },
      // La copie de l'auteur est signée aussi : l'altérer invalide la
      // réaction même pour l'expéditeur, qui ne l'ouvre pas.
      { ...reaction, sealedForAuthor: flipBit(reaction.sealedForAuthor, 2095) },
      { ...reaction, signature: flipBit(reaction.signature, 10) },
      { ...reaction, signature: flipBit(reaction.signature, 63, 7) },
    ];
    for (const altered of variants) {
      for (const input of [context.senderInput, context.authorInput]) {
        expect(errorCode(() => openItemReaction(spying, { ...input, reaction: altered }))).toBe(
          'INVALID_SIGNATURE',
        );
      }
    }
    expect(calls()).toBe(0);
  });

  it('refuse des scellés échangés entre expéditeur et auteur', async () => {
    const context = await setUp();
    const { reaction } = context;
    const swapped: SealedItemReaction = {
      ...reaction,
      sealedForSender: reaction.sealedForAuthor,
      sealedForAuthor: reaction.sealedForSender,
    };
    expect(
      errorCode(() =>
        openItemReaction(context.sodium, { ...context.senderInput, reaction: swapped }),
      ),
    ).toBe('INVALID_SIGNATURE');
  });

  it('refuse une réaction de forme inattendue venue du serveur', async () => {
    const context = await setUp();
    const { spying, calls } = spyOnSealOpen(context.sodium);
    const { reaction } = context;
    const variants: unknown[] = [
      { ...reaction, signature: reaction.signature.subarray(0, 63) },
      { ...reaction, signature: new Uint8Array(65) },
      { ...reaction, signature: 'signature' },
      { ...reaction, signature: null },
      { ...reaction, sealedForSender: reaction.sealedForSender.subarray(0, 2095) },
      { ...reaction, sealedForAuthor: concatBytes(reaction.sealedForAuthor, Uint8Array.of(0)) },
      { ...reaction, sealedForSender: null },
      { ...reaction, revision: 0 },
      { ...reaction, revision: 2 ** 32 },
      { ...reaction, revision: '3' },
    ];
    for (const altered of variants) {
      expect(
        errorCode(() =>
          openItemReaction(spying, {
            ...context.senderInput,
            reaction: altered as SealedItemReaction,
          }),
        ),
      ).toBe('INVALID_SIGNATURE');
    }
    expect(calls()).toBe(0);
  });

  it('refuse une réaction signée par une autre clé que celle de l’auteur attendu', async () => {
    // Arrange : l'expéditeur lui-même (ou le serveur) ne peut pas signer au
    // nom de l'auteur.
    const context = await setUp();
    const { spying, calls } = spyOnSealOpen(context.sodium);
    const impostor = generateUserKeyPairs(context.sodium);
    // Act + Assert
    for (const key of [impostor.signing.publicKey, context.sender.signing.publicKey]) {
      expect(
        errorCode(() =>
          openItemReaction(spying, { ...context.senderInput, authorSigningPublicKey: key }),
        ),
      ).toBe('INVALID_SIGNATURE');
    }
    expect(calls()).toBe(0);
  });

  it('convertit une panne de libsodium à la vérification ou à l’empreinte en OPERATION_FAILED, jamais en succès', async () => {
    const context = await setUp();
    for (const method of ['verifyDetached', 'genericHash'] as const) {
      const failing: SodiumBackend = {
        ...context.sodium,
        [method]: () => {
          throw new Error('panne');
        },
      };
      expect(errorCode(() => openItemReaction(failing, context.senderInput))).toBe(
        'OPERATION_FAILED',
      );
    }
  });
});

describe('openItemReaction : révision', () => {
  it('refuse une révision plus ancienne que la dernière vue, accepte la même', async () => {
    const context = await setUp();
    const { spying, calls } = spyOnSealOpen(context.sodium);
    expect(
      errorCode(() =>
        openItemReaction(spying, { ...context.senderInput, minimumRevision: REVISION + 1 }),
      ),
    ).toBe('STALE_REVISION');
    expect(calls()).toBe(0);
    expect(
      openItemReaction(context.sodium, { ...context.senderInput, minimumRevision: REVISION }),
    ).toEqual({ emoji: '❤️', comment: 'Magnifique !' });
  });
});

describe('openItemReaction : ouverture et remplissage', () => {
  it('refuse d’ouvrir la copie de l’expéditeur avec les clés de l’auteur, et inversement', async () => {
    const context = await setUp();
    expect(
      errorCode(() =>
        openItemReaction(context.sodium, {
          ...context.senderInput,
          readerEncryptionKeyPair: context.author.encryption,
        }),
      ),
    ).toBe('DECRYPTION_FAILED');
    expect(
      errorCode(() =>
        openItemReaction(context.sodium, {
          ...context.authorInput,
          readerEncryptionKeyPair: context.sender.encryption,
        }),
      ),
    ).toBe('DECRYPTION_FAILED');
  });

  it('refuse qu’un autre destinataire ouvre la réaction (signature valide, mauvaise clé)', async () => {
    const context = await setUp();
    const stranger = generateUserKeyPairs(context.sodium);
    for (const input of [context.senderInput, context.authorInput]) {
      expect(
        errorCode(() =>
          openItemReaction(context.sodium, {
            ...input,
            readerEncryptionKeyPair: stranger.encryption,
          }),
        ),
      ).toBe('DECRYPTION_FAILED');
    }
  });

  it.each<[string, Uint8Array]>([
    ['une version 0', block([0x41], [], 0)],
    ['une version 2', block([0x41], [], 2)],
    [
      'une longueur d’emoji de 33 octets',
      (() => {
        const padded = new Uint8Array(PADDED_BYTES);
        padded[0] = 1;
        padded[1] = 33;
        padded.fill(0x61, 2, 35);
        return padded;
      })(),
    ],
    [
      'une longueur de mot de 2 013 octets',
      (() => {
        const padded = new Uint8Array(PADDED_BYTES);
        padded[0] = 1;
        new DataView(padded.buffer).setUint16(2, 2013, false);
        padded.fill(0x61, 4, 4 + 2013);
        return padded;
      })(),
    ],
    ['un emoji et un mot tous deux vides', block([], [])],
    [
      'un remplissage non nul après le mot',
      (() => {
        const padded = block([0x41], [0x42]);
        padded[2047] = 1;
        return padded;
      })(),
    ],
    ['un emoji en UTF-8 invalide', block([0xff], [])],
    ['un mot en UTF-8 invalide (séquence tronquée)', block([], [0xe2, 0x82])],
    ['un mot en UTF-8 invalide (moitié de paire encodée)', block([], [0xed, 0xa0, 0x80])],
    ['un emoji de 9 points de code (dans 32 octets)', block(new Array<number>(9).fill(0x61), [])],
    ['un mot de 501 caractères (dans 2 012 octets)', block([], new Array<number>(501).fill(0x61))],
  ])('refuse un contenu signé avec %s', async (_label, padded) => {
    const context = await setUp();
    const forged = forgeReaction(context.sodium, context, padded);
    expect(errorCode(() => openItemReaction(context.sodium, forged))).toBe('DECRYPTION_FAILED');
    expect(
      errorCode(() =>
        openItemReaction(context.sodium, {
          ...context.authorInput,
          reaction: forged.reaction,
        }),
      ),
    ).toBe('DECRYPTION_FAILED');
  });

  it('ouvre un bloc bien formé forgé de la même façon (contrôle du test)', async () => {
    const context = await setUp();
    const forged = forgeReaction(
      context.sodium,
      context,
      block([0xf0, 0x9f, 0x8e, 0x84], new Array<number>(500).fill(0x61)),
    );
    expect(openItemReaction(context.sodium, forged)).toEqual({
      emoji: '🎄',
      comment: 'a'.repeat(500),
    });
  });

  it('refuse un bloc ouvert de taille inattendue (défense en profondeur)', async () => {
    // Impossible avec libsodium (scellé de 2 096 octets signé → bloc de
    // 2 048), simulé par une implémentation fautive.
    const context = await setUp();
    const faulty: SodiumBackend = {
      ...context.sodium,
      boxSealOpen: () => new Uint8Array(PADDED_BYTES - 1),
    };
    expect(errorCode(() => openItemReaction(faulty, context.senderInput))).toBe(
      'DECRYPTION_FAILED',
    );
  });
});

describe('openItemReaction : paramètres de l’application', () => {
  it('refuse un lecteur inconnu', async () => {
    const context = await setUp();
    for (const reader of ['recipient', '', null, undefined]) {
      expect(
        errorCode(() =>
          openItemReaction(context.sodium, {
            ...context.senderInput,
            reader: reader as unknown as 'sender',
          }),
        ),
      ).toBe('INVALID_INPUT');
    }
  });

  it('refuse un contexte attendu, une révision minimale ou des clés mal formés', async () => {
    const context = await setUp();
    const { sodium, senderInput } = context;
    const variants: OpenItemReactionInput[] = [
      { ...senderInput, expected: { ...CONTEXT, itemId: 'x' } },
      { ...senderInput, expected: { ...CONTEXT, authorId: SENDER_ID } },
      { ...senderInput, expected: { ...CONTEXT, itemRevision: 0 } },
      { ...senderInput, minimumRevision: Number.NaN },
      { ...senderInput, minimumRevision: 0 },
      { ...senderInput, authorSigningPublicKey: new Uint8Array(31) },
      {
        ...senderInput,
        readerEncryptionKeyPair: {
          ...senderInput.readerEncryptionKeyPair,
          publicKey: new Uint8Array(31),
        },
      },
      {
        ...senderInput,
        readerEncryptionKeyPair: {
          ...senderInput.readerEncryptionKeyPair,
          privateKey: new Uint8Array(31),
        },
      },
    ];
    for (const input of variants) {
      expect(errorCode(() => openItemReaction(sodium, input))).toBe('INVALID_INPUT');
    }
  });
});

describe('invariant du format', () => {
  it('les limites en caractères tiennent toujours dans les limites en octets (4 octets par point de code)', () => {
    expect(MAX_REACTION_EMOJI_CHARACTERS * 4).toBeLessThanOrEqual(MAX_REACTION_EMOJI_BYTES);
    expect(MAX_REACTION_COMMENT_CHARACTERS * 4).toBeLessThanOrEqual(MAX_REACTION_COMMENT_BYTES);
  });
});

/**
 * Prépare la tombe (retrait signé) d'une réaction et ses paramètres de
 * vérification.
 *
 * @param revision - Révision de la tombe.
 * @returns libsodium, clés de l'auteur, signature et paramètres de vérification.
 */
async function setUpRemoval(revision = REVISION + 1) {
  const sodium = await loadTestBackend();
  const author = generateUserKeyPairs(sodium);
  const signature = signItemReactionRemoval(sodium, {
    context: CONTEXT,
    revision,
    authorSigningPrivateKey: author.signing.privateKey,
  });
  const verifyInput: VerifyItemReactionRemovalInput = {
    expected: CONTEXT,
    revision,
    signature,
    authorSigningPublicKey: author.signing.publicKey,
    minimumRevision: 1,
  };
  return { sodium, author, signature, verifyInput };
}

describe('retrait signé d’une réaction (tombe)', () => {
  it('vérifie la tombe signée par l’auteur (aller-retour)', async () => {
    // Arrange
    const { sodium, signature, verifyInput } = await setUpRemoval();
    // Act + Assert
    expect(signature).toHaveLength(64);
    expect(() => {
      verifyItemReactionRemoval(sodium, verifyInput);
    }).not.toThrow();
  });

  it('construit le message canonique documenté (domaine propre, champs préfixés, révisions sur 4 octets)', () => {
    // Act
    const message = encodeItemReactionRemovalForSignature({ context: CONTEXT, revision: 4 });
    // Assert : reconstruit à la main.
    const expected = concatBytes(
      lengthPrefixed(utf8('lueur/item-reaction-removal/v1')),
      lengthPrefixed(utf8(ITEM_ID)),
      uint32(ITEM_REVISION),
      lengthPrefixed(utf8(SENDER_ID)),
      lengthPrefixed(utf8(AUTHOR_ID)),
      uint32(4),
    );
    expect(message).toEqual(expected);
    expect(DOMAIN.itemReactionRemoval).toBe('lueur/item-reaction-removal/v1');
    expect(DOMAIN.itemReactionRemoval).not.toBe(DOMAIN.itemReaction);
    expect(Object.values(DOMAIN).filter((d) => d === DOMAIN.itemReactionRemoval)).toHaveLength(1);
  });

  it('refuse un contexte ou une révision invalides à l’encodage', () => {
    for (const fields of [
      { context: { ...CONTEXT, itemId: 'x' }, revision: 1 },
      { context: { ...CONTEXT, authorId: SENDER_ID }, revision: 1 },
      { context: { ...CONTEXT, itemRevision: 0 }, revision: 1 },
      { context: CONTEXT, revision: 0 },
    ]) {
      expect(errorCode(() => encodeItemReactionRemovalForSignature(fields))).toBe('INVALID_INPUT');
    }
  });

  it('une signature de réaction ne vaut pas tombe, et une tombe ne vaut pas réaction', async () => {
    // Arrange : réaction et tombe du même auteur, même contexte, même révision.
    const context = await setUp();
    const { sodium, reaction, author } = context;
    const removalSignature = signItemReactionRemoval(sodium, {
      context: CONTEXT,
      revision: REVISION,
      authorSigningPrivateKey: author.signing.privateKey,
    });
    // Act + Assert : la signature de la réaction présentée comme tombe…
    expect(
      errorCode(() => {
        verifyItemReactionRemoval(sodium, {
          expected: CONTEXT,
          revision: REVISION,
          signature: reaction.signature,
          authorSigningPublicKey: author.signing.publicKey,
          minimumRevision: 1,
        });
      }),
    ).toBe('INVALID_SIGNATURE');
    // … et la tombe présentée comme signature de réaction.
    expect(
      errorCode(() =>
        openItemReaction(sodium, {
          ...context.senderInput,
          reaction: { ...reaction, signature: removalSignature },
        }),
      ),
    ).toBe('INVALID_SIGNATURE');
  });

  it('refuse un autre item, une autre révision de photo, un autre expéditeur, un autre auteur ou une autre révision', async () => {
    const { sodium, verifyInput } = await setUpRemoval();
    const variants: VerifyItemReactionRemovalInput[] = [
      { ...verifyInput, expected: { ...CONTEXT, itemId: OTHER_ITEM_ID } },
      { ...verifyInput, expected: { ...CONTEXT, itemRevision: ITEM_REVISION + 1 } },
      { ...verifyInput, expected: { ...CONTEXT, senderId: OTHER_ID } },
      { ...verifyInput, expected: { ...CONTEXT, authorId: OTHER_ID } },
      { ...verifyInput, revision: verifyInput.revision + 1 },
      { ...verifyInput, revision: verifyInput.revision - 1 },
    ];
    for (const input of variants) {
      expect(
        errorCode(() => {
          verifyItemReactionRemoval(sodium, input);
        }),
      ).toBe('INVALID_SIGNATURE');
    }
  });

  it('refuse une tombe signée par une autre clé que celle de l’auteur attendu', async () => {
    const { sodium, verifyInput } = await setUpRemoval();
    const impostor = generateUserKeyPairs(sodium);
    expect(
      errorCode(() => {
        verifyItemReactionRemoval(sodium, {
          ...verifyInput,
          authorSigningPublicKey: impostor.signing.publicKey,
        });
      }),
    ).toBe('INVALID_SIGNATURE');
  });

  it('refuse une signature altérée ou mal formée, ou une révision du serveur mal formée', async () => {
    const { sodium, verifyInput, signature } = await setUpRemoval();
    const variants: unknown[] = [
      { ...verifyInput, signature: flipBit(signature, 0) },
      { ...verifyInput, signature: flipBit(signature, 63, 7) },
      { ...verifyInput, signature: signature.subarray(0, 63) },
      { ...verifyInput, signature: new Uint8Array(65) },
      { ...verifyInput, signature: 'signature' },
      { ...verifyInput, signature: null },
      { ...verifyInput, revision: 0 },
      { ...verifyInput, revision: 2 ** 32 },
      { ...verifyInput, revision: '4' },
    ];
    for (const input of variants) {
      expect(
        errorCode(() => {
          verifyItemReactionRemoval(sodium, input as VerifyItemReactionRemovalInput);
        }),
      ).toBe('INVALID_SIGNATURE');
    }
  });

  it('refuse une tombe plus ancienne que la dernière révision vue, accepte la même', async () => {
    const { sodium, verifyInput } = await setUpRemoval(4);
    expect(
      errorCode(() => {
        verifyItemReactionRemoval(sodium, { ...verifyInput, minimumRevision: 5 });
      }),
    ).toBe('STALE_REVISION');
    expect(() => {
      verifyItemReactionRemoval(sodium, { ...verifyInput, minimumRevision: 4 });
    }).not.toThrow();
  });

  it('refuse des paramètres de l’application mal formés, à la signature et à la vérification', async () => {
    const { sodium, author, verifyInput } = await setUpRemoval();
    const signInput = {
      context: CONTEXT,
      revision: 1,
      authorSigningPrivateKey: author.signing.privateKey,
    };
    const signVariants = [
      { ...signInput, authorSigningPrivateKey: new Uint8Array(32) },
      { ...signInput, revision: 0 },
      { ...signInput, revision: 2 ** 32 },
      { ...signInput, context: { ...CONTEXT, senderId: 'x' } },
      { ...signInput, context: { ...CONTEXT, authorId: SENDER_ID } },
      { ...signInput, context: { ...CONTEXT, itemRevision: 0 } },
    ];
    for (const input of signVariants) {
      expect(errorCode(() => signItemReactionRemoval(sodium, input))).toBe('INVALID_INPUT');
    }
    const verifyVariants: VerifyItemReactionRemovalInput[] = [
      { ...verifyInput, expected: { ...CONTEXT, itemId: 'x' } },
      { ...verifyInput, expected: { ...CONTEXT, authorId: SENDER_ID } },
      { ...verifyInput, expected: { ...CONTEXT, itemRevision: Number.NaN } },
      { ...verifyInput, minimumRevision: 0 },
      { ...verifyInput, authorSigningPublicKey: new Uint8Array(31) },
    ];
    for (const input of verifyVariants) {
      expect(
        errorCode(() => {
          verifyItemReactionRemoval(sodium, input);
        }),
      ).toBe('INVALID_INPUT');
    }
  });

  it('convertit une panne de libsodium en OPERATION_FAILED, jamais en succès', async () => {
    const { sodium, author, verifyInput } = await setUpRemoval();
    const failing = (method: 'signDetached' | 'verifyDetached'): SodiumBackend => ({
      ...sodium,
      [method]: () => {
        throw new Error('panne');
      },
    });
    expect(
      errorCode(() =>
        signItemReactionRemoval(failing('signDetached'), {
          context: CONTEXT,
          revision: 1,
          authorSigningPrivateKey: author.signing.privateKey,
        }),
      ),
    ).toBe('OPERATION_FAILED');
    expect(
      errorCode(() => {
        verifyItemReactionRemoval(failing('verifyDetached'), verifyInput);
      }),
    ).toBe('OPERATION_FAILED');
  });
});
