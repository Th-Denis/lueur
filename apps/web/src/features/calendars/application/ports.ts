/**
 * Ports de la gestion des calendriers et de leurs destinataires (étape 5c-1,
 * ADR 0016).
 *
 * La couche application ne connaît ni Supabase ni Next.js : elle manipule ces
 * interfaces, implémentées dans `infrastructure/` et assemblées dans
 * `interface/composition.ts`. Les doublures de test sont dans
 * `test-doubles.ts`.
 *
 * Répartition des clients (même choix qu'aux étapes 4b et 4c, ADR 0016, D6) :
 * - lecture (`CalendarDirectory`) sous le JWT de l'utilisateur : la RLS
 *   décide de ce qu'il voit (ses calendriers, depuis un appareil vérifié) ;
 * - écritures (`CalendarWriter`) par les fonctions `service_role` de la base
 *   (ADR 0015), qui reçoivent la session et décident seules (appareil
 *   vérifié, propriété, plafonds, révision, ensemble exact des destinataires).
 *
 * Le titre n'existe ici qu'en copies SCELLÉES et signées : il est scellé et
 * ouvert dans le navigateur (règle 1). Les valeurs binaires voyagent vers le
 * navigateur en base64url.
 */
import type { AuthDependencies, VerifiedSession } from '../../auth/application/ports';
import type { ContactDirectory } from '../../contacts/application/ports';

/** Calendrier du compte, tel que la page le transmet au navigateur. */
export interface OwnedCalendar {
  /** Identifiant (UUID v7, signé dans chaque copie du titre). */
  readonly id: string;
  /** Révision actuelle du titre (1 à la création, + 1 à chaque renommage). */
  readonly titleRevision: number;
  /** Copie du titre scellée pour le propriétaire, en base64url (304 octets). */
  readonly sealedTitle: string;
  /** Signature Ed25519 du propriétaire sur sa copie, en base64url (64 octets). */
  readonly titleSignature: string;
  /** Date de création (ISO 8601, UTC), pour l'ordre d'affichage. */
  readonly createdAt: string;
}

/** Calendrier du compte avec ses destinataires actuels. */
export interface OwnedCalendarDetail {
  readonly calendar: OwnedCalendar;
  /** Comptes destinataires (des contacts du propriétaire). */
  readonly recipientIds: readonly string[];
}

/** Port : lecture des calendriers du compte (JWT de l'utilisateur, RLS). */
export interface CalendarDirectory {
  /**
   * Liste les calendriers actifs (non supprimés) du compte.
   *
   * @param session - Session vérifiée (l'identité sert au filtre, la RLS
   *   reste seule juge).
   * @returns Les calendriers, ou `null` si la base ne répond pas. Une ligne
   *   de forme inattendue est ignorée.
   */
  listOwned(session: VerifiedSession): Promise<readonly OwnedCalendar[] | null>;
  /**
   * Lit un calendrier actif du compte et ses destinataires.
   *
   * @param session - Session vérifiée.
   * @param calendarId - Identifiant déjà validé (UUID v7).
   * @returns Le calendrier, `not_found` s'il n'existe pas, n'appartient pas
   *   au compte ou est supprimé (aucune distinction, comme la RLS), ou `null`
   *   si la base ne répond pas.
   */
  readOwned(
    session: VerifiedSession,
    calendarId: string,
  ): Promise<OwnedCalendarDetail | 'not_found' | null>;
}

/** Copie du titre scellée pour un membre, et signature du propriétaire. */
export interface SealedTitleCopy {
  /** Copie scellée (304 octets). */
  readonly sealedTitle: Uint8Array;
  /** Signature Ed25519 du propriétaire (64 octets). */
  readonly titleSignature: Uint8Array;
}

/** Copie du titre d'un destinataire, dans un renommage. */
export interface RecipientSealedTitleCopy extends SealedTitleCopy {
  readonly recipientId: string;
}

/**
 * Résultat d'une écriture, dans une liste fermée tirée des codes de la base :
 * - `not_found` (P0002, ou `false` renvoyé) : calendrier ou contact absent ;
 * - `forbidden` (42501) : appareil non vérifié ;
 * - `stale` (40001) : révision ou destinataires changés entre-temps ;
 * - `limit_reached` (23514) : plafond de calendriers ou de destinataires ;
 * - `invalid_input` (22023) : forme refusée par la base, ou identifiant pris ;
 * - `failed` : toute autre erreur, signalée sans détail (règle 5).
 */
