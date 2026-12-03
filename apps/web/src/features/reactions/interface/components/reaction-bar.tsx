'use client';

/**
 * Réaction du destinataire sous une photo ouverte (ADR 0036, D4).
 *
 * - Au montage : relit ma réaction (action serveur), vérifie MA signature et
 *   ouvre MA copie avec les clés du coffre local.
 * - Un tap sur un emoji l'enregistre tout de suite (ou le retire s'il était
 *   déjà choisi), en gardant le mot ; « Ajouter un mot » ouvre un champ.
 * - Sans emoji ni mot, la réaction est retirée : une « tombe » signée à la
 *   révision suivante (la révision ne repart jamais à 1, relecture B1).
 * - Chaque enregistrement : validation Zod du contenu (règle 13), scellement
 *   pour l'expéditeur et pour moi, signature, puis action serveur. Le
 *   contenu ne quitte jamais le navigateur en clair (règle 1).
 * - Révision périmée (autre appareil) : relecture, puis message.
 *
 * Rien n'est rendu si la clé de l'expéditeur ne peut pas être crue : on ne
 * scelle que pour un expéditeur vérifié.
 */
import {
  MAX_REACTION_COMMENT_CHARACTERS,
  REACTION_EMOJIS,
  reactionContentSchema,
} from '@lueur/core';
import type { ItemReactionContent, ItemReactionContext } from '@lueur/crypto';
import { useCallback, useEffect, useId, useMemo, useState, type ReactNode } from 'react';

import {
  browserTitleRevisionMemory,
  OwnerKeysUnavailableError,
  withOwnerKeys,
} from '../../../calendars/interface/components/owner-keys';
import type { StoredReaction } from '../../application/ports';
import {
  reactToItemAction,
  readMyReactionAction,
  removeItemReactionAction,
  type ReactionActionResult,
} from '../actions';
import {
  openReaction,
  REACTION_REVISION_PREFIX,
  reactionMemoryKey,
  sealReaction,
  signReactionRemoval,
} from '../reaction-copies';

/** Messages affichés, sans détail technique. */
const MESSAGES = {
  saved: 'Réaction envoyée.',
  removed: 'Réaction retirée.',
  stale: 'Votre réaction a changé depuis un autre appareil : vérifiez-la puis recommencez.',
  keys: 'Les clés de cet appareil sont introuvables : impossible de réagir ici.',
  throttled: 'Trop de modifications : réessayez dans un moment.',
  unreadable: 'Votre réaction précédente est illisible : vous pouvez en envoyer une nouvelle.',
  error: 'La réaction n’a pas pu être enregistrée. Réessayez.',
} as const;

/** Propriétés de la barre de réaction. */
export interface ReactionBarProps {
  /** Compte de la session : l'auteur. */
  readonly userId: string;
  /** Photo affichée. */
  readonly itemId: string;
  /** Révision de la photo affichée (signée par l'expéditeur, vérifiée). */
  readonly itemRevision: number;
  /** Expéditeur de la photo (propriétaire du calendrier). */
  readonly senderId: string;
  /** Clé de chiffrement de l'expéditeur retenue par le contrôle local. */
  readonly senderEncryptionKey: Uint8Array;
}

/** État de ma réaction. */
type MineState =
  | { readonly state: 'loading' }
  | {
      readonly state: 'ready';
      /** Dernière révision connue (0 : aucune ligne ; sinon réaction ou tombe). */
      readonly revision: number;
      /** Contenu enregistré, ou `null` (aucune réaction, retirée ou illisible). */
      readonly content: ItemReactionContent | null;
      /**
       * Ligne présente mais illisible (signature, rejeu, scellé) : on peut
       * encore la retirer par une tombe (relecture de sécurité 2, N2).
       */
      readonly unreadable: boolean;
    };

/**
 * Ouvre ma réaction lue sur le serveur.
 *
 * @param context - Photo, sa révision, son expéditeur, et moi comme auteur.
 * @param stored - Réaction (ou tombe) lue, ou `null`.
 * @returns La révision et le contenu (`null` si absente, retirée ou illisible).
 */
