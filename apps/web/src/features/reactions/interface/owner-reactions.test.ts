/**
 * Tests de l'ouverture en lot des réactions reçues par l'expéditeur
 * (ADR 0036, D4 et D2.5–D2.6), avec la VRAIE implémentation libsodium.
 *
 * Règles protégées :
 * - les réactions valides sont ouvertes, rangées par photo et triées par
 *   pseudo (ordre français) ;
 * - échec fermé : une réaction n'est PAS affichée (seulement comptée dans
 *   `refused`) si son auteur n'est pas un destinataire connu, si sa clé de
 *   signature n'est pas crue (`null`), si sa photo est absente de
 *   `itemRevisions`, si elle est signée pour une autre révision de la photo,
 *   si son auteur est l'expéditeur lui-même, si sa signature est celle d'un
 *   autre auteur, si elle rejoue une révision plus ancienne que la plus
 *   haute vue, ou si elle double une autre ligne (même photo, même auteur,
 *   N6) ; ces contrôles préalables ne dépendent pas de la signature ;
 * - tombe : authentique → mémorisée, ni affichée ni comptée dans `refused` ;
 *   falsifiée ou rejouée → comptée ; une réaction antérieure à une tombe vue
 *   est refusée ;
 * - la mémoire n'est mise à jour QUE pour une réaction ou une tombe
 *   authentique, sous la clé photo@révision/auteur.
 */
import {
  CryptoError,
  loadLueurCrypto,
  type ItemReactionContext,
  type LueurCrypto,
  type UserKeyPairs,
} from '@lueur/crypto';
import { beforeAll, describe, expect, it } from 'vitest';

import type { TitleRevisionMemory } from '../../calendars/interface/title-copies';
import type { StoredReaction } from '../application/ports';
import {
  openOwnerReactions,
  type OpenOwnerReactionsInput,
  type ReactionAuthor,
} from './owner-reactions';
import {
  createReactionRevisionMemory,
  reactionMemoryKey,
  sealReaction,
  signReactionRemoval,
} from './reaction-copies';

/** Comptes et photos de test. */
const OWNER_ID = '0190f0f0-0000-7000-8000-000000000001';
const ZOE_ID = '0190f0f0-0000-7000-8000-0000000000c1';
const BEA_ID = '0190f0f0-0000-7000-8000-0000000000c2';
const MARC_ID = '0190f0f0-0000-7000-8000-0000000000c3';
const ITEM_ID = '0190f0f0-0000-7000-8000-0000000000e1';
const OTHER_ITEM_ID = '0190f0f0-0000-7000-8000-0000000000e2';
const FOREIGN_ITEM_ID = '0190f0f0-0000-7000-8000-0000000000e9';
/** Révisions actuelles des photos : la seconde a été remplacée une fois. */
const ITEM_REVISIONS: ReadonlyMap<string, number> = new Map([
  [ITEM_ID, 1],
  [OTHER_ITEM_ID, 2],
]);

let crypto: LueurCrypto;
let owner: UserKeyPairs;
let zoe: UserKeyPairs;
let bea: UserKeyPairs;
let marc: UserKeyPairs;

beforeAll(async () => {
  crypto = await loadLueurCrypto();
  owner = crypto.generateUserKeyPairs();
  zoe = crypto.generateUserKeyPairs();
  bea = crypto.generateUserKeyPairs();
  marc = crypto.generateUserKeyPairs();
});

/** Options d'une réaction de test. */
interface ReactionOptions {
  itemId?: string;
  /** Révision de la photo signée (par défaut, celle de `ITEM_REVISIONS`). */
  itemRevision?: number;
  revision?: number;
  emoji?: string | null;
  comment?: string | null;
  /** Auteur annoncé par le serveur, s'il diffère du signataire. */
  storedAuthorId?: string;
}

/**
 * Contexte signé d'une réaction de test.
 *
 * @param authorId - Auteur signataire.
 * @param options - Photo et révision de la photo.
 * @returns Le contexte.
 */
