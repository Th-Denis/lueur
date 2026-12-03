/**
 * Tests des schémas des réactions sur une photo reçue (ADR 0036).
 *
 * Règles protégées :
 * - `reactionContentSchema` (validé dans le navigateur AVANT le chiffrement,
 *   règle 13) : emoji de la palette seulement (forme exacte, sélecteur de
 *   variante compris) ou `null` ; mot dont les espaces de bord sont retirés,
 *   vide ou blanc → `null` ; jamais ni emoji ni mot ; 500 points de code au
 *   plus (un emoji de 4 octets UTF-8 compte pour un), 501 refusé ; moitié de
 *   paire de substitution isolée refusée (elle ne survivrait pas à l'UTF-8 et
 *   le lecteur lirait un autre texte que celui signé) ; objet strict ;
 * - `itemReactionInputSchema` (entrée de l'action serveur) : scellés de
 *   EXACTEMENT 2 096 octets, signature de EXACTEMENT 64, en base64url ;
 *   révision entière de 1 à 2^31 − 1 ; item en UUID v7 ; objet strict :
 *   aucune identité (`authorId`, `senderId`, `userId`) ni contenu en clair
 *   (`comment`, `emoji`) accepté du corps ;
 * - `itemReactionDeletionInputSchema` : `{ itemId }` seul, UUID v7.
 */
import { describe, expect, it } from 'vitest';

import { bytesToBase64Url } from '../encoding/bytes';
import {
  itemReactionDeletionInputSchema,
  itemReactionInputSchema,
  MAX_REACTION_COMMENT_CHARACTERS,
  REACTION_EMOJIS,
  reactionContentSchema,
  SEALED_ITEM_REACTION_BYTES,
} from './schemas';

/** Item de test (UUID v7). */
const ITEM_ID = '0193a4b2-7c1d-7e5f-8a9b-0c1d2e3f4b01';
/** Compte de test (UUID v4) : jamais accepté dans le corps. */
const ACCOUNT_ID = '5f0c7d1e-2a3b-4c5d-8e9f-0a1b2c3d4e5f';
/** Emoji de 4 octets en UTF-8 (deux unités UTF-16), écrit en échappement. */
const FOUR_BYTE_EMOJI = '\u{1F600}';

/**
 * Octets de test distincts par graine, encodés en base64url.
 *
 * @param length - Taille.
 * @param seed - Graine.
 * @returns La chaîne base64url.
 */
function encoded(length: number, seed = 0): string {
  return bytesToBase64Url(Uint8Array.from({ length }, (_v, i) => (i * 11 + seed) % 256));
}

/** Entrée valide de l'action « réagir ». */
const VALID_INPUT = {
  itemId: ITEM_ID,
  revision: 1,
  sealedForSender: encoded(SEALED_ITEM_REACTION_BYTES, 1),
  sealedForAuthor: encoded(SEALED_ITEM_REACTION_BYTES, 2),
  signature: encoded(64, 3),
};

describe('reactionContentSchema : emoji', () => {
  it('expose exactement la palette de l’ADR 0036', () => {
    expect(REACTION_EMOJIS).toEqual(['❤️', '😂', '😮', '🥹', '👏', '🔥']);
  });

  it.each(REACTION_EMOJIS)('accepte l’emoji %s de la palette, sans mot', (emoji) => {
    // Act
    const result = reactionContentSchema.safeParse({ emoji, comment: null });

    // Assert
    expect(result.success && result.data).toEqual({ emoji, comment: null });
  });

  it.each([
    ['un emoji hors palette', '\u{1F4A9}'],
    ['le cœur sans sélecteur de variante (U+2764 seul)', '❤'],
    ['un texte', 'coeur'],
    ['une chaîne vide', ''],
    ['deux emojis de la palette accolés', '❤️🔥'],
  ])('refuse %s', (_label, emoji) => {
    expect(reactionContentSchema.safeParse({ emoji, comment: null }).success).toBe(false);
  });
});