async function openMine(
  context: ItemReactionContext,
  stored: StoredReaction | null,
): Promise<{ revision: number; content: ItemReactionContent | null; unreadable: boolean }> {
  if (stored === null) {
    return { revision: 0, content: null, unreadable: false };
  }
  const userId = context.authorId;
  const memory = browserTitleRevisionMemory(REACTION_REVISION_PREFIX);
  const memoryKey = reactionMemoryKey(context);
  try {
    const content = await withOwnerKeys(userId, (crypto, keys) =>
      openReaction(crypto, {
        stored,
        expected: context,
        reader: 'author',
        readerKeys: keys,
        // MA clé de signature, lue dans le coffre local : jamais une valeur
        // du serveur.
        authorSigningPublicKey: keys.signing.publicKey,
        minimumRevision: memory.get(userId, memoryKey),
      }),
    );
    memory.remember(userId, memoryKey, stored.revision);
    return { revision: stored.revision, content, unreadable: false };
  } catch {
    // Illisible : on garde la révision du serveur pour pouvoir la remplacer.
    return { revision: stored.revision, content: null, unreadable: true };
  }
}

/**
 * Barre de réaction sous une photo ouverte.
 *
 * @param props - Voir `ReactionBarProps`.
 * @returns La palette d'emojis et le mot.
 * @example
 * ```tsx
 * <ReactionBar userId={id} itemId={item.id} itemRevision={item.revision} senderId={ownerId} senderEncryptionKey={key} />
 * ```
 */