function contextOf(authorId: string, options: ReactionOptions): ItemReactionContext {
  const itemId = options.itemId ?? ITEM_ID;
  return {
    itemId,
    itemRevision: options.itemRevision ?? ITEM_REVISIONS.get(itemId) ?? 1,
    senderId: OWNER_ID,
    authorId,
  };
}

/**
 * Réaction scellée par un destinataire, telle que la base la rend.
 *
 * @param authorId - Auteur.
 * @param keys - Clés de l'auteur.
 * @param options - Voir `ReactionOptions`.
 * @returns La réaction stockée.
 */
function reaction(
  authorId: string,
  keys: UserKeyPairs,
  options: ReactionOptions = {},
): StoredReaction {
  const encoded = sealReaction(crypto, {
    context: contextOf(authorId, options),
    revision: options.revision ?? 1,
    content: {
      emoji: options.emoji === undefined ? '❤️' : options.emoji,
      comment: options.comment ?? null,
    },
    senderEncryptionPublicKey: owner.encryption.publicKey,
    authorKeys: keys,
  });
  return { ...encoded, authorId: options.storedAuthorId ?? authorId };
}

/**
 * Tombe signée par un destinataire, telle que la base la rend.
 *
 * @param authorId - Auteur.
 * @param keys - Clés du signataire.
 * @param options - Voir `ReactionOptions` (révision 2 par défaut).
 * @returns La tombe stockée.
 */
function tombstone(
  authorId: string,
  keys: UserKeyPairs,
  options: ReactionOptions = {},
): StoredReaction {
  const removal = signReactionRemoval(
    crypto,
    contextOf(authorId, options),
    options.revision ?? 2,
    keys,
  );
  return {
    ...removal,
    authorId: options.storedAuthorId ?? authorId,
    sealedForSender: null,
    sealedForAuthor: null,
  };
}

/**
 * Destinataires connus et crus par défaut.
 *
 * @returns Les auteurs.
 */
function trustedAuthors(): Map<string, ReactionAuthor> {
  return new Map<string, ReactionAuthor>([
    [ZOE_ID, { pseudo: 'zoé', signingKey: zoe.signing.publicKey }],
    [BEA_ID, { pseudo: 'béa', signingKey: bea.signing.publicKey }],
    [MARC_ID, { pseudo: 'Marc', signingKey: marc.signing.publicKey }],
  ]);
}

/**
 * Entrée par défaut de l'ouverture en lot.
 *
 * @param stored - Réactions lues.
 * @param overrides - Champs à remplacer.
 * @returns L'entrée.
 */
function input(
  stored: readonly StoredReaction[],
  overrides: Partial<OpenOwnerReactionsInput> = {},
): OpenOwnerReactionsInput {
  return {
    ownerId: OWNER_ID,
    stored,
    itemRevisions: ITEM_REVISIONS,
    authors: trustedAuthors(),
    ownerKeys: owner,
    memory: createReactionRevisionMemory(null),
    ...overrides,
  };
}

/** Clé de mémoire d'une réaction de Béa sur la photo par défaut. */
const BEA_KEY = (): string =>
  reactionMemoryKey({ itemId: ITEM_ID, itemRevision: 1, authorId: BEA_ID });

