/**
 * Tests des réactions dans le navigateur (ADR 0036, D2.5–D2.6), avec la
 * VRAIE implémentation libsodium (`loadLueurCrypto`) : aucune doublure de la
 * cryptographie.
 *
 * Règles protégées :
 * - accord des constantes : `SEALED_ITEM_REACTION_BYTES` et
 *   `MAX_REACTION_COMMENT_CHARACTERS` de `@lueur/core` (Zod, sans
 *   dépendance crypto) égales à celles de `@lueur/crypto` (format chiffré) ;
 * - aller-retour : une réaction scellée par `sealReaction` passe le schéma
 *   Zod de l'action serveur et se rouvre à l'identique par `openReaction`,
 *   pour l'AUTEUR (sa copie) comme pour l'EXPÉDITEUR (la sienne) ; aucune
 *   valeur envoyée ne contient le mot en clair ;
 * - la révision de la PHOTO est signée : une réaction signée pour une autre
 *   révision de la photo (photo remplacée) est refusée ;
 * - échec fermé : un autre destinataire n'ouvre rien ; l'expéditeur
 *   n'ouvre pas la copie de l'auteur ; une réaction déplacée vers une autre
 *   photo, un autre expéditeur ou un autre auteur, une révision annoncée
 *   différente de celle signée, une clé de signature d'un autre compte, un
 *   scellé ou une signature altérés d'un seul bit, une valeur base64url
 *   illisible → refus, jamais un contenu ;
 * - tombe (retrait signé) : `signReactionRemoval` produit une entrée
 *   acceptée par Zod ; `openReaction` rend `null` pour une tombe authentique ;
 *   signature de retrait falsifiée, d'un autre compte, d'une autre photo ou
 *   d'une autre révision de photo, signature d'une RÉACTION présentée comme
 *   tombe (domaines distincts) → refus ; tombe plus ancienne que le plancher
 *   → `STALE_REVISION` ; une réaction antérieure à la tombe, rejouée après
 *   elle, est refusée ;
 * - cycle réagir → modifier → retirer → réagir : révisions 1, 2, 3, 4, chacune
 *   ouverte avec le plancher de la précédente ;
 * - mémoire des révisions : préfixe versionné propre, clé par compte, photo,
 *   RÉVISION DE PHOTO et auteur ; jamais de retour en arrière.
 */
import {
  base64UrlToBytes,
  bytesToBase64Url,
  itemReactionDeletionInputSchema,
  itemReactionInputSchema,
  MAX_REACTION_COMMENT_CHARACTERS as CORE_MAX_COMMENT_CHARACTERS,
  SEALED_ITEM_REACTION_BYTES as CORE_SEALED_BYTES,
} from '@lueur/core';
import {
  CryptoError,
  loadLueurCrypto,
  MAX_REACTION_COMMENT_CHARACTERS as CRYPTO_MAX_COMMENT_CHARACTERS,
  SEALED_ITEM_REACTION_BYTES as CRYPTO_SEALED_BYTES,
  type ItemReactionContent,
  type ItemReactionContext,
  type LueurCrypto,
  type UserKeyPairs,
} from '@lueur/crypto';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  TITLE_REVISION_PREFIX,
  type KeyValueStorage,
} from '../../calendars/interface/title-copies';
import type { StoredReaction } from '../application/ports';
import {
  createReactionRevisionMemory,
  openReaction,
  REACTION_REVISION_PREFIX,
  reactionMemoryKey,
  sealReaction,
  signReactionRemoval,
  type EncodedReactionInput,
  type EncodedReactionRemovalInput,
  type OpenReactionInput,
  type SealReactionInput,
} from './reaction-copies';

/** Comptes et photos de test (UUID canoniques). */
const OWNER_ID = '0190f0f0-0000-7000-8000-000000000001';
const BEA_ID = '0190f0f0-0000-7000-8000-0000000000c2';
const MARC_ID = '0190f0f0-0000-7000-8000-0000000000c3';
const ITEM_ID = '0190f0f0-0000-7000-8000-0000000000e1';
const OTHER_ITEM_ID = '0190f0f0-0000-7000-8000-0000000000e2';
/** Mot de test, reconnaissable dans une valeur envoyée. */
const SECRET_WORD = 'Magnifique souvenir à Étretat';
/** Contenu de test (emoji de la palette et mot). */
const CONTENT: ItemReactionContent = { emoji: '❤️', comment: SECRET_WORD };
/** Contexte par défaut : Béa réagit à la révision 1 d'une photo du propriétaire. */
const CONTEXT: ItemReactionContext = {
  itemId: ITEM_ID,
  itemRevision: 1,
  senderId: OWNER_ID,
  authorId: BEA_ID,
};

