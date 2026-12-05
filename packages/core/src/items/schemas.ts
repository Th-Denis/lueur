/**
 * Schémas Zod des items d'un calendrier, photos et vidéos courtes (étape
 * 5c-2, ADR 0017 ; vidéos : ADR 0037 ; marquage des cases vues : ADR 0038).
 *
 * Appliqués côté client ET côté serveur (règle 13). Ils ne bornent que la
 * FORME des entrées : la photo n'arrive jamais ici en clair (règle 1), seuls
 * ses empreintes, ses tailles chiffrées, ses clés enveloppées et leurs
 * signatures. L'existence de l'item, la propriété, le gel, l'ensemble exact
 * des destinataires et les plafonds sont décidés par la base (ADR 0015).
 *
 * Pourquoi redéclarer les tailles du format au lieu de les importer de
 * `@lueur/crypto` : `@lueur/core` ne dépend d'aucun paquet de cryptographie
 * (même choix que `keys/schemas.ts`). L'accord avec le format est garanti par
 * les domaines SQL (`public.wrapped_item_key`, `public.blake2b_256_digest`,
 * `public.media_envelope_size`) et par les tests e2e, qui envoient de vraies
 * photos chiffrées. Les plafonds en clair égalent `MAX_MEDIA_BYTES` et
 * `MAX_VIDEO_BYTES` de `@lueur/crypto` ; les enveloppes (26 214 441 et
 * 52 428 841 octets) égalent les bornes de `private.item_media_sizes_are_valid`
 * et du domaine `public.media_envelope_size`.
 */
import { z } from 'zod';

import { calendarIdSchema, recipientIdSchema } from '../calendars/schemas';
import { UUID_V7_PATTERN } from '../ids/uuid-v7';
import { base64UrlBytes, SIGNATURE_BYTES } from '../keys/schemas';

/** Taille d'une clé de contenu enveloppée (`crypto_box_seal` de 32 octets). */
export const WRAPPED_ITEM_KEY_BYTES = 80;
/** Taille d'une empreinte BLAKE2b-256 d'un fichier chiffré. */
export const MEDIA_HASH_BYTES = 32;
/**
 * Taille maximale d'une image avant chiffrement (25 Mio, format v1) : photo,
 * ou miniature de tout item (vidéo comprise).
 */
export const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
/**
 * En-tête (1 octet de version, 24 octets de nonce) et étiquette (16 octets)
 * d'un fichier chiffré : 41 octets.
 */
export const MEDIA_ENVELOPE_OVERHEAD_BYTES = 41;
/** Taille maximale d'une photo ou d'une miniature chiffrée (25 Mio + 41 octets). */
export const MAX_MEDIA_ENVELOPE_BYTES = MAX_MEDIA_BYTES + MEDIA_ENVELOPE_OVERHEAD_BYTES;
/** Taille maximale d'une vidéo avant chiffrement (50 Mio, ADR 0037). */
export const MAX_VIDEO_MEDIA_BYTES = 50 * 1024 * 1024;
/** Taille maximale d'une vidéo chiffrée (50 Mio + 41 octets, ADR 0037). */
export const MAX_VIDEO_ENVELOPE_BYTES = MAX_VIDEO_MEDIA_BYTES + MEDIA_ENVELOPE_OVERHEAD_BYTES;
/** Nombre maximal d'items d'un calendrier (`private.max_calendar_items`). */
export const CALENDAR_MAX_ITEMS = 200;
/** Accès d'un item : l'expéditeur et au plus 30 destinataires. */
const MAX_ITEM_GRANTS = 31;

/** Message unique d'une date refusée. */
const INVALID_REVEAL_MESSAGE = 'Choisissez une date et une heure d’ouverture valides.';

/** Forme canonique signée : AAAA-MM-JJTHH:MM:SS, sans fuseau ni fraction. */
const REVEAL_LOCAL_PATTERN =
  /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/;