describe('openOwnerReactions : ouverture', () => {
  it('ouvre les réactions valides, par photo, triées par pseudo (ordre français)', () => {
    // Arrange : ordre de la base volontairement non trié.
    const stored = [
      reaction(ZOE_ID, zoe, { emoji: '🔥' }),
      reaction(MARC_ID, marc, { emoji: null, comment: 'Bravo' }),
      reaction(BEA_ID, bea, { comment: 'Superbe' }),
      reaction(BEA_ID, bea, { itemId: OTHER_ITEM_ID, emoji: '😂' }),
    ];

    // Act
    const result = openOwnerReactions(crypto, input(stored));

    // Assert
    expect(result.refused).toBe(0);
    expect(result.byItem.get(ITEM_ID)).toEqual([
      { authorId: BEA_ID, pseudo: 'béa', emoji: '❤️', comment: 'Superbe' },
      { authorId: MARC_ID, pseudo: 'Marc', emoji: null, comment: 'Bravo' },
      { authorId: ZOE_ID, pseudo: 'zoé', emoji: '🔥', comment: null },
    ]);
    expect(result.byItem.get(OTHER_ITEM_ID)).toEqual([
      { authorId: BEA_ID, pseudo: 'béa', emoji: '😂', comment: null },
    ]);
  });

  it('ne rend rien pour une liste vide', () => {
    expect(openOwnerReactions(crypto, input([]))).toEqual({ byItem: new Map(), refused: 0 });
  });
});

describe('openOwnerReactions : refus comptés, jamais affichés', () => {
  it.each<[string, () => { stored: StoredReaction; overrides?: Partial<OpenOwnerReactionsInput> }]>(
    [
      [
        'auteur inconnu (plus un destinataire)',
        () => {
          const authors = trustedAuthors();
          authors.delete(BEA_ID);
          return { stored: reaction(BEA_ID, bea), overrides: { authors } };
        },
      ],
      [
        'auteur dont la clé n’est pas crue (signingKey null)',
        () => ({
          stored: reaction(BEA_ID, bea),
          overrides: {
            authors: new Map([...trustedAuthors(), [BEA_ID, { pseudo: 'béa', signingKey: null }]]),
          },
        }),
      ],
      [
        'photo absente des révisions du calendrier',
        () => ({ stored: reaction(BEA_ID, bea, { itemId: FOREIGN_ITEM_ID, itemRevision: 1 }) }),
      ],
      [
        'réaction signée pour une autre révision de la photo (avant remplacement)',
        () => ({ stored: reaction(BEA_ID, bea, { itemId: OTHER_ITEM_ID, itemRevision: 1 }) }),
      ],
      [
        'auteur égal à l’expéditeur',
        () => ({
          stored: reaction(BEA_ID, bea, { storedAuthorId: OWNER_ID }),
          overrides: {
            authors: new Map([
              ...trustedAuthors(),
              [OWNER_ID, { pseudo: 'moi', signingKey: owner.signing.publicKey }],
            ]),
          },
        }),
      ],
      [
        'signature d’un autre auteur (réaction de Marc attribuée à Béa par le serveur)',
        () => ({ stored: reaction(MARC_ID, marc, { storedAuthorId: BEA_ID }) }),
      ],
      [
        'clé de signature crue qui n’est pas celle de l’auteur',
        () => ({
          stored: reaction(BEA_ID, bea),
          overrides: {
            authors: new Map([
              ...trustedAuthors(),
              [BEA_ID, { pseudo: 'béa', signingKey: marc.signing.publicKey }],
            ]),
          },
        }),
      ],
      [
        'révision annoncée différente de celle signée',
        () => ({ stored: { ...reaction(BEA_ID, bea, { revision: 1 }), revision: 5 } }),
      ],
    ],
  )('écarte une réaction : %s', (_label, build) => {
    // Arrange
    const { stored, overrides } = build();
    const valid = reaction(ZOE_ID, zoe);

    // Act
    const result = openOwnerReactions(crypto, input([stored, valid], overrides));

    // Assert : seule la réaction valide de Zoé est rendue.
    expect(result.refused).toBe(1);
    expect([...result.byItem.values()].flat().map((opened) => opened.authorId)).toEqual([ZOE_ID]);
  });

  it('écarte le rejeu d’une révision plus ancienne que la plus haute vue', () => {
    // Arrange : l'expéditeur a déjà vu la révision 3 de Béa.
    const memory = createReactionRevisionMemory(null);
    memory.remember(OWNER_ID, BEA_KEY(), 3);

    // Act
    const result = openOwnerReactions(
      crypto,
      input([reaction(BEA_ID, bea, { revision: 2 })], { memory }),
    );

    // Assert
    expect(result).toEqual({ byItem: new Map(), refused: 1 });
    expect(memory.get(OWNER_ID, BEA_KEY())).toBe(3);
  });

  it.each([
    ['la seconde ligne est une copie exacte', () => reaction(BEA_ID, bea, { revision: 2 })],
    ['la seconde ligne est une autre révision', () => reaction(BEA_ID, bea, { revision: 3 })],
    ['la seconde ligne est une tombe', () => tombstone(BEA_ID, bea, { revision: 3 })],
  ])('écarte un doublon (même photo, même auteur) : %s', (_label, second) => {
    // Arrange
    const first = reaction(BEA_ID, bea, { revision: 2, comment: 'premier' });

    // Act
    const result = openOwnerReactions(crypto, input([first, second()]));

    // Assert : la première est rendue une seule fois, la seconde comptée.
    expect(result.refused).toBe(1);
    expect(result.byItem.get(ITEM_ID)).toEqual([
      { authorId: BEA_ID, pseudo: 'béa', emoji: '❤️', comment: 'premier' },
    ]);
  });

  it('ne compte pas comme doublon le même auteur sur deux photos différentes', () => {
    // Act
    const result = openOwnerReactions(
      crypto,
      input([reaction(BEA_ID, bea), reaction(BEA_ID, bea, { itemId: OTHER_ITEM_ID })]),
    );

    // Assert
    expect(result.refused).toBe(0);
    expect(result.byItem.size).toBe(2);
  });

  it('écarte sans lever une erreur inattendue de la cryptographie', () => {
    // Arrange
    const broken: LueurCrypto = {
      ...crypto,
      openItemReaction: () => {
        throw new Error('panne libsodium');
      },
    };

    // Act & Assert
    expect(openOwnerReactions(broken, input([reaction(BEA_ID, bea)]))).toEqual({
      byItem: new Map(),
      refused: 1,
    });
  });

  it('ne laisse pas une CryptoError remonter : elle est comptée', () => {
    // Arrange
    const throwing: LueurCrypto = {
      ...crypto,
      openItemReaction: () => {
        throw new CryptoError('DECRYPTION_FAILED', 'test');
      },
    };

    // Act & Assert
    expect(openOwnerReactions(throwing, input([reaction(BEA_ID, bea)])).refused).toBe(1);
  });
});