let crypto: LueurCrypto;
let owner: UserKeyPairs;
let bea: UserKeyPairs;
let marc: UserKeyPairs;

beforeAll(async () => {
  crypto = await loadLueurCrypto();
  owner = crypto.generateUserKeyPairs();
  bea = crypto.generateUserKeyPairs();
  marc = crypto.generateUserKeyPairs();
});

/**
 * Saisie de scellement par défaut.
 *
 * @param overrides - Champs à remplacer.
 * @returns La saisie.
 */
function sealInput(overrides: Partial<SealReactionInput> = {}): SealReactionInput {
  return {
    context: CONTEXT,
    revision: 1,
    content: CONTENT,
    senderEncryptionPublicKey: owner.encryption.publicKey,
    authorKeys: bea,
    ...overrides,
  };
}

/**
 * Réaction telle que la base la rendrait après l'écriture.
 *
 * @param encoded - Entrée envoyée à l'action serveur.
 * @param authorId - Auteur enregistré par la base (compte de la session).
 * @returns La réaction stockée.
 */
function stored(encoded: EncodedReactionInput, authorId = BEA_ID): StoredReaction {
  return {
    itemId: encoded.itemId,
    authorId,
    revision: encoded.revision,
    sealedForSender: encoded.sealedForSender,
    sealedForAuthor: encoded.sealedForAuthor,
    signature: encoded.signature,
  };
}

/**
 * Tombe telle que la base la rendrait après un retrait.
 *
 * @param removal - Entrée envoyée à l'action de retrait.
 * @param authorId - Auteur enregistré par la base.
 * @returns La tombe stockée (scellés `null`).
 */
function storedTombstone(removal: EncodedReactionRemovalInput, authorId = BEA_ID): StoredReaction {
  return {
    itemId: removal.itemId,
    authorId,
    revision: removal.revision,
    sealedForSender: null,
    sealedForAuthor: null,
    signature: removal.signature,
  };
}

/**
 * Ouverture par l'expéditeur, par défaut avec le bon contexte et la clé de Béa.
 *
 * @param reaction - Réaction stockée.
 * @param overrides - Champs à remplacer.
 * @returns L'entrée d'ouverture.
 */
function asSender(
  reaction: StoredReaction,
  overrides: Partial<OpenReactionInput> = {},
): OpenReactionInput {
  return {
    stored: reaction,
    expected: CONTEXT,
    reader: 'sender',
    readerKeys: owner,
    authorSigningPublicKey: bea.signing.publicKey,
    minimumRevision: 1,
    ...overrides,
  };
}

/**
 * Inverse un bit d'une valeur base64url.
 *
 * @param value - Valeur encodée (jamais `null` dans ces tests).
 * @param index - Octet à altérer.
 * @returns La valeur altérée, réencodée.
 */
function flipBit(value: string | null, index = 0): string {
  const bytes = value === null ? null : base64UrlToBytes(value);
  if (bytes === null) {
    throw new Error('valeur de test invalide');
  }
  bytes[index] = (bytes[index] ?? 0) ^ 0x01;
  return bytesToBase64Url(bytes);
}

/**
 * Code de l'erreur levée par une ouverture.
 *
 * @param input - Entrée d'ouverture.
 * @returns Le code `CryptoError`, ou `aucune` si rien n'a été levé.
 */
function openFailure(input: OpenReactionInput): string {
  try {
    openReaction(crypto, input);
    return 'aucune';
  } catch (error) {
    return error instanceof CryptoError ? error.code : 'autre';
  }
}

/**
 * Stockage clé-valeur en mémoire.
 *
 * @returns Le stockage et ses entrées.
 */
function memoryStorage(): { storage: KeyValueStorage; entries: Map<string, string> } {
  const entries = new Map<string, string>();
  return {
    entries,
    storage: {
      getItem: (key) => entries.get(key) ?? null,
      setItem: (key, value) => {
        entries.set(key, value);
      },
    },
  };
}

