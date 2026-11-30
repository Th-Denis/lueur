/**
 * Schémas Zod des calendriers et de leurs destinataires (étape 5c-1,
 * ADR 0016).
 *
 * Deux familles, car le serveur ne voit jamais le titre en clair (règle 1) :
 *
 * - `calendarTitleSchema`, appliqué dans le NAVIGATEUR avant le scellement :
 *   normalisation, limites du format (`packages/crypto`) et refus des
 *   caractères trompeurs (relectures de sécurité 5b N10 et 5c-1 N3) ;
 * - les schémas des actions serveur, appliqués des DEUX côtés (règle 13) :
 *   ils bornent la forme des copies scellées (304 octets), des signatures
 *   (64 octets), des identifiants (UUID v7) et des révisions. L'existence
 *   d'un calendrier, la propriété, les plafonds et l'ensemble exact des
 *   destinataires sont décidés par la base, jamais ici.
 *
 * Pourquoi redéclarer les tailles au lieu de les importer de `@lueur/crypto`
 * : `@lueur/core` ne dépend d'aucun paquet de cryptographie (même choix que
 * `keys/schemas.ts`). L'accord avec le format est garanti par les domaines
 * SQL (`public.sealed_calendar_title`, `public.ed25519_signature`) et par les
 * tests e2e, qui envoient de vraies copies.
 */
import { z } from 'zod';

import { UUID_V7_PATTERN } from '../ids/uuid-v7';
import { base64UrlBytes, SIGNATURE_BYTES } from '../keys/schemas';

/** Taille d'une copie scellée du titre (`crypto_box_seal` d'un bloc de 256 octets). */
export const SEALED_CALENDAR_TITLE_BYTES = 304;
/** Nombre maximal de caractères (points de code) d'un titre. */
export const CALENDAR_TITLE_MAX_CHARACTERS = 80;
/** Nombre maximal d'octets UTF-8 d'un titre (bloc de 256 octets moins la longueur). */
export const CALENDAR_TITLE_MAX_BYTES = 254;
/** Nombre maximal de destinataires d'un calendrier (`private.max_calendar_recipients`). */
export const CALENDAR_MAX_RECIPIENTS = 30;

/** Message unique d'un titre refusé. */
const INVALID_TITLE_MESSAGE =
  'Donnez un titre de 1 à 80 caractères, sans caractère invisible ni de contrôle.';

/**
 * Caractères refusés dans un titre (relectures de sécurité 5b N10 et 5c-1 N3) :
 * - `\p{Cc}` : caractères de contrôle (retours à la ligne, tabulations, NUL…) ;
 * - `\p{Cs}` : moitié isolée d'une paire de substitution, qui n'a pas
 *   d'encodage UTF-8 valide (le scellement la refuserait) ;
 * - `\p{Zl}`, `\p{Zp}` : séparateurs de ligne et de paragraphe (U+2028, U+2029) ;
 * - marques et contrôles bidirectionnels : U+061C, U+200E, U+200F,
 *   U+202A à U+202E, U+2066 à U+2069. Ils permettent d'afficher un titre
 *   trompeur (un nom de fichier « retourné ») ;
 * - caractères invisibles : U+200B (espace sans chasse), U+2060 à U+2064,
 *   U+FEFF, et les étiquettes U+E0000 à U+E007F (texte caché). Conséquence
 *   assumée : les drapeaux de subdivision (Écosse, pays de Galles), écrits
 *   avec des étiquettes, sont refusés.
 *
 * Tous sont écrits en échappements `\u{…}`, jamais en littéral : un
 * caractère bidirectionnel dans le source ferait lire au relecteur un autre
 * code que celui qui s'exécute (« Trojan Source », CVE-2021-42574).
 *
 * Pourquoi pas tout `\p{Cf}` : cette catégorie contient aussi le liant sans
 * chasse (U+200D), indispensable aux émojis composés (familles, métiers).
 */
const FORBIDDEN_TITLE_CHARACTERS =
  /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u{061C}\u{200B}\u{200E}\u{200F}\u{202A}-\u{202E}\u{2060}-\u{2064}\u{2066}-\u{2069}\u{FEFF}\u{E0000}-\u{E007F}]/u;

/**
 * Nombre d'octets UTF-8 d'un texte, sans `TextEncoder` : `@lueur/core` doit
 * tourner sur Hermes (React Native), où il n'est pas garanti.
 *
 * @param text - Texte sans moitié isolée de paire de substitution.
 * @returns La taille en octets.
 */
function utf8Length(text: string): number {
  let length = 0;
  for (const character of text) {
    const codePoint = character.codePointAt(0) ?? 0;
    length += codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4;
  }
  return length;
}

/**
 * Titre d'un calendrier saisi dans le navigateur, normalisé (espaces retirés
 * aux extrémités, forme NFC) puis borné.
 *
 * Pourquoi NFC : « é » saisi de deux façons (un ou deux points de code) donne
 * le même titre, et le compte de caractères correspond à ce que l'on voit.
 *
 * Un seul message d'erreur, quel que soit le motif : il suffit à l'utilisateur
 * et ne cite jamais la saisie.
 *
 * @example
 * ```ts
 * const parsed = calendarTitleSchema.safeParse('  Avent 2026 ');
 * if (parsed.success) {
 *   sealTitleCopies(crypto, { ...input, title: parsed.data }); // 'Avent 2026'
 * }
 * ```
 */
