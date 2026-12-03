/**
 * Réactions reçues par l'expéditeur (ADR 0036, D4) : ouverture en lot, dans
 * le navigateur, des réactions d'un calendrier.
 *
 * Fonction pure (API cryptographique, clés et mémoire reçues en paramètre) :
 * testée sans navigateur. `useOwnerReactions` l'appelle avec le coffre local.
 *
 * Échec fermé : une réaction dont l'auteur n'est pas un destinataire connu
 * et cru (clé changée, illisible, plus un contact), dont la signature ne se
 * vérifie pas, qui rejoue une ancienne révision ou qui ne s'ouvre pas n'est
 * PAS affichée. Elle est seulement comptée dans `refused`. Une tombe
 * authentique (réaction retirée) n'est pas affichée non plus, mais sa
 * révision est retenue : l'ancienne réaction ne peut plus être resservie.
 */
import type { LueurCrypto, UserKeyPairs } from '@lueur/crypto';

import type { TitleRevisionMemory } from '../../calendars/interface/title-copies';
import type { StoredReaction } from '../application/ports';
import { openReaction, reactionMemoryKey } from './reaction-copies';

/** Auteur possible d'une réaction : un destinataire du calendrier. */
export interface ReactionAuthor {
  /** Pseudo affiché. */
  readonly pseudo: string;
  /**
   * Clé de signature retenue par le contrôle local (`canOpenFrom`), ou
   * `null` si l'auteur ne peut pas être cru.
   */
  readonly signingKey: Uint8Array | null;
}

/** Réaction ouverte, prête à afficher. */
export interface OpenedReaction {
  /** Auteur. */
  readonly authorId: string;
  /** Pseudo de l'auteur. */
  readonly pseudo: string;
  /** Emoji, ou `null`. */
  readonly emoji: string | null;
  /** Mot, ou `null`. */
  readonly comment: string | null;
}

/** Réactions ouvertes d'un calendrier. */
export interface OwnerReactions {
  /** Réactions par photo, dans l'ordre des pseudos. */
  readonly byItem: ReadonlyMap<string, readonly OpenedReaction[]>;
  /**
   * Réactions écartées (auteur inconnu ou non cru, photo inconnue, doublon,
   * signature, rejeu, scellé).
   */
  readonly refused: number;
}

/** Entrée de `openOwnerReactions`. */
export interface OpenOwnerReactionsInput {
  /** Compte de la session : l'expéditeur. */
  readonly ownerId: string;
  /** Réactions lues sous RLS. */
  readonly stored: readonly StoredReaction[];
  /**
   * Photos prêtes du calendrier et leur révision actuelle (signée par
   * l'expéditeur) : une réaction sur une autre photo est écartée.
   */
  readonly itemRevisions: ReadonlyMap<string, number>;
  /** Destinataires, par compte. */
  readonly authors: ReadonlyMap<string, ReactionAuthor>;
  /** Clés de l'expéditeur, lues dans le coffre local. */
  readonly ownerKeys: UserKeyPairs;
  /** Plus hautes révisions vues (anti-rejeu). */
  readonly memory: TitleRevisionMemory;
}

/**
 * Vérifie puis ouvre les réactions d'un calendrier.
 *
 * @param crypto - API cryptographique.
 * @param input - Réactions, photos, auteurs, clés et mémoire.
 * @returns Les réactions ouvertes par photo, et le nombre d'écartées.
 * @example
 * ```ts
 * const opened = openOwnerReactions(crypto, { ownerId, stored, itemRevisions, authors, ownerKeys, memory });
 * ```
 */
export function openOwnerReactions(
  crypto: LueurCrypto,
  input: OpenOwnerReactionsInput,
): OwnerReactions {
  const byItem = new Map<string, OpenedReaction[]>();
  // Une seule réaction par (photo, auteur) : un doublon renvoyé par le
  // serveur est écarté (relecture de sécurité, N6).
  const seen = new Set<string>();
  let refused = 0;
  for (const stored of input.stored) {
    const author = input.authors.get(stored.authorId);
    const itemRevision = input.itemRevisions.get(stored.itemId);
    const pair = `${stored.itemId}/${stored.authorId}`;
    if (
      author === undefined ||
      author.signingKey === null ||
      itemRevision === undefined ||
      stored.authorId === input.ownerId ||
      seen.has(pair)
    ) {
      refused += 1;
      continue;
    }
    seen.add(pair);
    const expected = {
      itemId: stored.itemId,
      itemRevision,
      senderId: input.ownerId,
      authorId: stored.authorId,
    };
    const memoryKey = reactionMemoryKey(expected);
    try {
      const content = openReaction(crypto, {
        stored,
        expected,
        reader: 'sender',
        readerKeys: input.ownerKeys,
        authorSigningPublicKey: author.signingKey,
        minimumRevision: input.memory.get(input.ownerId, memoryKey),
      });
      // Révision authentique (réaction ou tombe) : retenue pour refuser un
      // rejeu plus tard.
      input.memory.remember(input.ownerId, memoryKey, stored.revision);
      if (content === null) {
        // Tombe : réaction retirée, rien à afficher.
        continue;
      }
      const list = byItem.get(stored.itemId) ?? [];
      list.push({
        authorId: stored.authorId,
        pseudo: author.pseudo,
        emoji: content.emoji,
        comment: content.comment,
      });
      byItem.set(stored.itemId, list);
    } catch {
      // Toute erreur (signature, rejeu, scellé, libsodium) : écartée sans
      // détail ; rien n'est journalisé (règle 5).
      refused += 1;
    }
  }
  for (const list of byItem.values()) {
    list.sort((a, b) => a.pseudo.localeCompare(b.pseudo, 'fr'));
  }
  return { byItem, refused };
}
