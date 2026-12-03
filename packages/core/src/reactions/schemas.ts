/**
 * Schémas Zod des réactions sur une photo reçue (ADR 0036).
 *
 * Appliqués côté client ET côté serveur (règle 13) :
 * - `reactionContentSchema` : ce que le destinataire saisit, validé dans le
 *   navigateur AVANT le chiffrement (le serveur ne voit jamais ce contenu,
 *   règle 1) ;
 * - `itemReactionInputSchema` et `itemReactionDeletionInputSchema` : les
 *   entrées des actions serveur, qui ne portent que des scellés, une
 *   signature, une révision et des identifiants.
 *
 * L'accès à la photo (case ouverte, destinataire actuel), l'auteur différent
 * de l'expéditeur et la révision suivante exacte sont décidés par la base
 * (`public.set_item_reaction`).
 *
 * Pourquoi redéclarer la taille du scellé au lieu de l'importer de
 * `@lueur/crypto` : `@lueur/core` ne dépend d'aucun paquet de cryptographie
 * (même choix que `items/schemas.ts`). L'accord est garanti par le domaine
 * SQL `public.sealed_item_reaction` et par un test du web, qui compare les
 * deux constantes.
 */
import { z } from 'zod';

import { itemIdSchema, itemRevisionSchema } from '../items/schemas';
import { base64UrlBytes, SIGNATURE_BYTES } from '../keys/schemas';

/** Taille d'une réaction scellée : 2 048 octets remplis + 48 (`crypto_box_seal`). */
export const SEALED_ITEM_REACTION_BYTES = 2096;

/** Nombre maximal de caractères (points de code) du mot d'une réaction. */
export const MAX_REACTION_COMMENT_CHARACTERS = 500;

/**
 * Emojis proposés au destinataire (ADR 0036, D1).
 * Pourquoi une palette courte : un geste rapide sous la photo, et une
 * validation simple. Le format chiffré accepte tout emoji court : la palette
 * peut évoluer sans migration.
 */
export const REACTION_EMOJIS = ['❤️', '😂', '😮', '🥹', '👏', '🔥'] as const;

/** Emoji de la palette. */
export type ReactionEmoji = (typeof REACTION_EMOJIS)[number];

/**
 * Indique si un texte contient une moitié de paire de substitution isolée.
 * Pourquoi pas `String.prototype.isWellFormed` : ES2024, absent des cibles
 * de ce paquet (web et Hermes).
 *
 * @param text - Texte à vérifier.
 * @returns `true` si une moitié isolée est présente.
 */
function hasLoneSurrogate(text: string): boolean {
  // L'itération d'une chaîne parcourt ses points de code : une moitié isolée
  // y apparaît seule, sur une unité UTF-16 de la plage U+D800–U+DFFF.
  for (const character of text) {
    const unit = character.charCodeAt(0);
    if (character.length === 1 && unit >= 0xd800 && unit <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/** Message unique d'un mot refusé. */
const INVALID_COMMENT_MESSAGE = `Votre mot doit faire ${String(MAX_REACTION_COMMENT_CHARACTERS)} caractères au plus.`;

/**
 * Mot d'une réaction : espaces de bord retirés ; vide devient `null`.
 * Compté en points de code, comme le format chiffré (un emoji compte pour un
 * caractère). Une moitié de paire de substitution isolée est refusée : elle
 * ne survivrait pas à l'encodage UTF-8.
 */
const reactionCommentSchema = z
  .string({ error: INVALID_COMMENT_MESSAGE })
  // Borne grossière AVANT tout parcours : 4 unités UTF-16 par caractère au
  // plus, avec la marge des espaces de bord.
  .max(MAX_REACTION_COMMENT_CHARACTERS * 4, { error: INVALID_COMMENT_MESSAGE })
  .transform((value) => value.trim())
  .refine((value) => Array.from(value).length <= MAX_REACTION_COMMENT_CHARACTERS, {
    error: INVALID_COMMENT_MESSAGE,
  })
  .refine((value) => !hasLoneSurrogate(value), { error: 'Texte invalide.' })
  .transform((value) => (value === '' ? null : value));

/**
 * Contenu d'une réaction, saisi par le destinataire : un emoji de la
 * palette, un mot, ou les deux ; jamais rien.
 */
export const reactionContentSchema = z
  .object({
    emoji: z.enum(REACTION_EMOJIS, { error: 'Emoji inconnu.' }).nullable(),
    comment: reactionCommentSchema.nullable(),
  })
  .strict()
  .refine((content) => content.emoji !== null || content.comment !== null, {
    error: 'Choisissez un emoji ou écrivez un mot.',
  });

/** Contenu validé d'une réaction. */
export type ReactionContent = z.output<typeof reactionContentSchema>;

/**
 * Entrée de l'action « réagir » : la réaction scellée pour l'expéditeur et
 * pour l'auteur, et la signature de l'auteur.
 */
export const itemReactionInputSchema = z
  .object({
    itemId: itemIdSchema,
    revision: itemRevisionSchema,
    sealedForSender: base64UrlBytes(SEALED_ITEM_REACTION_BYTES),
    sealedForAuthor: base64UrlBytes(SEALED_ITEM_REACTION_BYTES),
    signature: base64UrlBytes(SIGNATURE_BYTES),
  })
  .strict();

/** Entrée validée de l'action « réagir ». */
export type ItemReactionInput = z.output<typeof itemReactionInputSchema>;

/**
 * Entrée de l'action « retirer ma réaction » : une « tombe » signée par
 * l'auteur, à la révision suivante (ADR 0036, relecture de sécurité B1). La
 * révision ne repart jamais à 1 après un retrait.
 */
export const itemReactionDeletionInputSchema = z
  .object({
    itemId: itemIdSchema,
    revision: itemRevisionSchema.min(2, { error: 'Entrée invalide.' }),
    signature: base64UrlBytes(SIGNATURE_BYTES),
  })
  .strict();

/** Entrée validée de l'action « retirer ma réaction ». */
export type ItemReactionDeletionInput = z.output<typeof itemReactionDeletionInputSchema>;