export function ReactionBar({
  userId,
  itemId,
  itemRevision,
  senderId,
  senderEncryptionKey,
}: ReactionBarProps): ReactNode {
  const commentId = useId();
  const context = useMemo<ItemReactionContext>(
    () => ({ itemId, itemRevision, senderId, authorId: userId }),
    [itemId, itemRevision, senderId, userId],
  );
  const [mine, setMine] = useState<MineState>({ state: 'loading' });
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const reload = useCallback(async (): Promise<string | null> => {
    const result = await readMyReactionAction(itemId);
    if (result.status !== 'ok') {
      setMine({ state: 'ready', revision: 0, content: null, unreadable: false });
      return MESSAGES.error;
    }
    const opened = await openMine(context, result.value);
    setMine({
      state: 'ready',
      revision: opened.revision,
      content: opened.content,
      unreadable: opened.unreadable,
    });
    return opened.unreadable ? MESSAGES.unreadable : null;
  }, [itemId, context]);

  useEffect(() => {
    const run = { cancelled: false };
    void (async () => {
      const result = await readMyReactionAction(itemId);
      const opened =
        result.status === 'ok'
          ? await openMine(context, result.value)
          : { revision: 0, content: null, unreadable: false };
      if (run.cancelled) {
        return;
      }
      setMine({
        state: 'ready',
        revision: opened.revision,
        content: opened.content,
        unreadable: opened.unreadable,
      });
      setMessage(
        result.status !== 'ok' ? MESSAGES.error : opened.unreadable ? MESSAGES.unreadable : null,
      );
    })();
    return () => {
      run.cancelled = true;
    };
  }, [itemId, context]);

  if (mine.state === 'loading') {
    return <div className="reaction-bar reaction-bar--loading" aria-busy="true" />;
  }

  /**
   * Traduit la réponse d'une action en message (et relit si périmée).
   *
   * @param result - Réponse de l'action.
   * @param success - Message du succès.
   * @returns Le message.
   */
  const messageOf = async (result: ReactionActionResult, success: string): Promise<string> => {
    if (result.status === 'ok') {
      return success;
    }
    if (result.reason === 'stale') {
      await reload();
      return MESSAGES.stale;
    }
    return result.reason === 'throttled' ? MESSAGES.throttled : MESSAGES.error;
  };

  /**
   * Enregistre un contenu (ou retire la réaction s'il est vide).
   *
   * @param next - Emoji et mot voulus.
   */
  const save = async (next: { emoji: string | null; comment: string | null }): Promise<void> => {
    setBusy(true);
    setMessage(null);
    try {
      if (next.emoji === null && (next.comment === null || next.comment.trim() === '')) {
        if (mine.content === null && !mine.unreadable) {
          // Rien à retirer (aucune réaction, ou déjà retirée).
          setDraft(null);
          return;
        }
        const removal = mine.revision + 1;
        const input = await withOwnerKeys(userId, (crypto, keys) =>
          signReactionRemoval(crypto, context, removal, keys),
        );
        const result = await removeItemReactionAction(input);
        if (result.status === 'ok') {
          browserTitleRevisionMemory(REACTION_REVISION_PREFIX).remember(
            userId,
            reactionMemoryKey(context),
            removal,
          );
          setMine({ state: 'ready', revision: removal, content: null, unreadable: false });
          setDraft(null);
        }
        setMessage(await messageOf(result, MESSAGES.removed));
        return;
      }
      const parsed = reactionContentSchema.safeParse(next);
      if (!parsed.success) {
        setMessage(parsed.error.issues[0]?.message ?? MESSAGES.error);
        return;
      }
      const revision = mine.revision + 1;
      const input = await withOwnerKeys(userId, (crypto, keys) =>
        sealReaction(crypto, {
          context,
          revision,
          content: parsed.data,
          senderEncryptionPublicKey: senderEncryptionKey,
          authorKeys: keys,
        }),
      );
      const result = await reactToItemAction(input);
      if (result.status === 'ok') {
        browserTitleRevisionMemory(REACTION_REVISION_PREFIX).remember(
          userId,
          reactionMemoryKey(context),
          revision,
        );
        setMine({ state: 'ready', revision, content: parsed.data, unreadable: false });
        setDraft(null);
      }
      setMessage(await messageOf(result, MESSAGES.saved));
    } catch (caught) {
      setMessage(caught instanceof OwnerKeysUnavailableError ? MESSAGES.keys : MESSAGES.error);
    } finally {
      setBusy(false);
    }
  };

  const current = mine.content;
  const currentEmoji = current?.emoji ?? null;
  const currentComment = current?.comment ?? null;

  return (
    <div className="reaction-bar">
      <div className="reaction-bar__emojis" role="group" aria-label="Réagir à la photo">
        {REACTION_EMOJIS.map((emoji) => (
          <button
            key={emoji}
            type="button"
            className="reaction-bar__emoji"
            aria-pressed={currentEmoji === emoji}
            disabled={busy}
            onClick={() => {
              void save({
                emoji: currentEmoji === emoji ? null : emoji,
                comment: currentComment,
              });
            }}
          >
            {emoji}
          </button>
        ))}
      </div>
      {draft === null ? (
        <div className="reaction-bar__comment">
          {currentComment === null ? null : (
            <p className="reaction-bar__saved-comment">{currentComment}</p>
          )}
          <button
            type="button"
            className="button-ghost"
            disabled={busy}
            onClick={() => {
              setDraft(currentComment ?? '');
            }}
          >
            {currentComment === null ? 'Ajouter un mot' : 'Modifier mon mot'}
          </button>
        </div>
      ) : (
        <form
          className="reaction-bar__form"
          onSubmit={(event) => {
            event.preventDefault();
            void save({ emoji: currentEmoji, comment: draft });
          }}
        >
          <label htmlFor={commentId} className="sr-only">
            Votre mot pour l’expéditeur
          </label>
          <textarea
            id={commentId}
            value={draft}
            // Borne en unités UTF-16 (4 par caractère au plus, comme la
            // borne grossière de Zod) : Zod donne ensuite le vrai message.
            maxLength={MAX_REACTION_COMMENT_CHARACTERS * 4}
            rows={2}
            placeholder="Un mot pour l’expéditeur"
            disabled={busy}
            onChange={(event) => {
              setDraft(event.target.value);
            }}
          />
          <div className="reaction-bar__form-actions">
            <button type="submit" disabled={busy}>
              Envoyer
            </button>
            <button
              type="button"
              className="button-ghost"
              disabled={busy}
              onClick={() => {
                setDraft(null);
              }}
            >
              Annuler
            </button>
          </div>
        </form>
      )}
      {mine.unreadable ? (
        <button
          type="button"
          className="button-ghost"
          disabled={busy}
          onClick={() => {
            void save({ emoji: null, comment: null });
          }}
        >
          Retirer ma réaction précédente
        </button>
      ) : null}
      <p className="reaction-bar__message" role="status">
        {message}
      </p>
    </div>
  );
}