/**
 * Date d'ouverture « flottante » (sans fuseau), à la seconde, sous la forme
 * signée par le format v1. Refuse une date qui n'existe pas (31 février) et
 * toute date hors de la plage de la base (2020 inclus à 2101 exclu,
 * `public.reveal_local_timestamp`).
 *
 * Pourquoi `Date.UTC` : simple contrôle d'existence de la date ; aucun fuseau
 * n'intervient, la date reste flottante. L'heure de l'appareil ne décide de
 * rien ici : l'ouverture est décidée par le serveur (règle 3).
 */
export const revealLocalSchema = z
  .string({ error: INVALID_REVEAL_MESSAGE })
  .max(19, { error: INVALID_REVEAL_MESSAGE })
  .refine(
    (value) => {
      const match = REVEAL_LOCAL_PATTERN.exec(value);
      if (match === null) {
        return false;
      }
      const year = Number(match[1]);
      const month = Number(match[2]);
      const day = Number(match[3]);
      if (year < 2020 || year > 2100) {
        return false;
      }
      const date = new Date(Date.UTC(year, month - 1, day));
      return date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
    },
    { error: INVALID_REVEAL_MESSAGE },
  );

/** Identifiant d'un item : UUID v7 en minuscules, comme l'exige la base. */
export const itemIdSchema = z
  .string({ error: 'Identifiant invalide.' })
  .regex(UUID_V7_PATTERN, { error: 'Identifiant invalide.' });

/**
 * Révision d'un item (1 à la création, + 1 à chaque remplacement).
 *
 * Pourquoi 2^31 − 1 et non 2^32 − 1 comme le format signé : la colonne
 * `items.revision` est un `integer` Postgres signé ; une valeur plus grande
 * serait refusée par la base, autant la refuser dès la validation.
 */
export const itemRevisionSchema = z
  .number({ error: 'Entrée invalide.' })
  .int({ error: 'Entrée invalide.' })
  .min(1, { error: 'Entrée invalide.' })
  .max(2_147_483_647, { error: 'Entrée invalide.' });

/**
 * Taille d'un fichier chiffré : au moins l'en-tête, l'étiquette et 1 octet,
 * au plus la taille d'une vidéo chiffrée. La borne propre au type (photo et
 * miniature : 25 Mio + 41 octets) est appliquée par `mediaSizesMatchType`.
 */
export const mediaEnvelopeSizeSchema = z
  .number({ error: 'Entrée invalide.' })
  .int({ error: 'Entrée invalide.' })
  .min(MEDIA_ENVELOPE_OVERHEAD_BYTES + 1, { error: 'Entrée invalide.' })
  .max(MAX_VIDEO_ENVELOPE_BYTES, { error: 'Entrée invalide.' });

/** Type de média d'un item, signé (`public.media_type`, ADR 0037). */
export const mediaTypeSchema = z.enum(['photo', 'video'], { error: 'Entrée invalide.' });

/** Type de média d'un item. */
export type MediaType = z.infer<typeof mediaTypeSchema>;

/**
 * Taille maximale du fichier principal chiffré selon le type.
 *
 * @param mediaType - Type de média.
 * @returns 50 Mio + 41 octets pour une vidéo, 25 Mio + 41 octets pour une photo.
 * @example
 * ```ts
 * maxMainEnvelopeBytes('video'); // 52 428 841
 * ```
 */
export function maxMainEnvelopeBytes(mediaType: MediaType): number {
  return mediaType === 'video' ? MAX_VIDEO_ENVELOPE_BYTES : MAX_MEDIA_ENVELOPE_BYTES;
}

/**
 * Vérifie les tailles annoncées selon le type : seul le fichier principal
 * d'une vidéo peut dépasser 25 Mio + 41 octets ; une miniature reste toujours
 * sous cette borne (même règle que `private.item_media_sizes_are_valid`).
 *
 * @param input - Type et tailles déjà validés.
 * @returns `true` si les tailles respectent le type.
 */
function mediaSizesMatchType(input: {
  readonly mediaType: MediaType;
  readonly photoSize: number;
  readonly thumbnailSize: number;
}): boolean {
  return (
    input.photoSize <= maxMainEnvelopeBytes(input.mediaType) &&
    input.thumbnailSize <= MAX_MEDIA_ENVELOPE_BYTES
  );
}

