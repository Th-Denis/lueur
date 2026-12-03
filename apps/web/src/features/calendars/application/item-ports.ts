/**
 * Ports des photos d'un calendrier (étape 5c-2, ADR 0017).
 *
 * Même répartition que les calendriers (ADR 0016, D6) :
 * - lecture (`ItemDirectory`) sous le JWT de l'utilisateur : la RLS ne montre
 *   à l'expéditeur que ses items, et sa propre clé enveloppée d'un item prêt ;
 * - écritures (`ItemWriter`) par les fonctions `service_role` de l'étape 5b,
 *   qui décident seules (appareil vérifié, propriété, gel, révision, ensemble
 *   exact des accès, plafonds) ;
 * - fichiers chiffrés (`MediaStore`) déposés et purgés par le serveur dans le
 *   bucket privé, sans jamais remplacer un fichier existant (relecture 5b, N6).
 *
 * La photo n'existe ici que chiffrée (règle 1) : empreintes, tailles, clés
 * enveloppées, signatures et fichiers chiffrés opaques.
 */
import type { MediaPartName, MediaType } from '@lueur/core';

import type { UploadSlots } from '../../../server/security/upload-slots';
import type { AuthDependencies, VerifiedSession } from '../../auth/application/ports';

/**
 * Port : tâches exécutées APRÈS l'envoi de la réponse (Next.js `after()`),
 * pour les purges de fichiers (5c-2). Défini à l'étape 4b pour l'email de
 * synthèse des invitations, désormais différé par le planificateur (8b-1,
 * ADR 0023) : il ne sert plus qu'ici.
 */
export interface BackgroundTasks {
  /**
   * Planifie une tâche après la réponse. La tâche ne doit jamais lever : ses
   * erreurs sont signalées par un code technique anonyme.
   *
   * @param task - Tâche à exécuter une fois la réponse envoyée.
   */
  schedule(task: () => Promise<void>): void;
}

/** Accès d'un membre à un item (clé enveloppée et signature, base64url). */
export interface EncodedItemGrant {
  /** Clé de contenu enveloppée pour ce membre (80 octets). */
  readonly wrappedKey: string;
  /** Signature Ed25519 de l'expéditeur sur l'item et cet accès (64 octets). */
  readonly signature: string;
}

/** Item de l'expéditeur, tel que la page le transmet au navigateur. */
export interface OwnedItem {
  /** Identifiant (UUID v7, signé). */
  readonly id: string;
  /** Révision actuelle (signée). */
  readonly revision: number;
  /** Date d'ouverture flottante, forme signée AAAA-MM-JJTHH:MM:SS. */
  readonly revealLocal: string;
  /** Type de média, signé : photo ou vidéo (ADR 0037). */
  readonly mediaType: MediaType;
  /** `pending` tant que les deux fichiers ne sont pas confirmés. */
  readonly status: 'pending' | 'ready';
  /** Empreinte du fichier chiffré de la photo (32 octets, base64url). */
  readonly photoHash: string;
  /** Empreinte du fichier chiffré de la miniature (32 octets, base64url). */
  readonly thumbnailHash: string;
  /**
   * Accès de l'expéditeur lui-même, lisible seulement pour un item prêt :
   * il sert à donner l'accès à un destinataire ajouté après coup.
   */
  readonly ownerGrant: EncodedItemGrant | null;
  /**
   * `true` si la case est déjà ouverte pour au moins un destinataire (gel,
   * lu par `public.calendar_item_slots`, `is_open` côté propriétaire) : sa
   * photo ne peut plus être remplacée ni retirée. Indication d'AFFICHAGE
   * seulement (ADR 0026) : la base reste seule juge du gel (55000 au
   * remplacement ou au retrait), et un item en attente vaut toujours `false`.
   */
  readonly frozen: boolean;
}

/** Item visé par un dépôt de fichier : ce que la route doit vérifier. */
export interface UploadableItem {
  /** Calendrier de l'item : premier segment du chemin dans le bucket. */
  readonly calendarId: string;
  /** Révision actuelle : seul un dépôt pour CETTE révision est accepté. */
  readonly revision: number;
  /** Seul un item `pending` accepte un dépôt. */
  readonly status: 'pending' | 'ready';
  /** Type de la révision en attente : borne le fichier principal (ADR 0037). */
  readonly mediaType: MediaType;
  /** Taille exacte annoncée pour la photo chiffrée (création ou remplacement). */
  readonly photoSize: number;
  /** Taille exacte annoncée pour la miniature chiffrée. */
  readonly thumbnailSize: number;
}