export const calendarTitleSchema = z
  .string({ error: INVALID_TITLE_MESSAGE })
  // Garde avant la normalisation : une saisie démesurée est refusée sans être
  // parcourue (4 octets au plus par caractère, marge large).
  .max(CALENDAR_TITLE_MAX_BYTES * 4, { error: INVALID_TITLE_MESSAGE })
  .transform((value, context) => {
    const title = value.trim().normalize('NFC');
    const characters = Array.from(title).length;
    if (
      characters < 1 ||
      characters > CALENDAR_TITLE_MAX_CHARACTERS ||
      FORBIDDEN_TITLE_CHARACTERS.test(title) ||
      utf8Length(title) > CALENDAR_TITLE_MAX_BYTES
    ) {
      context.addIssue({ code: 'custom', message: INVALID_TITLE_MESSAGE });
      return z.NEVER;
    }
    return title;
  });

/**
 * Identifiant d'un calendrier : UUID v7 en minuscules, comme l'exige la base
 * (`calendars_id_check`). Message neutre, sans la valeur reçue (règle 5).
 */
export const calendarIdSchema = z
  .string({ error: 'Identifiant invalide.' })
  .regex(UUID_V7_PATTERN, { error: 'Identifiant invalide.' });

/**
 * Identifiant du compte d'un destinataire (un contact). Les comptes ont des
 * UUID v4 (Supabase Auth) : seule la forme d'un UUID est imposée.
 */
export const recipientIdSchema = z.uuid({ error: 'Identifiant invalide.' });

/** Révision du titre, commune à toutes les copies (1 à la création). */
export const titleRevisionSchema = z
  .number({ error: 'Entrée invalide.' })
  .int({ error: 'Entrée invalide.' })
  .min(1, { error: 'Entrée invalide.' })
  .max(2_147_483_647, { error: 'Entrée invalide.' });

/** Copie scellée du titre et signature du propriétaire, en base64url. */
const sealedTitleFields = {
  sealedTitle: base64UrlBytes(SEALED_CALENDAR_TITLE_BYTES),
  titleSignature: base64UrlBytes(SIGNATURE_BYTES),
};

/** Création d'un calendrier, avec la copie du titre du propriétaire. */
export const calendarCreationInputSchema = z
  .object({
    calendarId: calendarIdSchema,
    ...sealedTitleFields,
  })
  .strict();

/** Copie du titre d'un destinataire, dans un renommage. */
export const recipientTitleCopySchema = z
  .object({
    recipientId: recipientIdSchema,
    ...sealedTitleFields,
  })
  .strict();

/**
 * Renommage : nouvelle révision, copie du propriétaire et copie de CHAQUE
 * destinataire actuel (la base exige l'ensemble exact). Destinataires
 * distincts : un doublon est une saisie invalide, refusée avant la base.
 */
export const calendarRenameInputSchema = z
  .object({
    calendarId: calendarIdSchema,
    titleRevision: titleRevisionSchema,
    ...sealedTitleFields,
    recipients: z
      .array(recipientTitleCopySchema)
      .max(CALENDAR_MAX_RECIPIENTS, { error: 'Entrée invalide.' })
      .refine((copies) => new Set(copies.map((copy) => copy.recipientId)).size === copies.length, {
        error: 'Entrée invalide.',
      }),
  })
  .strict();

/** Suppression (logique et définitive) d'un calendrier. */
export const calendarDeletionInputSchema = z
  .object({
    calendarId: calendarIdSchema,
  })
  .strict();

/** Ajout d'un destinataire, avec sa copie du titre à la révision actuelle. */
export const calendarRecipientAdditionInputSchema = z
  .object({
    calendarId: calendarIdSchema,
    recipientId: recipientIdSchema,
    titleRevision: titleRevisionSchema,
    ...sealedTitleFields,
  })
  .strict();

/** Retrait d'un destinataire. */
export const calendarRecipientRemovalInputSchema = z
  .object({
    calendarId: calendarIdSchema,
    recipientId: recipientIdSchema,
  })
  .strict();

/** Entrée validée d'une création de calendrier (octets décodés). */
export type CalendarCreationInput = z.infer<typeof calendarCreationInputSchema>;
/** Copie validée du titre d'un destinataire. */
export type RecipientTitleCopy = z.infer<typeof recipientTitleCopySchema>;
/** Entrée validée d'un renommage. */
export type CalendarRenameInput = z.infer<typeof calendarRenameInputSchema>;
/** Entrée validée d'une suppression. */
export type CalendarDeletionInput = z.infer<typeof calendarDeletionInputSchema>;
/** Entrée validée d'un ajout de destinataire. */
export type CalendarRecipientAdditionInput = z.infer<typeof calendarRecipientAdditionInputSchema>;
/** Entrée validée d'un retrait de destinataire. */
export type CalendarRecipientRemovalInput = z.infer<typeof calendarRecipientRemovalInputSchema>;
