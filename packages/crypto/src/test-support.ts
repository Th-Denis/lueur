/**
 * Outils partagés par les tests de `@lueur/crypto` (jamais importé par le
 * code livré ; exclu de la couverture dans vitest.config.ts).
 */
import * as sodiumNamespace from 'libsodium-wrappers-sumo';

import { loadSodiumBackend } from './sodium/backend';
import type { SodiumBackend } from './sodium/sodium-backend';

/** Type de l'objet libsodium web. */
export type WebSodium = typeof sodiumNamespace;

/**
 * Renvoie libsodium web brut, pour les vecteurs officiels qui utilisent des
 * fonctions hors de l'interface commune (données associées binaires,
 * `crypto_scalarmult`).
 *
 * @returns L'objet libsodium initialisé.
 */
export async function loadRawSodium(): Promise<WebSodium> {
  const sodium = (sodiumNamespace as unknown as { default?: WebSodium }).default ?? sodiumNamespace;
  await sodium.ready;
  return sodium;
}

/**
 * Renvoie l'implémentation web de l'interface commune.
 *
 * @returns L'implémentation `libsodium-wrappers-sumo`.
 */
export function loadTestBackend(): Promise<SodiumBackend> {
  return loadSodiumBackend();
}

/**
 * Copie un tableau d'octets en inversant un bit, pour simuler une altération.
 *
 * @param bytes - Octets d'origine (non modifiés).
 * @param index - Octet à altérer.
 * @param bit - Bit à inverser (0 à 7).
 * @returns Une copie altérée.
 */
export function flipBit(bytes: Uint8Array, index: number, bit = 0): Uint8Array {
  const copy = bytes.slice();
  copy[index] = (copy[index] ?? 0) ^ (1 << bit);
  return copy;
}