describe('reactionContentSchema : mot', () => {
  it('retire les espaces de bord du mot', () => {
    // Act
    const result = reactionContentSchema.safeParse({ emoji: null, comment: '  Merci !\n ' });

    // Assert
    expect(result.success && result.data).toEqual({ emoji: null, comment: 'Merci !' });
  });

  it('transforme un mot blanc en null quand un emoji est choisi', () => {
    // Act
    const result = reactionContentSchema.safeParse({ emoji: '🔥', comment: '   ' });

    // Assert
    expect(result.success && result.data).toEqual({ emoji: '🔥', comment: null });
  });

  it.each([
    ['null / null', { emoji: null, comment: null }],
    ['null / mot vide', { emoji: null, comment: '' }],
    ['null / mot blanc', { emoji: null, comment: ' \t\n ' }],
  ])('refuse une réaction sans emoji ni mot (%s)', (_label, content) => {
    // Act
    const result = reactionContentSchema.safeParse(content);

    // Assert
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.message)).toContain(
      'Choisissez un emoji ou écrivez un mot.',
    );
  });

  it('accepte 500 caractères ASCII', () => {
    const comment = 'a'.repeat(MAX_REACTION_COMMENT_CHARACTERS);
    expect(reactionContentSchema.safeParse({ emoji: null, comment }).success).toBe(true);
  });

  it('compte les points de code : 500 emojis de 4 octets (1 000 unités UTF-16) sont acceptés', () => {
    // Arrange
    const comment = FOUR_BYTE_EMOJI.repeat(MAX_REACTION_COMMENT_CHARACTERS);

    // Act
    const result = reactionContentSchema.safeParse({ emoji: null, comment });

    // Assert
    expect(comment).toHaveLength(1000);
    expect(result.success && result.data.comment).toBe(comment);
  });

  it.each([
    ['501 caractères ASCII', 'a'.repeat(MAX_REACTION_COMMENT_CHARACTERS + 1)],
    ['501 emojis de 4 octets', FOUR_BYTE_EMOJI.repeat(MAX_REACTION_COMMENT_CHARACTERS + 1)],
    ['un texte démesuré (borne grossière)', 'a'.repeat(100_000)],
  ])('refuse %s avec un message neutre', (_label, comment) => {
    // Act
    const result = reactionContentSchema.safeParse({ emoji: '❤️', comment });

    // Assert
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toBe('Votre mot doit faire 500 caractères au plus.');
  });

  it('accepte 500 caractères entourés d’espaces de bord (comptés après le retrait)', () => {
    // Arrange
    const comment = `  ${'b'.repeat(MAX_REACTION_COMMENT_CHARACTERS)}  `;

    // Act
    const result = reactionContentSchema.safeParse({ emoji: null, comment });

    // Assert
    expect(result.success && result.data.comment).toBe('b'.repeat(MAX_REACTION_COMMENT_CHARACTERS));
  });

  it.each([
    ['une moitié haute isolée', 'merci \uD83D'],
    ['une moitié basse isolée', '\uDE00 merci'],
    ['deux moitiés dans le mauvais ordre', 'a\uDE00\uD83Db'],
  ])('refuse %s', (_label, comment) => {
    expect(reactionContentSchema.safeParse({ emoji: null, comment }).success).toBe(false);
  });

  it('accepte une paire de substitution bien formée au milieu du texte', () => {
    expect(
      reactionContentSchema.safeParse({ emoji: null, comment: `a${FOUR_BYTE_EMOJI}b` }).success,
    ).toBe(true);
  });

  it.each([
    ['un nombre', 42],
    ['un tableau', ['merci']],
    ['undefined (champ absent)', undefined],
  ])('refuse un mot qui n’est pas une chaîne ni null : %s', (_label, comment) => {
    expect(reactionContentSchema.safeParse({ emoji: '❤️', comment }).success).toBe(false);
  });
});

describe('reactionContentSchema : forme', () => {
  it.each([
    ['un auteur', { authorId: ACCOUNT_ID }],
    ['une révision', { revision: 2 }],
    ['un champ inconnu', { extra: true }],
  ])('refuse une clé en trop (%s) : objet strict', (_label, extra) => {
    expect(reactionContentSchema.safeParse({ emoji: '❤️', comment: null, ...extra }).success).toBe(
      false,
    );
  });

  it.each([
    ['null', null],
    ['une chaîne', '❤️'],
    ['un objet vide', {}],
  ])('refuse un contenu qui n’est pas l’objet attendu (%s)', (_label, content) => {
    expect(reactionContentSchema.safeParse(content).success).toBe(false);
  });
});

