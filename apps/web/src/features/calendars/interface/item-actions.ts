'use server';

/**
 * Actions serveur des photos d'un calendrier (étape 5c-2, ADR 0017) : créer
 * un item, remplacer sa photo, confirmer l'envoi, le retirer, donner l'accès
 * aux photos existantes à un destinataire ajouté.
 *
 * Le dépôt des fichiers chiffrés ne passe pas par une action serveur (corps
 * limité à 1 Mo) mais par la route `/api/item-media/...` de notre origine.
 *
 * Protection CSRF native des actions serveur ; entrées revalidées par Zod
 * dans les cas d'usage (règle 13). La photo n'arrive jamais ici en clair
 * (règle 1) ; réponses en codes fermés, sans détail (règle 5).
 */
import { readRequestContext } from '../../auth/interface/composition';
import {
  addItemKeys,
  confirmItemUpload,
  createItem,
  deleteItem,
  replaceItem,
  type ItemChangeOutcome,
} from '../application/item-management';
import { createItemDependencies } from './composition';

/** Réponse d'une action, sans donnée sensible (codes fermés). */
export type ItemActionResult =
  | { readonly status: 'ok' }
  | {
      readonly status: 'error';
      /** Motif, dans une liste fermée, traduit en message par le client. */
      readonly reason: Exclude<ItemChangeOutcome['outcome'], 'done'>;
    };

/**
 * Traduit l'issue d'un cas d'usage en réponse d'action.
 *
 * @param result - Issue du cas d'usage.
 * @returns La réponse.
 */
function toActionResult(result: ItemChangeOutcome): ItemActionResult {
  return result.outcome === 'done' ? { status: 'ok' } : { status: 'error', reason: result.outcome };
}

/**
 * Crée un item en attente de ses fichiers.
 *
 * @param input - Voir `itemCreationInputSchema` (`@lueur/core`).
 * @returns `ok`, ou un motif de la liste fermée.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @example
 * ```ts
 * await createItemAction(creationInput);
 * ```
 */
export async function createItemAction(input: unknown): Promise<ItemActionResult> {
  return toActionResult(
    await createItem(await createItemDependencies(), await readRequestContext(), input),
  );
}

/**
 * Remplace la photo d'un item non encore ouvert.
 *
 * @param input - Voir `itemReplacementInputSchema` (`@lueur/core`).
 * @returns `ok`, ou un motif de la liste fermée (`frozen` : case ouverte).
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @example
 * ```ts
 * await replaceItemAction(replacementInput);
 * ```
 */
export async function replaceItemAction(input: unknown): Promise<ItemActionResult> {
  return toActionResult(
    await replaceItem(await createItemDependencies(), await readRequestContext(), input),
  );
}

/**
 * Confirme l'envoi des deux fichiers d'une révision.
 *
 * @param input - `{ itemId, revision }`.
 * @returns `ok`, ou un motif de la liste fermée (`incomplete` : redéposer).
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @example
 * ```ts
 * await confirmItemUploadAction({ itemId, revision });
 * ```
 */
export async function confirmItemUploadAction(input: unknown): Promise<ItemActionResult> {
  return toActionResult(
    await confirmItemUpload(await createItemDependencies(), await readRequestContext(), input),
  );
}

/**
 * Retire un item non encore ouvert.
 *
 * @param input - `{ itemId }`.
 * @returns `ok`, ou un motif de la liste fermée (`frozen` : case ouverte).
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @example
 * ```ts
 * await deleteItemAction({ itemId });
 * ```
 */
export async function deleteItemAction(input: unknown): Promise<ItemActionResult> {
  return toActionResult(
    await deleteItem(await createItemDependencies(), await readRequestContext(), input),
  );
}

/**
 * Dépose les accès d'un destinataire ajouté aux photos existantes.
 *
 * @param input - Voir `itemKeysAdditionInputSchema` (`@lueur/core`).
 * @returns `ok`, ou un motif de la liste fermée.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @example
 * ```ts
 * await addItemKeysAction({ calendarId, recipientId, keys });
 * ```
 */
export async function addItemKeysAction(input: unknown): Promise<ItemActionResult> {
  return toActionResult(
    await addItemKeys(await createItemDependencies(), await readRequestContext(), input),
  );
}