/** Port : lecture des items de l'expéditeur (JWT de l'utilisateur, RLS). */
export interface ItemDirectory {
  /**
   * Liste les items d'un calendrier du compte, avec son propre accès.
   *
   * @param session - Session vérifiée.
   * @param calendarId - Calendrier (identifiant déjà validé).
   * @returns Les items, ou `null` si la base ne répond pas. Une ligne de
   *   forme inattendue est ignorée.
   */
  listOwned(session: VerifiedSession, calendarId: string): Promise<readonly OwnedItem[] | null>;
  /**
   * Lit un item du compte pour un dépôt de fichier ou un retrait.
   *
   * @param session - Session vérifiée.
   * @param itemId - Item (identifiant déjà validé).
   * @returns L'item, `not_found` (absent ou d'un autre compte : aucune
   *   distinction), ou `null` si la base ne répond pas.
   */
  readOwned(session: VerifiedSession, itemId: string): Promise<UploadableItem | 'not_found' | null>;
}

/** Accès décodé d'un membre, à déposer avec l'item. */
export interface ItemGrantBytes {
  /** Membre (expéditeur ou destinataire). */
  readonly recipientId: string;
  /** Clé de contenu enveloppée pour ce membre (80 octets). */
  readonly wrappedKey: Uint8Array;
  /** Signature de l'expéditeur sur l'item et cet accès (64 octets). */
  readonly signature: Uint8Array;
}

/** Empreintes et tailles des deux fichiers chiffrés d'une révision. */
export interface ItemMediaFields {
  /** Type signé du fichier principal (ADR 0037). */
  readonly mediaType: MediaType;
  /** BLAKE2b-256 de la photo chiffrée (32 octets). */
  readonly photoHash: Uint8Array;
  /** BLAKE2b-256 de la miniature chiffrée (32 octets). */
  readonly thumbnailHash: Uint8Array;
  /** Taille exacte de la photo chiffrée, vérifiée au dépôt et à la confirmation. */
  readonly photoSize: number;
  /** Taille exacte de la miniature chiffrée. */
  readonly thumbnailSize: number;
}

/** Accès donné après coup à un item (décodé). */
export interface ItemKeyBytes {
  /** Item concerné. */
  readonly itemId: string;
  /** Révision couverte par la signature : refusée par la base si elle a changé. */
  readonly revision: number;
  /** Clé de contenu enveloppée pour le destinataire ajouté (80 octets). */
  readonly wrappedKey: Uint8Array;
  /** Signature de l'expéditeur sur l'item et cet accès (64 octets). */
  readonly signature: Uint8Array;
}

/**
 * Résultat d'une écriture d'item, dans une liste fermée tirée des codes de
 * la base (ADR 0015) :
 * - `not_found` (P0002) : calendrier, item ou destinataire absent ;
 * - `forbidden` (42501) : appareil non vérifié ;
 * - `stale` (40001) : révision ou destinataires changés entre-temps ;
 * - `frozen` (55000 sur un remplacement ou un retrait) : case déjà ouverte
 *   pour un destinataire ;
 * - `incomplete` (55000 sur une confirmation) : fichier absent ou de taille
 *   différente ;
 * - `limit_reached` (23514) : 200 items, ou 300 envois par 24 h ;
 * - `day_full` (23514 « trop de photos ce jour-là », création seulement) :
 *   5 photos déjà prévues ce jour-là dans ce calendrier (ADR 0026, D4) ;
 * - `invalid_input` (22023) : forme refusée par la base, ou identifiant pris ;
 * - `failed` : toute autre erreur, signalée sans détail (règle 5).
 */
export type ItemWriteResult =
  | 'done'
  | 'not_found'
  | 'forbidden'
  | 'stale'
  | 'frozen'
  | 'incomplete'
  | 'limit_reached'
  | 'day_full'
  | 'invalid_input'
  | 'failed';