describe('openOwnerReactions : tombes', () => {
  it('mémorise une tombe authentique sans l’afficher ni la compter', () => {
    // Arrange
    const memory = createReactionRevisionMemory(null);

    // Act
    const result = openOwnerReactions(
      crypto,
      input([tombstone(BEA_ID, bea, { revision: 2 }), reaction(ZOE_ID, zoe)], { memory }),
    );

    // Assert
    expect(result.refused).toBe(0);
    expect(result.byItem.get(ITEM_ID)?.map((opened) => opened.authorId)).toEqual([ZOE_ID]);
    expect(memory.get(OWNER_ID, BEA_KEY())).toBe(2);
  });

  it.each<[string, () => StoredReaction]>([
    ['signée par un autre compte', () => tombstone(BEA_ID, marc)],
    ['d’une autre révision de la photo', () => tombstone(BEA_ID, bea, { itemRevision: 2 })],
    [
      'révision annoncée différente de celle signée',
      () => ({ ...tombstone(BEA_ID, bea, { revision: 2 }), revision: 9 }),
    ],
    [
      'réaction dont le serveur a effacé les scellés',
      () => ({
        ...reaction(BEA_ID, bea, { revision: 2 }),
        sealedForSender: null,
        sealedForAuthor: null,
      }),
    ],
  ])('compte une tombe falsifiée (%s) sans la mémoriser', (_label, build) => {
    // Arrange
    const memory = createReactionRevisionMemory(null);

    // Act
    const result = openOwnerReactions(crypto, input([build()], { memory }));

    // Assert
    expect(result).toEqual({ byItem: new Map(), refused: 1 });
    expect(memory.get(OWNER_ID, BEA_KEY())).toBe(1);
  });

  it('compte une tombe rejouée (plus ancienne que la révision vue)', () => {
    // Arrange
    const memory = createReactionRevisionMemory(null);
    memory.remember(OWNER_ID, BEA_KEY(), 4);

    // Act
    const result = openOwnerReactions(
      crypto,
      input([tombstone(BEA_ID, bea, { revision: 2 })], { memory }),
    );

    // Assert
    expect(result.refused).toBe(1);
  });

  it('refuse, après une tombe vue, la réaction antérieure rejouée par le serveur', () => {
    // Arrange : réaction 1 vue, puis tombe 2 vue.
    const memory = createReactionRevisionMemory(null);
    const before = reaction(BEA_ID, bea, { revision: 1, comment: 'ancien' });
    openOwnerReactions(crypto, input([before], { memory }));
    openOwnerReactions(crypto, input([tombstone(BEA_ID, bea, { revision: 2 })], { memory }));

    // Act : le serveur ressert la réaction 1.
    const result = openOwnerReactions(crypto, input([before], { memory }));

    // Assert
    expect(result).toEqual({ byItem: new Map(), refused: 1 });
  });

  it('suit le cycle réagir → modifier → retirer → réagir (révisions 1 à 4)', () => {
    // Arrange
    const memory = createReactionRevisionMemory(null);
    const steps = [
      reaction(BEA_ID, bea, { revision: 1, emoji: '❤️' }),
      reaction(BEA_ID, bea, { revision: 2, emoji: '❤️', comment: 'Bravo' }),
      tombstone(BEA_ID, bea, { revision: 3 }),
      reaction(BEA_ID, bea, { revision: 4, emoji: '🔥' }),
    ];

    // Act : l'expéditeur recharge sa page entre chaque étape.
    const seen = steps.map((step) => {
      const result = openOwnerReactions(crypto, input([step], { memory }));
      return { refused: result.refused, shown: result.byItem.get(ITEM_ID) ?? [] };
    });

    // Assert
    expect(seen).toEqual([
      { refused: 0, shown: [{ authorId: BEA_ID, pseudo: 'béa', emoji: '❤️', comment: null }] },
      { refused: 0, shown: [{ authorId: BEA_ID, pseudo: 'béa', emoji: '❤️', comment: 'Bravo' }] },
      { refused: 0, shown: [] },
      { refused: 0, shown: [{ authorId: BEA_ID, pseudo: 'béa', emoji: '🔥', comment: null }] },
    ]);
    expect(memory.get(OWNER_ID, BEA_KEY())).toBe(4);
  });
});

