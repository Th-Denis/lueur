'use client';

/**
 * Lecture des réactions reçues sur un calendrier, côté expéditeur
 * (ADR 0036, D4) : action serveur, puis vérification et ouverture dans le
 * navigateur avec les clés du coffre local (`withOwnerKeys`).
 *
 * Relue quand la liste des photos change (ajout, retrait, remplacement qui
 * change la révision) ; pas de mise à
 * jour en direct en V1 : une nouvelle réaction apparaît au prochain
 * affichage de la page.
 */
import { useEffect, useMemo, useState } from 'react';

import {
  browserTitleRevisionMemory,
  withOwnerKeys,
} from '../../../calendars/interface/components/owner-keys';
import { listCalendarReactionsAction } from '../actions';
import { openOwnerReactions, type OwnerReactions, type ReactionAuthor } from '../owner-reactions';
import { REACTION_REVISION_PREFIX } from '../reaction-copies';

/** Aucune réaction : valeur stable. */
const NO_REACTIONS: OwnerReactions = { byItem: new Map(), refused: 0 };

/**
 * Réactions ouvertes d'un calendrier.
 *
 * @param ownerId - Compte de la session (l'expéditeur).
 * @param calendarId - Calendrier affiché.
 * @param items - Photos prêtes du calendrier et leur révision actuelle.
 * @param authors - Destinataires et leur clé de signature retenue, ou `null`
 *   tant que le contrôle local n'est pas terminé (rien n'est ouvert avant).
 * @returns Les réactions ouvertes (vides pendant le chargement ou en cas
 *   d'échec : une réaction ne doit jamais bloquer la page).
 * @example
 * ```ts
 * const reactions = useOwnerReactions(ownerId, calendarId, readyItems, authors);
 * ```
 */
export function useOwnerReactions(
  ownerId: string,
  calendarId: string,
  items: readonly { readonly id: string; readonly revision: number }[],
  authors: ReadonlyMap<string, ReactionAuthor> | null,
): OwnerReactions {
  const [reactions, setReactions] = useState<OwnerReactions>(NO_REACTIONS);
  // Clé de dépendance stable : identifiants et révisions, et non le tableau.
  const itemKey = items.map((item) => `${item.id}@${String(item.revision)}`).join(',');
  const itemRevisions = useMemo(() => {
    const revisions = new Map<string, number>();
    for (const entry of itemKey === '' ? [] : itemKey.split(',')) {
      const [id = '', revision = ''] = entry.split('@');
      revisions.set(id, Number(revision));
    }
    return revisions;
  }, [itemKey]);

  useEffect(() => {
    if (authors === null) {
      return;
    }
    // Objet plutôt que booléen : l'analyse de types ne voit pas la mise à
    // jour faite par le nettoyage pendant l'attente.
    const run = { cancelled: false };
    void (async () => {
      try {
        const result = await listCalendarReactionsAction(calendarId);
        if (result.status !== 'ok') {
          return;
        }
        const opened = await withOwnerKeys(ownerId, (crypto, ownerKeys) =>
          openOwnerReactions(crypto, {
            ownerId,
            stored: result.value,
            itemRevisions,
            authors,
            ownerKeys,
            memory: browserTitleRevisionMemory(REACTION_REVISION_PREFIX),
          }),
        );
        if (!run.cancelled) {
          setReactions(opened);
        }
      } catch {
        // Coffre illisible ou panne : aucune réaction affichée, sans détail.
      }
    })();
    return () => {
      run.cancelled = true;
    };
  }, [ownerId, calendarId, itemRevisions, authors]);

  return reactions;
}