describe('accord des constantes entre @lueur/core et @lueur/crypto', () => {
  it('la taille d’une réaction scellée est la même pour Zod et pour le format chiffré', () => {
    expect(CORE_SEALED_BYTES).toBe(CRYPTO_SEALED_BYTES);
  });

  it('la longueur maximale du mot est la même pour Zod et pour le format chiffré', () => {
    expect(CORE_MAX_COMMENT_CHARACTERS).toBe(CRYPTO_MAX_COMMENT_CHARACTERS);
  });
});

describe('sealReaction puis openReaction', () => {
  it('produit une entrée acceptée par le schéma de l’action serveur, sans le mot en clair', () => {
    // Act
    const encoded = sealReaction(crypto, sealInput());

    // Assert
    expect(itemReactionInputSchema.safeParse(encoded).success).toBe(true);
    expect(Object.keys(encoded).sort()).toEqual(
      ['itemId', 'revision', 'sealedForAuthor', 'sealedForSender', 'signature'].sort(),
    );
    const serialized = JSON.stringify(encoded);
    expect(serialized).not.toContain('Étretat');
    expect(serialized).not.toContain('Magnifique');
    expect(serialized).not.toContain('❤');
  });

  it('l’expéditeur rouvre la réaction à l’identique avec sa copie', () => {
    // Arrange
    const reaction = stored(sealReaction(crypto, sealInput()));

    // Act & Assert
    expect(openReaction(crypto, asSender(reaction))).toEqual(CONTENT);
  });

  it('l’auteur relit sa réaction avec sa propre copie et sa propre clé de signature', () => {
    // Arrange
    const reaction = stored(sealReaction(crypto, sealInput()));

    // Act & Assert
    expect(openReaction(crypto, asSender(reaction, { reader: 'author', readerKeys: bea }))).toEqual(
      CONTENT,
    );
  });

  it.each<[string, ItemReactionContent]>([
    ['emoji seul', { emoji: '🔥', comment: null }],
    ['mot seul', { emoji: null, comment: 'Merci !' }],
    ['500 emojis de 4 octets', { emoji: null, comment: '\u{1F600}'.repeat(500) }],
  ])('fait l’aller-retour d’une réaction %s', (_label, content) => {
    // Arrange
    const reaction = stored(sealReaction(crypto, sealInput({ content })));

    // Act & Assert
    expect(openReaction(crypto, asSender(reaction))).toEqual(content);
  });

  it('donne deux scellés de même taille quel que soit le mot (aucune fuite de longueur)', () => {
    // Act
    const short = sealReaction(crypto, sealInput({ content: { emoji: '😂', comment: null } }));
    const long = sealReaction(
      crypto,
      sealInput({ content: { emoji: null, comment: 'x'.repeat(500) } }),
    );

    // Assert
    expect(short.sealedForSender).toHaveLength(long.sealedForSender.length);
    expect(short.sealedForAuthor).toHaveLength(long.sealedForAuthor.length);
  });
});