export type CalendarWriteResult =
  'done' | 'not_found' | 'forbidden' | 'stale' | 'limit_reached' | 'invalid_input' | 'failed';

/**
 * Port : écritures par les fonctions `service_role` de la base (ADR 0015).
 * Les erreurs de la base deviennent des résultats fermés ; toute erreur
 * imprévue devient `failed`, sans détail (règle 5).
 */
export interface CalendarWriter {
  /**
   * Crée un calendrier (`public.create_calendar`).
   *
   * @param session - Session vérifiée du propriétaire.
   * @param calendarId - Identifiant UUID v7 choisi par le navigateur.
   * @param ownerCopy - Copie du titre du propriétaire (révision 1).
   * @returns `done`, `invalid_input` (identifiant pris ou forme refusée),
   *   `limit_reached` (50 calendriers actifs), `forbidden` ou `failed`.
   */
  createCalendar(
    session: VerifiedSession,
    calendarId: string,
    ownerCopy: SealedTitleCopy,
  ): Promise<CalendarWriteResult>;
  /**
   * Renomme un calendrier (`public.set_calendar_title`) : nouvelle révision,
   * copie du propriétaire et de chaque destinataire actuel.
   *
   * @param session - Session vérifiée du propriétaire.
   * @param calendarId - Calendrier.
   * @param titleRevision - Nouvelle révision (actuelle + 1).
   * @param ownerCopy - Copie du propriétaire.
   * @param recipientCopies - Copies de TOUS les destinataires actuels.
   * @returns `done`, `stale` (révision ou destinataires changés),
   *   `not_found`, `invalid_input`, `forbidden` ou `failed`.
   */
  renameCalendar(
    session: VerifiedSession,
    calendarId: string,
    titleRevision: number,
    ownerCopy: SealedTitleCopy,
    recipientCopies: readonly RecipientSealedTitleCopy[],
  ): Promise<CalendarWriteResult>;
  /**
   * Supprime un calendrier (`public.delete_calendar`, suppression logique).
   *
   * @param session - Session vérifiée du propriétaire.
   * @param calendarId - Calendrier.
   * @returns `done`, `not_found` (`false` : absent, d'un autre compte ou déjà
   *   supprimé), `forbidden` ou `failed`.
   */
  deleteCalendar(session: VerifiedSession, calendarId: string): Promise<CalendarWriteResult>;
  /**
   * Ajoute un contact aux destinataires (`public.add_calendar_recipient`).
   *
   * @param session - Session vérifiée du propriétaire.
   * @param calendarId - Calendrier.
   * @param recipientId - Contact à ajouter.
   * @param titleRevision - Révision actuelle du titre.
   * @param copy - Copie du titre scellée pour ce contact.
   * @returns `done` (ajouté, ou déjà destinataire : `false` de la base),
   *   `stale`, `not_found`, `limit_reached` (30 destinataires),
   *   `invalid_input`, `forbidden` ou `failed`.
   */
  addRecipient(
    session: VerifiedSession,
    calendarId: string,
    recipientId: string,
    titleRevision: number,
    copy: SealedTitleCopy,
  ): Promise<CalendarWriteResult>;
  /**
   * Retire un destinataire (`public.remove_calendar_recipient`).
   *
   * @param session - Session vérifiée du propriétaire.
   * @param calendarId - Calendrier.
   * @param recipientId - Destinataire à retirer.
   * @returns `done`, `not_found` (`false` : pas destinataire, ou calendrier
   *   absent), `forbidden` ou `failed`.
   */
  removeRecipient(
    session: VerifiedSession,
    calendarId: string,
    recipientId: string,
  ): Promise<CalendarWriteResult>;
}

/** Dépendances des cas d'usage des calendriers. */
export interface CalendarDependencies {
  /** Session, MFA, compteurs, horloge. */
  readonly auth: AuthDependencies;
  readonly directory: CalendarDirectory;
  readonly writer: CalendarWriter;
  /**
   * Contacts du compte, avec leur jeu de clés actif et leur vérification
   * enregistrée : le navigateur en a besoin pour sceller le titre et décider
   * qui peut recevoir une copie (ADR 0016, D4).
   */
  readonly contacts: ContactDirectory;
}
