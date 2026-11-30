'use client';

/**
 * Accès aux clés du propriétaire dans le navigateur, pour le temps d'une
 * opération (étape 5c-1, ADR 0016).
 *
 * Pourquoi relire le coffre à chaque opération plutôt que garder les clés
 * dans l'état React : les clés privées ne restent en mémoire que le temps de
 * sceller ou d'ouvrir, puis sont effacées (même choix que la vérification
 * des contacts, étape 4c). Le coffre local les garde chiffrées par une clé
 * non exportable (ADR 0011).
 */
import { loadLueurCrypto, type LueurCrypto, type UserKeyPairs } from '@lueur/crypto';
import { openBrowserKeyVault } from '@lueur/crypto/web';

import {
  createTitleRevisionMemory,
  ITEM_REVISION_PREFIX,
  TITLE_REVISION_PREFIX,
  type TitleRevisionMemory,
} from '../title-copies';

/** Erreur levée quand le coffre de ce navigateur n'a pas de clés actives. */
export class OwnerKeysUnavailableError extends Error {
  public constructor() {
    super('Clés de cet appareil introuvables.');
    this.name = 'OwnerKeysUnavailableError';
  }
}

/**
 * Exécute une opération avec l'API cryptographique et les clés du
 * propriétaire, puis efface les clés privées, même en cas d'erreur.
 *
 * @param ownerId - Compte de la session.
 * @param operation - Opération synchrone (scellement, ouverture).
 * @returns Le résultat de l'opération.
 * @throws {OwnerKeysUnavailableError} si le coffre n'a pas de clés actives.
 * @throws {CryptoError} erreurs du coffre ou de l'opération.
 * @example
 * ```ts
 * const copies = await withOwnerKeys(ownerId, (crypto, keys) => sealTitleCopies(crypto, { ... }));
 * ```
 */
export async function withOwnerKeys<T>(
  ownerId: string,
  operation: (crypto: LueurCrypto, keys: UserKeyPairs) => T,
): Promise<T> {
  const crypto = await loadLueurCrypto();
  const vault = await openBrowserKeyVault();
  const keys = await vault.load(ownerId);
  if (keys === null) {
    throw new OwnerKeysUnavailableError();
  }
  try {
    return operation(crypto, keys);
  } finally {
    crypto.wipe(keys.signing.privateKey);
    crypto.wipe(keys.encryption.privateKey);
  }
}

/**
 * Mémoire des révisions sur le `localStorage` du navigateur, ou en mémoire
 * seulement s'il est inaccessible (ADR 0016, D5).
 *
 * @param prefix - Préfixe des entrées : titres (par défaut) ou items (5c-2).
 * @returns La mémoire des révisions.
 * @example
 * ```ts
 * const memory = browserTitleRevisionMemory();
 * ```
 */
export function browserTitleRevisionMemory(
  prefix: string = TITLE_REVISION_PREFIX,
): TitleRevisionMemory {
  try {
    return createTitleRevisionMemory(window.localStorage, prefix);
  } catch {
    // Accès refusé (réglages de confidentialité stricts).
    return createTitleRevisionMemory(null, prefix);
  }
}

/** Mémoire partagée par les composants de la page. */
let sharedMemory: TitleRevisionMemory | undefined;

/**
 * Mémoire des révisions partagée par tous les composants : la copie en
 * mémoire survit ainsi aux navigations internes, même sans `localStorage`.
 *
 * @returns La mémoire partagée.
 * @example
 * ```ts
 * sharedTitleRevisionMemory().remember(ownerId, calendarId, titleRevision);
 * ```
 */
export function sharedTitleRevisionMemory(): TitleRevisionMemory {
  sharedMemory ??= browserTitleRevisionMemory();
  return sharedMemory;
}

/** Mémoire des révisions des items, partagée par les composants. */
let sharedItemMemory: TitleRevisionMemory | undefined;

/**
 * Mémoire partagée des plus hautes révisions vues des items (étape 5c-2,
 * ADR 0017) : clé `lueur:item-revision:v1:<compte>:<item>`.
 *
 * @returns La mémoire partagée.
 * @example
 * ```ts
 * sharedItemRevisionMemory().remember(ownerId, itemId, revision);
 * ```
 */
export function sharedItemRevisionMemory(): TitleRevisionMemory {
  sharedItemMemory ??= browserTitleRevisionMemory(ITEM_REVISION_PREFIX);
  return sharedItemMemory;
}