/** Port : écritures par les fonctions `service_role` de l'étape 5b. */
export interface ItemWriter {
  /**
   * Crée un item en `pending` avec tous ses accès (`public.create_item`).
   *
   * @param session - Session vérifiée (identité et session transmises à la base).
   * @param calendarId - Calendrier du compte.
   * @param itemId - Identifiant UUID v7 tiré par le navigateur.
   * @param revealLocal - Date d'ouverture, forme signée AAAA-MM-JJTHH:MM:SS.
   * @param media - Empreintes et tailles des fichiers chiffrés.
   * @param grants - Accès de l'expéditeur et de tous les destinataires actuels.
   * @returns `done`, ou un résultat fermé.
   */
  createItem(
    session: VerifiedSession,
    calendarId: string,
    itemId: string,
    revealLocal: string,
    media: ItemMediaFields,
    grants: readonly ItemGrantBytes[],
  ): Promise<ItemWriteResult>;
  /**
   * Remplace la photo : révision suivante en `pending`
   * (`public.replace_item_media`).
   *
   * @param session - Session vérifiée.
   * @param itemId - Item du compte.
   * @param revision - Nouvelle révision (actuelle + 1), signée.
   * @param media - Empreintes et tailles des nouveaux fichiers chiffrés.
   * @param grants - Nouveaux accès de tous les membres.
   * @returns `done`, `frozen`, `stale`, ou un autre résultat fermé.
   */
  replaceItem(
    session: VerifiedSession,
    itemId: string,
    revision: number,
    media: ItemMediaFields,
    grants: readonly ItemGrantBytes[],
  ): Promise<ItemWriteResult>;
  /**
   * Confirme l'envoi des deux fichiers (`public.mark_item_uploaded`).
   *
   * @param session - Session vérifiée.
   * @param itemId - Item du compte.
   * @param revision - Révision dont les deux fichiers sont déposés.
   * @returns `done` (aussi si l'item était déjà prêt à cette révision),
   *   `incomplete`, `stale`, ou un autre résultat fermé.
   */
  confirmUpload(
    session: VerifiedSession,
    itemId: string,
    revision: number,
  ): Promise<ItemWriteResult>;
  /**
   * Retire un item (`public.delete_item`).
   *
   * @param session - Session vérifiée.
   * @param itemId - Item du compte.
   * @returns `done`, `frozen`, `not_found`, ou un autre résultat fermé.
   */
  deleteItem(session: VerifiedSession, itemId: string): Promise<ItemWriteResult>;
  /**
   * Dépose les accès d'un destinataire ajouté (`public.add_item_keys`). Une
   * clé déjà déposée pour un item est laissée en place (reprise possible).
   *
   * @param session - Session vérifiée.
   * @param calendarId - Calendrier du compte.
   * @param recipientId - Destinataire actuel du calendrier.
   * @param keys - Un accès par item prêt.
   * @returns `done`, `stale` (un item a changé), `not_found`, ou un autre
   *   résultat fermé.
   */
  addItemKeys(
    session: VerifiedSession,
    calendarId: string,
    recipientId: string,
    keys: readonly ItemKeyBytes[],
  ): Promise<ItemWriteResult>;
}

/** Adresse d'un fichier chiffré dans le bucket. */
export interface MediaObjectAddress {
  /** Calendrier (premier segment du chemin). */
  readonly calendarId: string;
  /** Item. */
  readonly itemId: string;
  /** Révision : chaque révision a son propre dossier, jamais réécrit. */
  readonly revision: number;
  /** Photo ou miniature. */
  readonly part: MediaPartName;
}

/** Résultat d'un dépôt : déposé, déjà présent (jamais remplacé), ou panne. */
export type MediaUploadResult = 'stored' | 'exists' | 'failed';

/** Port : fichiers chiffrés du bucket privé, gérés par le serveur seulement. */
export interface MediaStore {
  /**
   * Dépose un fichier chiffré SANS jamais remplacer un fichier existant.
   *
   * @param address - Chemin du fichier.
   * @param bytes - Fichier chiffré (opaque).
   * @returns `stored`, `exists` (refus de réécriture) ou `failed`.
   */
  upload(address: MediaObjectAddress, bytes: Uint8Array): Promise<MediaUploadResult>;
  /**
   * Supprime les fichiers des révisions d'un item STRICTEMENT PLUS ANCIENNES
   * que `keepRevision` (toutes si `null`). Une révision plus récente n'est
   * jamais touchée (relecture 5c-2, N1). Ne lève jamais : une panne est
   * signalée sans détail et les orphelins sont rattrapés par le nettoyage
   * horaire de la maintenance (étape 8a, ADR 0022, D3).
   *
   * @param calendarId - Calendrier.
   * @param itemId - Item.
   * @param keepRevision - Révision confirmée à garder (avec les plus
   *   récentes), ou `null` pour tout supprimer (item retiré).
   * @returns Une promesse résolue une fois la purge tentée.
   */
  purge(calendarId: string, itemId: string, keepRevision: number | null): Promise<void>;
}

/** Dépendances des cas d'usage des photos. */
export interface ItemDependencies {
  /** Session, MFA, compteurs. */
  readonly auth: AuthDependencies;
  /** Lectures sous RLS. */
  readonly directory: ItemDirectory;
  /** Écritures par les fonctions `service_role`. */
  readonly writer: ItemWriter;
  /** Fichiers chiffrés du bucket privé. */
  readonly media: MediaStore;
  /** Purges exécutées après la réponse (`after()` de Next.js). */
  readonly background: BackgroundTasks;
  /** Places d'envoi simultanées (relecture 5c-2, N2). */
  readonly uploadSlots: UploadSlots;
}