describe('openReaction : échec fermé', () => {
  it.each<[string, (reaction: StoredReaction) => OpenReactionInput, string]>([
    [
      'un autre destinataire (Marc) avec sa copie d’auteur',
      (reaction) => asSender(reaction, { reader: 'author', readerKeys: marc }),
      'DECRYPTION_FAILED',
    ],
    [
      'l’expéditeur qui tente d’ouvrir la copie de l’auteur',
      (reaction) => asSender(reaction, { reader: 'author' }),
      'DECRYPTION_FAILED',
    ],
    [
      'la réaction présentée comme portant sur une autre photo',
      (reaction) => asSender(reaction, { expected: { ...CONTEXT, itemId: OTHER_ITEM_ID } }),
      'INVALID_SIGNATURE',
    ],
    [
      'une réaction signée pour une autre révision de la photo (photo remplacée)',
      (reaction) => asSender(reaction, { expected: { ...CONTEXT, itemRevision: 2 } }),
      'INVALID_SIGNATURE',
    ],
    [
      'un autre expéditeur attendu',
      (reaction) => asSender(reaction, { expected: { ...CONTEXT, senderId: MARC_ID } }),
      'INVALID_SIGNATURE',
    ],
    [
      'un autre auteur annoncé (signature de Béa attribuée à Marc)',
      (reaction) =>
        asSender(reaction, {
          expected: { ...CONTEXT, authorId: MARC_ID },
          authorSigningPublicKey: marc.signing.publicKey,
        }),
      'INVALID_SIGNATURE',
    ],
    [
      'la clé de signature d’un autre compte',
      (reaction) => asSender(reaction, { authorSigningPublicKey: marc.signing.publicKey }),
      'INVALID_SIGNATURE',
    ],
    [
      'une révision annoncée différente de celle signée',
      (reaction) => asSender({ ...reaction, revision: 2 }),
      'INVALID_SIGNATURE',
    ],
    [
      'une signature altérée d’un seul bit',
      (reaction) => asSender({ ...reaction, signature: flipBit(reaction.signature, 10) }),
      'INVALID_SIGNATURE',
    ],
    [
      'un scellé de l’expéditeur altéré d’un seul bit',
      (reaction) =>
        asSender({ ...reaction, sealedForSender: flipBit(reaction.sealedForSender, 100) }),
      'INVALID_SIGNATURE',
    ],
    [
      'un scellé de l’auteur altéré d’un seul bit (même lu par l’expéditeur)',
      (reaction) =>
        asSender({ ...reaction, sealedForAuthor: flipBit(reaction.sealedForAuthor, 100) }),
      'INVALID_SIGNATURE',
    ],
    [
      'une signature en base64url illisible',
      (reaction) => asSender({ ...reaction, signature: '***' }),
      'INVALID_SIGNATURE',
    ],
    [
      'un scellé en base64url illisible',
      (reaction) => asSender({ ...reaction, sealedForSender: 'pas du base64url !' }),
      'INVALID_SIGNATURE',
    ],
    [
      'un scellé vide',
      (reaction) => asSender({ ...reaction, sealedForAuthor: '' }),
      'INVALID_SIGNATURE',
    ],
    [
      'une réaction dont le serveur a effacé les scellés pour la faire passer pour une tombe',
      (reaction) => asSender({ ...reaction, sealedForSender: null, sealedForAuthor: null }),
      'INVALID_SIGNATURE',
    ],
  ])('refuse %s', (_label, build, code) => {
    // Arrange
    const reaction = stored(sealReaction(crypto, sealInput()));

    // Act & Assert
    expect(openFailure(build(reaction))).toBe(code);
  });

  it('refuse une révision authentique plus ancienne que la plus haute vue (rejeu)', () => {
    // Arrange : révision 2 signée, plancher 3.
    const reaction = stored(sealReaction(crypto, sealInput({ revision: 2 })));

    // Act & Assert
    expect(openFailure(asSender(reaction, { minimumRevision: 3 }))).toBe('STALE_REVISION');
    expect(openReaction(crypto, asSender(reaction, { minimumRevision: 2 }))).toEqual(CONTENT);
  });
});