/** Accès d'un membre : clé enveloppée et signature de l'expéditeur. */
export const itemGrantSchema = z
  .object({
    recipientId: recipientIdSchema,
    wrappedKey: base64UrlBytes(WRAPPED_ITEM_KEY_BYTES),
    signature: base64UrlBytes(SIGNATURE_BYTES),
  })
  .strict();

/** Accès de tous les membres, distincts (l'expéditeur compris). */
const itemGrantsSchema = z
  .array(itemGrantSchema)
  .min(1, { error: 'Entrée invalide.' })
  .max(MAX_ITEM_GRANTS, { error: 'Entrée invalide.' })
  .refine((grants) => new Set(grants.map((grant) => grant.recipientId)).size === grants.length, {
    error: 'Entrée invalide.',
  });

/** Empreintes et tailles des deux fichiers chiffrés. */
const mediaFields = {
  photoHash: base64UrlBytes(MEDIA_HASH_BYTES),
  thumbnailHash: base64UrlBytes(MEDIA_HASH_BYTES),
  photoSize: mediaEnvelopeSizeSchema,
  thumbnailSize: mediaEnvelopeSizeSchema,
};

/**
 * Création d'un item (temps 1 de l'envoi) : identifiant tiré par le client,
 * date d'ouverture, type, empreintes, tailles et accès de chaque membre.
 */
export const itemCreationInputSchema = z
  .object({
    calendarId: calendarIdSchema,
    itemId: itemIdSchema,
    revealLocal: revealLocalSchema,
    mediaType: mediaTypeSchema,
    ...mediaFields,
    grants: itemGrantsSchema,
  })
  .strict()
  .refine(mediaSizesMatchType, { error: 'Entrée invalide.' });

/**
 * Remplacement du média : révision suivante, type (une photo peut devenir
 * une vidéo et inversement, ADR 0037, D3), nouveaux fichiers et accès.
 */
export const itemReplacementInputSchema = z
  .object({
    itemId: itemIdSchema,
    revision: itemRevisionSchema.min(2, { error: 'Entrée invalide.' }),
    mediaType: mediaTypeSchema,
    ...mediaFields,
    grants: itemGrantsSchema,
  })
  .strict()
  .refine(mediaSizesMatchType, { error: 'Entrée invalide.' });

/** Confirmation de l'envoi des deux fichiers d'une révision (temps 3). */
export const itemConfirmationInputSchema = z
  .object({
    itemId: itemIdSchema,
    revision: itemRevisionSchema,
  })
  .strict();

/** Retrait d'un item. */
export const itemDeletionInputSchema = z
  .object({
    itemId: itemIdSchema,
  })
  .strict();

/** Accès donné après coup à un item, pour un destinataire ajouté. */
export const itemKeyAdditionSchema = z
  .object({
    itemId: itemIdSchema,
    revision: itemRevisionSchema,
    wrappedKey: base64UrlBytes(WRAPPED_ITEM_KEY_BYTES),
    signature: base64UrlBytes(SIGNATURE_BYTES),
  })
  .strict();

/**
 * Accès d'un destinataire ajouté, pour les items existants du calendrier
 * (`public.add_item_keys`) : 1 à 200 items distincts.
 */
export const itemKeysAdditionInputSchema = z
  .object({
    calendarId: calendarIdSchema,
    recipientId: recipientIdSchema,
    keys: z
      .array(itemKeyAdditionSchema)
      .min(1, { error: 'Entrée invalide.' })
      .max(CALENDAR_MAX_ITEMS, { error: 'Entrée invalide.' })
      .refine((keys) => new Set(keys.map((key) => key.itemId)).size === keys.length, {
        error: 'Entrée invalide.',
      }),
  })
  .strict();

/**
 * Rôle d'un fichier chiffré dans le stockage : `photo` est le fichier
 * principal de l'item, photo ou vidéo (nom historique, ADR 0037).
 */
export const mediaPartSchema = z.enum(['photo', 'thumbnail'], { error: 'Entrée invalide.' });