describe('openOwnerReactions : mémoire des révisions', () => {
  it('retient la révision authentique ouverte, sous photo@révision/auteur', () => {
    // Arrange
    const memory = createReactionRevisionMemory(null);

    // Act
    openOwnerReactions(
      crypto,
      input(
        [
          reaction(BEA_ID, bea, { revision: 4 }),
          reaction(ZOE_ID, zoe, { itemId: OTHER_ITEM_ID, revision: 2 }),
        ],
        { memory },
      ),
    );

    // Assert
    expect(memory.get(OWNER_ID, BEA_KEY())).toBe(4);
    expect(
      memory.get(
        OWNER_ID,
        reactionMemoryKey({ itemId: OTHER_ITEM_ID, itemRevision: 2, authorId: ZOE_ID }),
      ),
    ).toBe(2);
    // La révision précédente de la photo garde sa propre entrée, intacte.
    expect(
      memory.get(
        OWNER_ID,
        reactionMemoryKey({ itemId: OTHER_ITEM_ID, itemRevision: 1, authorId: ZOE_ID }),
      ),
    ).toBe(1);
  });

  it('ne retient jamais la révision d’une réaction refusée', () => {
    // Arrange : révision 9 annoncée par le serveur, signée en 1.
    const remembered: [string, string, number][] = [];
    const memory: TitleRevisionMemory = {
      get: () => 1,
      remember: (account, key, revision) => {
        remembered.push([account, key, revision]);
      },
    };
    const forged = { ...reaction(BEA_ID, bea, { revision: 1 }), revision: 9 };

    // Act
    const result = openOwnerReactions(crypto, input([forged], { memory }));

    // Assert
    expect(result.refused).toBe(1);
    expect(remembered).toEqual([]);
  });

  it('lit le plancher sous le compte de l’expéditeur et la clé photo@révision/auteur', () => {
    // Arrange
    const asked: [string, string][] = [];
    const memory: TitleRevisionMemory = {
      get: (account, key) => {
        asked.push([account, key]);
        return 1;
      },
      remember: () => undefined,
    };

    // Act
    openOwnerReactions(crypto, input([reaction(BEA_ID, bea)], { memory }));

    // Assert
    expect(asked).toEqual([[OWNER_ID, `${ITEM_ID}@1/${BEA_ID}`]]);
  });
});

