/**
 * Messages affichés pour les refus des actions des calendriers (étape 5c-1),
 * des photos (étape 5c-2) et des vidéos courtes refusées avant l'envoi
 * (ADR 0037, D4). Les refus du serveur sur un item vidéo reprennent les
 * messages des photos (`itemErrorMessage`).
 *
 * Messages neutres : ils ne citent ni la base ni une valeur reçue (règle 5).
 */
import type { CalendarActionResult } from '../actions';
import type { ItemActionResult } from '../item-actions';

/** Motif de refus renvoyé par une action serveur. */
export type CalendarErrorReason = Extract<CalendarActionResult, { status: 'error' }>['reason'];

/** Message d'une panne ou d'un refus sans détail. */
export const GENERIC_ERROR =
  'Le service est momentanément indisponible. Réessayez dans quelques instants.';

/** Clés absentes du coffre de ce navigateur. */
export const KEYS_UNAVAILABLE =
  'Les clés de cet appareil sont introuvables : les calendriers ne peuvent pas être ouverts ici.';

/** Messages des refus du serveur ; les autres reçoivent le message générique. */
const REFUSAL_MESSAGES: Partial<Record<CalendarErrorReason, string>> = {
  invalid_input: 'Cette demande n’a pas pu être traitée. Rechargez la page et réessayez.',
  not_found: 'Ce calendrier ou ce contact n’existe plus. Rechargez la page.',
  forbidden: 'Cette action n’est pas possible depuis cet appareil.',
  stale: 'Ce calendrier a changé entre-temps. Rechargez la page avant de recommencer.',
  limit_reached:
    'Limite atteinte : 50 calendriers au plus, et 30 destinataires au plus par calendrier.',
  throttled: 'Trop de demandes depuis votre connexion. Réessayez plus tard.',
  not_signed_in: 'Votre session a expiré. Reconnectez-vous.',
  mfa_required:
    'Votre compte est protégé par la validation en deux étapes : reconnectez-vous et saisissez un code.',
};

/**
 * Message à afficher pour un refus.
 *
 * @param reason - Motif renvoyé par l'action.
 * @returns Le message.
 * @example
 * ```ts
 * setError(calendarErrorMessage(result.reason));
 * ```
 */
export function calendarErrorMessage(reason: CalendarErrorReason): string {
  // `Object.hasOwn` : un motif inattendu (« toString », « __proto__ ») ne doit
  // jamais renvoyer une propriété héritée d'`Object.prototype` (échec fermé).
  return Object.hasOwn(REFUSAL_MESSAGES, reason)
    ? (REFUSAL_MESSAGES[reason] ?? GENERIC_ERROR)
    : GENERIC_ERROR;
}

/** Motif de refus renvoyé par une action des photos (étape 5c-2). */
export type ItemErrorReason = Extract<ItemActionResult, { status: 'error' }>['reason'];

/** Messages des refus des actions des photos. */
const ITEM_REFUSAL_MESSAGES: Partial<Record<ItemErrorReason, string>> = {
  invalid_input: 'Cette photo n’a pas pu être envoyée. Rechargez la page et réessayez.',
  not_found: 'Cette photo ou ce calendrier n’existe plus. Rechargez la page.',
  forbidden: 'Cette action n’est pas possible depuis cet appareil.',
  stale:
    'Le calendrier a changé entre-temps (destinataires ou photo). Rechargez la page avant de recommencer.',
  frozen:
    'Cette case est déjà ouverte pour au moins un destinataire : sa photo ne peut plus être modifiée ni retirée.',
  incomplete: 'L’envoi de la photo n’est pas allé jusqu’au bout. Réessayez.',
  limit_reached: 'Limite atteinte : 200 photos par calendrier, et 300 envois par jour au plus.',
  day_full: 'Ce jour a déjà 5 photos, le maximum : retirez-en une ou choisissez un autre jour.',
  throttled: 'Trop de demandes depuis votre connexion. Réessayez plus tard.',
  not_signed_in: 'Votre session a expiré. Reconnectez-vous.',
  mfa_required:
    'Votre compte est protégé par la validation en deux étapes : reconnectez-vous et saisissez un code.',
};

/**
 * Message à afficher pour un refus d'une action des photos.
 *
 * @param reason - Motif renvoyé par l'action.
 * @returns Le message.
 * @example
 * ```ts
 * setError(itemErrorMessage(result.reason));
 * ```
 */
export function itemErrorMessage(reason: ItemErrorReason): string {
  // `Object.hasOwn` : jamais une propriété héritée d'`Object.prototype`.
  return Object.hasOwn(ITEM_REFUSAL_MESSAGES, reason)
    ? (ITEM_REFUSAL_MESSAGES[reason] ?? GENERIC_ERROR)
    : GENERIC_ERROR;
}

/** Messages des photos refusées avant tout envoi (préparation dans le navigateur). */
export const PHOTO_REJECTION_MESSAGES = {
  too_large: 'Cette photo dépasse 25 Mo.',
  unsupported: 'Choisissez une photo JPEG, PNG ou HEIC.',
  undecodable:
    'Ce navigateur ne sait pas lire cette photo (le format HEIC n’est lu que par Safari) : convertissez-la en JPEG.',
} as const;

/**
 * Messages d'une vidéo refusée avant tout envoi (ADR 0037, D4). Aucun ne
 * reprend le nom ni le contenu du fichier (règle 5).
 */
export const VIDEO_REJECTION_MESSAGES = {
  too_large: 'Cette vidéo dépasse 50 Mo : filmez-la en 1080p, ou raccourcissez-la.',
  too_long: 'Cette vidéo dure plus de 30 secondes : raccourcissez-la avant de l’envoyer.',
  unsupported: 'Choisissez une vidéo MP4 ou MOV (celles de l’appareil photo du téléphone).',
  malformed: 'Cette vidéo est abîmée ou d’un format particulier : elle ne peut pas être envoyée.',
  undecodable:
    'Ce navigateur ne sait pas lire cette vidéo (le format HEVC de l’iPhone n’est pas lu partout) : réessayez depuis Safari, ou filmez en « Le plus compatible ».',
} as const;
