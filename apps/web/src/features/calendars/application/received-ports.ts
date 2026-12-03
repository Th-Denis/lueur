/**
 * Ports de la vue destinataire (étape 7a, ADR 0019, D1).
 *
 * Tout est lu sous le JWT de l'utilisateur : la RLS de 5b ne montre au
 * destinataire que SA copie du titre, les cases avec leur seule date et, pour
 * une case déjà ouverte pour lui, l'item et SA clé enveloppée. Rien de ce qui
 * transite ici n'est en clair : copies scellées, clés enveloppées, signatures
 * et empreintes (base64url), que le navigateur vérifie avant d'ouvrir quoi que
 * ce soit (règle 1).
 */
import type { MediaType } from '@lueur/core';

import type { VerifiedSession } from '../../auth/application/ports';
import type { EncodedItemGrant } from './item-ports';

/** Calendrier reçu : la copie du titre scellée pour le destinataire. */
export interface ReceivedCalendar {
  /** Identifiant du calendrier (UUID v7, signé avec le titre). */
  readonly id: string;
  /** Propriétaire : sa clé de signature authentifie le titre et les photos. */
  readonly ownerId: string;
  /** Révision des copies du titre (signée). */
  readonly titleRevision: number;
  /** Copie scellée du destinataire (304 octets, base64url). */
  readonly sealedTitle: string;
  /** Signature du propriétaire sur cette copie (64 octets, base64url). */
  readonly titleSignature: string;
  /** Date d'ajout du destinataire (ISO 8601, UTC) : ordre d'affichage. */
  readonly receivedAt: string;
}

/**
 * Case d'un calendrier reçu. Une case fermée ne porte que sa date : la RLS ne
 * donne rien d'autre avant l'ouverture.
 */
export interface CalendarSlot {
  /** Identifiant de l'item. */
  readonly itemId: string;
  /** Date d'ouverture flottante, AAAA-MM-JJTHH:MM:SS. */
  readonly revealLocal: string;
  /** `true` si la base a décidé que la case est ouverte pour ce compte. */
  readonly isOpen: boolean;
}

/**
 * Item d'une case ouverte : les champs signés par l'expéditeur et l'accès du
 * destinataire. Le navigateur vérifie tout (`openItemMedia`) avant d'ouvrir.
 */
export interface OpenedItem {
  /** Identifiant (signé). */
  readonly id: string;
  /** Révision actuelle (signée). */
  readonly revision: number;
  /** Expéditeur (signé). */
  readonly senderId: string;
  /** Date d'ouverture flottante (signée). */
  readonly revealLocal: string;
  /** Type de média, signé : photo ou vidéo (ADR 0037). */
  readonly mediaType: MediaType;
  /** Empreinte de la photo chiffrée (32 octets, base64url). */
  readonly photoHash: string;
  /** Empreinte de la miniature chiffrée (32 octets, base64url). */
  readonly thumbnailHash: string;
  /** Accès du destinataire (clé enveloppée et signature). */
  readonly grant: EncodedItemGrant;
}

/** Contenu d'un calendrier reçu. */
export interface ReceivedCalendarDetail {
  /** Copie du titre du destinataire. */
  readonly calendar: ReceivedCalendar;
  /**
   * Cases, par date d'ouverture croissante (ordre rendu par
   * `calendar_item_slots` : `reveal_local`, puis identifiant).
   */
  readonly slots: readonly CalendarSlot[];
  /**
   * Items des seules cases ouvertes, avec la clé enveloppée du destinataire
   * pour la révision actuelle ; un item sans accès à jour est absent.
   */
  readonly openedItems: readonly OpenedItem[];
}

/** Port : lecture des calendriers reçus (JWT de l'utilisateur, RLS). */
export interface ReceivedDirectory {
  /**
   * Liste les calendriers actifs dont le compte est destinataire.
   *
   * @param session - Session vérifiée.
   * @returns Les calendriers, ou `null` si la base ne répond pas. Une ligne
   *   de forme inattendue est ignorée.
   */
  listReceived(session: VerifiedSession): Promise<readonly ReceivedCalendar[] | null>;
  /**
   * Lit un calendrier reçu, ses cases et les items des cases ouvertes.
   *
   * @param session - Session vérifiée.
   * @param calendarId - Identifiant déjà validé.
   * @returns Le contenu, `not_found` (pas destinataire, absent ou supprimé :
   *   aucune distinction), ou `null` si la base ne répond pas.
   */
  readReceived(
    session: VerifiedSession,
    calendarId: string,
  ): Promise<ReceivedCalendarDetail | 'not_found' | null>;
}