describe('openOwnerReactions : contrôles préalables, indépendants de la signature', () => {
  /**
   * API qui ouvrirait n'importe quoi : prouve que les refus ci-dessous
   * viennent des contrôles de `openOwnerReactions`, pas de la signature.
   *
   * @returns L'API permissive et le nombre d'ouvertures tentées.
   */
  function permissiveCrypto(): { api: LueurCrypto; opened: () => number } {
    let count = 0;
    return {
      api: {
        ...crypto,
        openItemReaction: () => {
          count += 1;
          return { emoji: '❤️', comment: null };
        },
        verifyItemReactionRemoval: () => {
          count += 1;
        },
      },
      opened: () => count,
    };
  }

  it.each<[string, () => { stored: StoredReaction; overrides?: Partial<OpenOwnerReactionsInput> }]>(
    [
      [
        'auteur inconnu',
        () => ({ stored: reaction(BEA_ID, bea), overrides: { authors: new Map() } }),
      ],
      [
        'clé de l’auteur non crue',
        () => ({
          stored: reaction(BEA_ID, bea),
          overrides: { authors: new Map([[BEA_ID, { pseudo: 'béa', signingKey: null }]]) },
        }),
      ],
      [
        'photo absente des révisions du calendrier',
        () => ({ stored: reaction(BEA_ID, bea, { itemId: FOREIGN_ITEM_ID, itemRevision: 1 }) }),
      ],
      [
        'auteur égal à l’expéditeur, même connu et cru',
        () => ({
          stored: reaction(BEA_ID, bea, { storedAuthorId: OWNER_ID }),
          overrides: {
            authors: new Map([[OWNER_ID, { pseudo: 'moi', signingKey: owner.signing.publicKey }]]),
          },
        }),
      ],
    ],
  )('écarte sans rien ouvrir : %s', (_label, build) => {
    // Arrange
    const { api, opened } = permissiveCrypto();
    const { stored, overrides } = build();

    // Act
    const result = openOwnerReactions(api, input([stored], overrides));

    // Assert
    expect(result).toEqual({ byItem: new Map(), refused: 1 });
    expect(opened()).toBe(0);
  });

  it('écarte un doublon sans l’ouvrir, même si la cryptographie accepterait tout', () => {
    // Arrange
    const { api, opened } = permissiveCrypto();
    const line = reaction(BEA_ID, bea);

    // Act
    const result = openOwnerReactions(api, input([line, line]));

    // Assert
    expect(result.refused).toBe(1);
    expect(result.byItem.get(ITEM_ID)).toHaveLength(1);
    expect(opened()).toBe(1);
  });
});