describe('tombe : signReactionRemoval puis openReaction', () => {
  /**
   * Tombe de Béa à la révision 2 (après une réaction en révision 1).
   *
   * @param context - Contexte signé.
   * @param revision - Révision de la tombe.
   * @param keys - Clés du signataire.
   * @returns L'entrée de retrait encodée.
   */
  function removal(
    context: ItemReactionContext = CONTEXT,
    revision = 2,
    keys: UserKeyPairs = bea,
  ): EncodedReactionRemovalInput {
    return signReactionRemoval(crypto, context, revision, keys);
  }

  it('produit une entrée acceptée par le schéma du retrait, sans aucun scellé', () => {
    // Act
    const encoded = removal();

    // Assert
    expect(Object.keys(encoded).sort()).toEqual(['itemId', 'revision', 'signature']);
    expect(encoded).toMatchObject({ itemId: ITEM_ID, revision: 2 });
    expect(itemReactionDeletionInputSchema.safeParse(encoded).success).toBe(true);
  });

  it.each([
    ['l’expéditeur', 'sender' as const, () => owner],
    ['l’auteur', 'author' as const, () => bea],
  ])('ouvre une tombe authentique pour %s : null, rien à afficher', (_label, reader, keys) => {
    // Arrange
    const tombstone = storedTombstone(removal());

    // Act & Assert
    expect(openReaction(crypto, asSender(tombstone, { reader, readerKeys: keys() }))).toBeNull();
  });

  it.each<[string, () => OpenReactionInput, string]>([
    [
      'signature de retrait altérée d’un seul bit',
      () => {
        const tombstone = storedTombstone(removal());
        return asSender({ ...tombstone, signature: flipBit(tombstone.signature, 3) });
      },
      'INVALID_SIGNATURE',
    ],
    [
      'tombe signée par un autre compte (Marc) au nom de Béa',
      () => asSender(storedTombstone(removal(CONTEXT, 2, marc))),
      'INVALID_SIGNATURE',
    ],
    [
      'tombe d’une autre photo présentée sur celle-ci',
      () => asSender(storedTombstone(removal({ ...CONTEXT, itemId: OTHER_ITEM_ID }))),
      'INVALID_SIGNATURE',
    ],
    [
      'tombe d’une autre révision de la photo',
      () => asSender(storedTombstone(removal({ ...CONTEXT, itemRevision: 2 }))),
      'INVALID_SIGNATURE',
    ],
    [
      'révision de la tombe annoncée différente de celle signée',
      () => asSender({ ...storedTombstone(removal()), revision: 5 }),
      'INVALID_SIGNATURE',
    ],
    [
      'signature d’une RÉACTION présentée comme tombe (domaines distincts)',
      () => {
        const reaction = stored(sealReaction(crypto, sealInput({ revision: 2 })));
        return asSender({ ...reaction, sealedForSender: null, sealedForAuthor: null });
      },
      'INVALID_SIGNATURE',
    ],
    [
      'signature d’une TOMBE accompagnée de scellés (domaines distincts)',
      () => {
        const reaction = stored(sealReaction(crypto, sealInput({ revision: 2 })));
        return asSender({ ...reaction, signature: removal().signature });
      },
      'INVALID_SIGNATURE',
    ],
    [
      'tombe plus ancienne que la plus haute révision vue',
      () => asSender(storedTombstone(removal()), { minimumRevision: 3 }),
      'STALE_REVISION',
    ],
  ])('refuse %s', (_label, build, code) => {
    expect(openFailure(build())).toBe(code);
  });

  it('refuse la réaction antérieure à la tombe, rejouée après elle', () => {
    // Arrange : réaction en révision 1, tombe en révision 2 vue par l'expéditeur.
    const memory = createReactionRevisionMemory(null);
    const key = reactionMemoryKey(CONTEXT);
    const before = stored(sealReaction(crypto, sealInput({ revision: 1 })));
    const tombstone = storedTombstone(removal(CONTEXT, 2));
    expect(openReaction(crypto, asSender(tombstone))).toBeNull();
    memory.remember(OWNER_ID, key, tombstone.revision);

    // Act : le serveur ressert l'ancienne réaction.
    const failure = openFailure(asSender(before, { minimumRevision: memory.get(OWNER_ID, key) }));

    // Assert
    expect(failure).toBe('STALE_REVISION');
  });
});

describe('cycle réagir → modifier → retirer → réagir', () => {
  it('enchaîne les révisions 1, 2, 3, 4, chacune ouverte avec le plancher de la précédente', () => {
    // Arrange
    const memory = createReactionRevisionMemory(null);
    const key = reactionMemoryKey(CONTEXT);
    const steps: StoredReaction[] = [
      stored(
        sealReaction(crypto, sealInput({ revision: 1, content: { emoji: '❤️', comment: null } })),
      ),
      stored(sealReaction(crypto, sealInput({ revision: 2, content: CONTENT }))),
      storedTombstone(signReactionRemoval(crypto, CONTEXT, 3, bea)),
      stored(
        sealReaction(crypto, sealInput({ revision: 4, content: { emoji: '🔥', comment: null } })),
      ),
    ];
    const seen: (ItemReactionContent | null)[] = [];

    // Act : l'expéditeur voit chaque étape, l'une après l'autre.
    for (const step of steps) {
      seen.push(
        openReaction(crypto, asSender(step, { minimumRevision: memory.get(OWNER_ID, key) })),
      );
      memory.remember(OWNER_ID, key, step.revision);
    }

    // Assert
    expect(steps.map((step) => step.revision)).toEqual([1, 2, 3, 4]);
    expect(seen).toEqual([
      { emoji: '❤️', comment: null },
      CONTENT,
      null,
      { emoji: '🔥', comment: null },
    ]);
    expect(memory.get(OWNER_ID, key)).toBe(4);
    // Aucune étape antérieure ne peut plus être rejouée.
    for (const old of steps.slice(0, 3)) {
      expect(openFailure(asSender(old, { minimumRevision: memory.get(OWNER_ID, key) }))).toBe(
        'STALE_REVISION',
      );
    }
  });

  it('l’auteur relit aussi chaque étape avec sa copie (la tombe donne null)', () => {
    // Arrange
    const steps = [
      stored(sealReaction(crypto, sealInput({ revision: 1 }))),
      storedTombstone(signReactionRemoval(crypto, CONTEXT, 2, bea)),
      stored(sealReaction(crypto, sealInput({ revision: 3 }))),
    ];

    // Act
    const seen = steps.map((step, index) =>
      openReaction(
        crypto,
        asSender(step, {
          reader: 'author',
          readerKeys: bea,
          minimumRevision: index === 0 ? 1 : index,
        }),
      ),
    );

    // Assert
    expect(seen).toEqual([CONTENT, null, CONTENT]);
  });
});

