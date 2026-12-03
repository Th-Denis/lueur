/**
 * Doublures des ports des réactions (ADR 0036), pour les tests unitaires des
 * cas d'usage (jamais importées par le code livré) : aucun réseau, aucune
 * base.
 *
 * Chaque appel est consigné dans le journal commun aux doublures de
 * l'authentification (`calls`), pour vérifier l'ORDRE des contrôles
 * (compteur par IP avant l'écriture) et l'absence d'appel après un refus.
 */
import { vi } from 'vitest';

import {
  createAuthDoubles,
  type AuthDoubles,
  type Mocked,
} from '../../auth/application/test-doubles';
import type { VerifiedSession } from '../../auth/application/ports';
import type {
  ReactionDependencies,
  ReactionStore,
  ReactionWriteResult,
  StoredReaction,
} from './ports';

/** Photo de test (UUID v7). */
export const ITEM_ID = '0190f0f0-0000-7000-8000-0000000000e1';
/** Calendrier de test (UUID v7). */
export const CALENDAR_ID = '0190f0f0-0000-7000-8000-0000000000d1';

/**
 * Réaction stockée de test (valeurs opaques : les cas d'usage ne les lisent
 * pas).
 *
 * @param authorId - Auteur.
 * @returns La réaction.
 */
export function storedReaction(authorId: string): StoredReaction {
  return {
    itemId: ITEM_ID,
    authorId,
    revision: 2,
    sealedForSender: 'c2NlbGxl',
    sealedForAuthor: 'YXV0ZXVy',
    signature: 'c2lnbmU',
  };
}

/** Réglages des doublures propres aux réactions. */
export interface ReactionSettings {
  /** Résultat de `write`. */
  writeResult: ReactionWriteResult;
  /** Résultat de `remove` (tombe signée). */
  removeResult: ReactionWriteResult;
  /** Résultat de `readMine`. */
  mine: StoredReaction | 'none' | null;
  /** Résultat de `listForSender`. */
  list: readonly StoredReaction[] | null;
}

/** Doublures assemblées des cas d'usage des réactions. */
export interface ReactionDoubles {
  readonly auth: AuthDoubles;
  readonly dependencies: ReactionDependencies;
  readonly settings: ReactionSettings;
  /** Journal commun (partagé avec les doublures de l'authentification). */
  readonly calls: string[];
  readonly store: Mocked<ReactionStore>;
}

/**
 * Crée les doublures, réglées sur le cas nominal (compte sans MFA, session
 * `aal1`, base qui accepte, aucune réaction).
 *
 * @returns Doublures, réglages et journal.
 */
export function createReactionDoubles(): ReactionDoubles {
  const auth = createAuthDoubles();
  const { calls } = auth;
  const settings: ReactionSettings = {
    writeResult: 'done',
    removeResult: 'done',
    mine: 'none',
    list: [],
  };
  const store: Mocked<ReactionStore> = {
    write: vi.fn((_session: VerifiedSession, input: { itemId: string; revision: number }) => {
      calls.push(`reactions.write ${input.itemId} ${String(input.revision)}`);
      return Promise.resolve(settings.writeResult);
    }),
    remove: vi.fn((_session: VerifiedSession, input: { itemId: string; revision: number }) => {
      calls.push(`reactions.remove ${input.itemId} ${String(input.revision)}`);
      return Promise.resolve(settings.removeResult);
    }),
    readMine: vi.fn((_session: VerifiedSession, itemId: string) => {
      calls.push(`reactions.readMine ${itemId}`);
      return Promise.resolve(settings.mine);
    }),
    listForSender: vi.fn((_session: VerifiedSession, calendarId: string) => {
      calls.push(`reactions.listForSender ${calendarId}`);
      return Promise.resolve(settings.list);
    }),
  };
  return {
    auth,
    dependencies: { auth: auth.dependencies, reactions: store },
    settings,
    calls,
    store,
  };
}