describe('itemReactionInputSchema', () => {
  it('accepte une entrée valide et décode les scellés et la signature en octets', () => {
    // Act
    const result = itemReactionInputSchema.safeParse(VALID_INPUT);

    // Assert
    expect(result.success).toBe(true);
    expect(result.data?.sealedForSender).toBeInstanceOf(Uint8Array);
    expect(result.data?.sealedForSender).toHaveLength(SEALED_ITEM_REACTION_BYTES);
    expect(result.data?.sealedForAuthor).toHaveLength(SEALED_ITEM_REACTION_BYTES);
    expect(result.data?.signature).toHaveLength(64);
  });

  it('fixe la taille d’un scellé à 2 048 + 48 = 2 096 octets', () => {
    expect(SEALED_ITEM_REACTION_BYTES).toBe(2096);
  });

  it.each([
    ['scellé pour l’expéditeur de 2 095 octets', { sealedForSender: encoded(2095) }],
    ['scellé pour l’expéditeur de 2 097 octets', { sealedForSender: encoded(2097) }],
    ['scellé pour l’auteur de 2 095 octets', { sealedForAuthor: encoded(2095) }],
    ['scellé pour l’auteur de 2 097 octets', { sealedForAuthor: encoded(2097) }],
    ['signature de 63 octets', { signature: encoded(63) }],
    ['signature de 65 octets', { signature: encoded(65) }],
    ['scellé vide', { sealedForSender: '' }],
    ['scellé en base64 standard (caractère +)', { sealedForAuthor: `+${encoded(2096).slice(1)}` }],
    ['signature non chaîne', { signature: Array.from({ length: 64 }, () => 0) }],
  ])('refuse un champ binaire de taille ou de forme inattendue (%s)', (_label, override) => {
    expect(itemReactionInputSchema.safeParse({ ...VALID_INPUT, ...override }).success).toBe(false);
  });

  it.each([1, 2, 2_147_483_647])('accepte la révision %d', (revision) => {
    expect(itemReactionInputSchema.safeParse({ ...VALID_INPUT, revision }).success).toBe(true);
  });

  it.each([
    ['0', 0],
    ['négative', -1],
    ['2^31 (au-delà de l’integer Postgres)', 2_147_483_648],
    ['décimale', 1.5],
    ['en texte', '1'],
    ['NaN', Number.NaN],
  ])('refuse une révision %s', (_label, revision) => {
    expect(itemReactionInputSchema.safeParse({ ...VALID_INPUT, revision }).success).toBe(false);
  });

  it.each([
    ['non UUID', 'pas-un-uuid'],
    ['UUID v4 (pas v7)', ACCOUNT_ID],
    ['UUID v7 en majuscules', ITEM_ID.toUpperCase()],
  ])('refuse un item %s', (_label, itemId) => {
    expect(itemReactionInputSchema.safeParse({ ...VALID_INPUT, itemId }).success).toBe(false);
  });

  it.each([
    ['auteur', { authorId: ACCOUNT_ID }],
    ['expéditeur', { senderId: ACCOUNT_ID }],
    ['compte', { userId: ACCOUNT_ID }],
    ['session', { sessionId: ACCOUNT_ID }],
    ['mot en clair', { comment: 'merci' }],
    ['emoji en clair', { emoji: '❤️' }],
  ])('refuse un champ en trop (%s) : identité et contenu jamais lus du corps', (_label, extra) => {
    expect(itemReactionInputSchema.safeParse({ ...VALID_INPUT, ...extra }).success).toBe(false);
  });

  it.each(['itemId', 'revision', 'sealedForSender', 'sealedForAuthor', 'signature'] as const)(
    'refuse une entrée sans %s',
    (field) => {
      // Arrange
      const input = Object.fromEntries(
        Object.entries(VALID_INPUT).filter(([key]) => key !== field),
      );

      // Act & Assert
      expect(itemReactionInputSchema.safeParse(input).success).toBe(false);
    },
  );
});

describe('itemReactionDeletionInputSchema', () => {
  // Tombe signée (ADR 0036, D2.5) : item, révision de la tombe (≥ 2) et
  // signature de retrait de l'auteur.
  const VALID_DELETION = { itemId: ITEM_ID, revision: 2, signature: encoded(64, 3) };

  it('accepte une tombe valide et décode la signature en octets', () => {
    const parsed = itemReactionDeletionInputSchema.safeParse(VALID_DELETION);
    expect(parsed.success).toBe(true);
    expect(parsed.data?.itemId).toBe(ITEM_ID);
    expect(parsed.data?.revision).toBe(2);
    expect(parsed.data?.signature).toBeInstanceOf(Uint8Array);
    expect(parsed.data?.signature.length).toBe(64);
  });

  it.each([
    ['item non UUID v7', { ...VALID_DELETION, itemId: ACCOUNT_ID }],
    ['item absent', { revision: 2, signature: VALID_DELETION.signature }],
    ['révision 1 (une tombe suit toujours une réaction)', { ...VALID_DELETION, revision: 1 }],
    ['révision 0', { ...VALID_DELETION, revision: 0 }],
    ['révision 2^31', { ...VALID_DELETION, revision: 2 ** 31 }],
    ['révision décimale', { ...VALID_DELETION, revision: 2.5 }],
    ['révision absente', { itemId: ITEM_ID, signature: VALID_DELETION.signature }],
    ['signature absente', { itemId: ITEM_ID, revision: 2 }],
    ['signature de 63 octets', { ...VALID_DELETION, signature: encoded(63) }],
    ['signature de 65 octets', { ...VALID_DELETION, signature: encoded(65) }],
    ['scellé glissé dans le corps', { ...VALID_DELETION, sealedForSender: encoded(2096) }],
    ['auteur glissé dans le corps', { ...VALID_DELETION, authorId: ACCOUNT_ID }],
    ['corps null', null],
  ])('refuse %s', (_label, input) => {
    expect(itemReactionDeletionInputSchema.safeParse(input).success).toBe(false);
  });
});
