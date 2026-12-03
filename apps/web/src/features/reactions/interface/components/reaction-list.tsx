'use client';

/**
 * Réactions reçues sur une photo, côté expéditeur (ADR 0036, D4) : pseudo,
 * emoji et mot de chaque destinataire qui a réagi.
 *
 * Le mot est affiché comme du texte (React échappe tout) : aucun HTML d'un
 * destinataire n'est interprété.
 */
import type { ReactNode } from 'react';

import type { OpenedReaction } from '../owner-reactions';

/** Propriétés de la liste. */
export interface ReactionListProps {
  /** Réactions ouvertes de la photo (peut être vide). */
  readonly reactions: readonly OpenedReaction[];
  /** Nom de la photo, pour le nom accessible de la liste. */
  readonly photoName: string;
}

/**
 * Liste des réactions d'une photo.
 *
 * @param props - Voir `ReactionListProps`.
 * @returns La liste, ou rien s'il n'y a aucune réaction.
 * @example
 * ```tsx
 * <ReactionList reactions={reactions.byItem.get(item.id) ?? []} photoName={name} />
 * ```
 */
export function ReactionList({ reactions, photoName }: ReactionListProps): ReactNode {
  if (reactions.length === 0) {
    return null;
  }
  return (
    <ul className="reaction-list" aria-label={`Réactions à la ${photoName}`}>
      {reactions.map((reaction) => (
        <li key={reaction.authorId} className="reaction-list__item">
          {reaction.emoji === null ? null : (
            <span className="reaction-list__emoji" aria-hidden="true">
              {reaction.emoji}
            </span>
          )}
          <span className="reaction-list__text">
            <strong>{reaction.pseudo}</strong>
            {reaction.emoji === null ? null : (
              <span className="sr-only"> a réagi {reaction.emoji}</span>
            )}
            {reaction.comment === null ? null : (
              <span className="reaction-list__comment">{reaction.comment}</span>
            )}
          </span>
        </li>
      ))}
    </ul>
  );
}