/**
 * Plafond d'un fichier chiffré selon son rôle, quand le type de l'item n'est
 * pas (encore) vérifié : le fichier principal peut être une vidéo. La borne
 * exacte du type signé est appliquée ensuite par la base (envoi) ou par
 * `openItemMedia` (ouverture).
 *
 * @param part - `photo` (fichier principal) ou `thumbnail`.
 * @returns 50 Mio + 41 octets pour le fichier principal, 25 Mio + 41 octets
 *   pour une miniature.
 * @example
 * ```ts
 * maxPartEnvelopeBytes('thumbnail'); // 26 214 441
 * ```
 */
export function maxPartEnvelopeBytes(part: 'photo' | 'thumbnail'): number {
  return part === 'photo' ? MAX_VIDEO_ENVELOPE_BYTES : MAX_MEDIA_ENVELOPE_BYTES;
}

/**
 * Adresse d'un dépôt de fichier : item, révision et rôle (route d'envoi). La
 * révision arrive du chemin de l'URL, donc en texte : elle est convertie ici.
 */
export const mediaUploadTargetSchema = z
  .object({
    itemId: itemIdSchema,
    revision: z
      .string({ error: 'Entrée invalide.' })
      // Décimal sans zéro de tête ni signe, 10 chiffres au plus : une seule
      // écriture par révision (le chemin du fichier dans le bucket en dépend),
      // et `Number` ne reçoit jamais de texte arbitraire.
      .regex(/^[1-9]\d{0,9}$/, { error: 'Entrée invalide.' })
      .transform(Number)
      .pipe(itemRevisionSchema),
    part: mediaPartSchema,
  })
  .strict();

/**
 * Nombre maximal d'items marqués « vus » en une fois (ADR 0038, D1) : la
 * borne de `public.mark_items_seen`, plus que le plafond d'items d'un
 * calendrier (200).
 */
export const MAX_SEEN_ITEMS_PER_CALL = 250;

/**
 * Items à marquer « vus » par le destinataire (ADR 0038, D1) : de 1 à
 * `MAX_SEEN_ITEMS_PER_CALL` identifiants, sans doublon. La base n'accepte que
 * des items déjà ouverts pour lui ; les autres sont ignorés en silence.
 *
 * Pourquoi refuser les doublons plutôt que les fusionner : l'interface n'en
 * envoie jamais ; un tableau qui en contient n'est pas une entrée légitime
 * (règle 13), et le message reste le même que pour toute entrée invalide.
 *
 * @example
 * ```ts
 * const parsed = seenItemIdsSchema.safeParse(itemIds);
 * if (!parsed.success) return { outcome: 'invalid_input' };
 * ```
 */
export const seenItemIdsSchema = z
  .array(itemIdSchema, { error: 'Entrée invalide.' })
  .min(1, { error: 'Entrée invalide.' })
  .max(MAX_SEEN_ITEMS_PER_CALL, { error: 'Entrée invalide.' })
  .refine((ids) => new Set(ids).size === ids.length, { error: 'Entrée invalide.' });

/** Entrée validée d'une création d'item (octets décodés). */
export type ItemCreationInput = z.infer<typeof itemCreationInputSchema>;
/** Entrée validée d'un remplacement. */
export type ItemReplacementInput = z.infer<typeof itemReplacementInputSchema>;
/** Entrée validée d'une confirmation d'envoi. */
export type ItemConfirmationInput = z.infer<typeof itemConfirmationInputSchema>;
/** Entrée validée d'un retrait. */
export type ItemDeletionInput = z.infer<typeof itemDeletionInputSchema>;
/** Entrée validée d'un ajout d'accès. */
export type ItemKeysAdditionInput = z.infer<typeof itemKeysAdditionInputSchema>;
/** Accès validé d'un membre. */
export type ItemGrantInput = z.infer<typeof itemGrantSchema>;
/** Rôle d'un fichier chiffré. */
export type MediaPartName = z.infer<typeof mediaPartSchema>;
/** Adresse validée d'un dépôt de fichier. */
export type MediaUploadTarget = z.infer<typeof mediaUploadTargetSchema>;
/** Items validés à marquer « vus ». */
export type SeenItemIds = z.infer<typeof seenItemIdsSchema>;