describe('createReactionRevisionMemory', () => {
  it('range la révision sous un préfixe versionné propre : compte, photo@révision/auteur', () => {
    // Arrange
    const { storage, entries } = memoryStorage();

    // Act
    createReactionRevisionMemory(storage).remember(OWNER_ID, reactionMemoryKey(CONTEXT), 4);

    // Assert
    expect(REACTION_REVISION_PREFIX).toBe('lueur:item-reaction-revision:v1');
    expect(reactionMemoryKey(CONTEXT)).toBe(`${ITEM_ID}@1/${BEA_ID}`);
    expect([...entries]).toEqual([
      [`lueur:item-reaction-revision:v1:${OWNER_ID}:${ITEM_ID}@1/${BEA_ID}`, '4'],
    ]);
  });

  it('distingue les révisions d’une même photo : une photo remplacée repart d’un plancher neuf', () => {
    // Arrange
    const memory = createReactionRevisionMemory(memoryStorage().storage);

    // Act
    memory.remember(OWNER_ID, reactionMemoryKey(CONTEXT), 7);

    // Assert
    expect(reactionMemoryKey({ ...CONTEXT, itemRevision: 2 })).not.toBe(reactionMemoryKey(CONTEXT));
    expect(memory.get(OWNER_ID, reactionMemoryKey({ ...CONTEXT, itemRevision: 2 }))).toBe(1);
    expect(memory.get(OWNER_ID, reactionMemoryKey(CONTEXT))).toBe(7);
  });

  it('sépare les auteurs, les photos et les comptes, et ne mélange pas avec les titres', () => {
    // Arrange
    const { storage } = memoryStorage();
    const memory = createReactionRevisionMemory(storage);

    // Act
    memory.remember(OWNER_ID, reactionMemoryKey(CONTEXT), 5);

    // Assert
    expect(memory.get(OWNER_ID, reactionMemoryKey({ ...CONTEXT, authorId: MARC_ID }))).toBe(1);
    expect(memory.get(OWNER_ID, reactionMemoryKey({ ...CONTEXT, itemId: OTHER_ITEM_ID }))).toBe(1);
    expect(memory.get(BEA_ID, reactionMemoryKey(CONTEXT))).toBe(1);
    expect(
      storage.getItem(`${TITLE_REVISION_PREFIX}:${OWNER_ID}:${reactionMemoryKey(CONTEXT)}`),
    ).toBeNull();
  });

  it('ne revient jamais en arrière, et garde le plancher après rechargement', () => {
    // Arrange
    const { storage } = memoryStorage();
    const memory = createReactionRevisionMemory(storage);
    const key = reactionMemoryKey(CONTEXT);
    memory.remember(OWNER_ID, key, 3);

    // Act
    memory.remember(OWNER_ID, key, 2);

    // Assert
    expect(memory.get(OWNER_ID, key)).toBe(3);
    expect(createReactionRevisionMemory(storage).get(OWNER_ID, key)).toBe(3);
  });

  it('fonctionne sans stockage (protection limitée à la session)', () => {
    // Arrange
    const memory = createReactionRevisionMemory(null);
    const key = reactionMemoryKey(CONTEXT);

    // Act
    memory.remember(OWNER_ID, key, 2);

    // Assert
    expect(memory.get(OWNER_ID, key)).toBe(2);
  });
});
