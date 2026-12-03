/**
 * Ports des réactions sur une photo reçue (ADR 0036).
 *
 * Rien de ce qui transite ici n'est en clair (règle 1) : deux copies
 * scellées (pour l'expéditeur, pour l'auteur) et la signature de l'auteur,
 * en base64url. Le navigateur vérifie la signature avant d'ouvrir quoi que
 * ce soit.
 */
import type { ItemReactionDeletionInput, ItemReactionInput } from '@lueur/core';

import type { AuthDependencies, VerifiedSession } from '../../auth/application/ports';

/**
 * Réaction stockée, telle que la base la rend (sous RLS). Une « tombe »
 * (réaction retirée, ADR 0036) n'a pas de scellés : seule sa signature de
 * retrait et sa révision restent, pour que la révision ne reparte jamais à 1.
 */
export interface StoredReaction {
  /** Photo concernée. */
  readonly itemId: string;
  /** Auteur (un destinataire de la photo). */
  readonly authorId: string;
  /** Révision (signée). */
  readonly revision: number;
  /** Copie scellée pour l'expéditeur (2 096 octets, base64url), `null` pour une tombe. */
  readonly sealedForSender: string | null;
  /** Copie scellée pour l'auteur (2 096 octets, base64url), `null` pour une tombe. */
  readonly sealedForAuthor: string | null;
  /** Signature de l'auteur, de la réaction ou du retrait (64 octets, base64url). */
  readonly signature: string;
}

/** Résultat d'une écriture, en liste fermée. */
export type ReactionWriteResult =
  | 'done'
  /** Photo inconnue, pas encore ouverte, ou dont je suis l'expéditeur. */
  | 'not_found'
  /** Session non liée à un appareil vérifié. */
  | 'forbidden'
  /** Révision qui n'est pas la suivante : relire puis recommencer. */
  | 'stale'
  /** Forme refusée par la base (défense en profondeur). */
  | 'invalid_input'
  /** Panne, sans détail. */
  | 'failed';

/** Port : lecture et écriture des réactions. */
export interface ReactionStore {
  /**
   * Écrit ma réaction (création ou nouvelle révision) par
   * `public.set_item_reaction`.
   *
   * @param session - Session vérifiée (compte et session tirés du JWT).
   * @param input - Entrée validée par Zod.
   * @returns Le résultat fermé.
   */
  write(session: VerifiedSession, input: ItemReactionInput): Promise<ReactionWriteResult>;
  /**
   * Retire ma réaction sur une photo : elle devient une tombe signée
   * (`public.delete_item_reaction`, sans effet s'il n'y a rien à retirer).
   *
   * @param session - Session vérifiée.
   * @param input - Photo, révision de la tombe et signature, validées par Zod.
   * @returns Le résultat fermé.
   */
  remove(session: VerifiedSession, input: ItemReactionDeletionInput): Promise<ReactionWriteResult>;
  /**
   * Lit ma réaction sur une photo (RLS : la mienne seulement).
   *
   * @param session - Session vérifiée.
   * @param itemId - Photo, déjà validée.
   * @returns La réaction (ou sa tombe), `none` s'il n'y en a pas, ou `null`
   *   si la base ne répond pas ou rend une ligne de forme inattendue (échec
   *   fermé : relecture de sécurité, N2).
   */
  readMine(session: VerifiedSession, itemId: string): Promise<StoredReaction | 'none' | null>;
  /**
   * Liste les réactions reçues sur les photos d'un de mes calendriers (RLS :
   * l'expéditeur lit les réactions de ses items).
   *
   * @param session - Session vérifiée.
   * @param calendarId - Calendrier, déjà validé.
   * @returns Les réactions (lignes mal formées écartées), ou `null` si la
   *   base ne répond pas.
   */
  listForSender(
    session: VerifiedSession,
    calendarId: string,
  ): Promise<readonly StoredReaction[] | null>;
}

/** Dépendances des cas d'usage des réactions. */
export interface ReactionDependencies {
  /** Session, étape MFA et compteur par IP (partagés avec les calendriers). */
  readonly auth: AuthDependencies;
  /** Lecture et écriture des réactions. */
  readonly reactions: ReactionStore;
}
