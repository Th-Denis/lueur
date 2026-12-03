/**
 * Téléchargement d'un fichier chiffré par le navigateur (étape 7a, ADR 0019,
 * D3).
 *
 * Le navigateur ne parle qu'à sa propre origine : `GET
 * /api/item-reveal/{item}/{part}` (ADR 0018, D4), qui ne livre le fichier
 * qu'après la décision de la base. La réponse est lue en flux et refusée
 * au-delà de `maxPartEnvelopeBytes(part)` : `Content-Length` peut être retiré
 * par Next.js, il ne sert jamais de borne (ADR 0018, test-writer, point 4).
 *
 * Appelé uniquement sur une action de l'utilisateur ou pour une case déjà
 * découverte : jamais pour une case fermée (« aucun préchargement »).
 */
import { itemIdSchema, maxPartEnvelopeBytes } from '@lueur/core';

/** Issue d'un téléchargement. */
export type EnvelopeFetchResult =
  | { readonly status: 'ok'; readonly envelope: Uint8Array }
  | { readonly status: 'throttled' | 'signed_out' | 'failed' };

/**
 * Lit un flux en refusant tout dépassement de `maxBytes`.
 *
 * @param body - Flux de la réponse.
 * @param maxBytes - Taille maximale.
 * @returns Les octets, ou `null` si le flux dépasse la borne.
 */
async function readBounded(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Télécharge le fichier chiffré d'un item.
 *
 * @param itemId - Item (revalidé : seul un UUID entre dans le chemin).
 * @param part - Photo ou miniature.
 * @param fetchImpl - `fetch` (injecté pour les tests).
 * @returns Le fichier chiffré, ou un refus fermé : `throttled` (429),
 *   `signed_out` (401), `failed` (tout le reste : aucune distinction entre
 *   « pas encore ouverte », « absente » et une panne).
 * @example
 * ```ts
 * const result = await fetchEnvelope(item.id, 'thumbnail');
 * ```
 */
export async function fetchEnvelope(
  itemId: string,
  part: 'photo' | 'thumbnail',
  fetchImpl: typeof fetch = (input, init) => fetch(input, init),
): Promise<EnvelopeFetchResult> {
  if (!itemIdSchema.safeParse(itemId).success) {
    return { status: 'failed' };
  }
  try {
    // `no-store` : un fichier livré ne reste pas dans le cache HTTP du
    // navigateur. `redirect: 'error'` : la route sert le fichier elle-même ;
    // une redirection (vers une URL signée, par exemple) serait anormale et
    // exposerait cette URL au navigateur (règle 11).
    const response = await fetchImpl(`/api/item-reveal/${itemId}/${part}`, {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
    });
    if (response.status !== 200 || response.body === null) {
      await response.body?.cancel();
      if (response.status === 429) {
        return { status: 'throttled' };
      }
      return { status: response.status === 401 ? 'signed_out' : 'failed' };
    }
    const envelope = await readBounded(response.body, maxPartEnvelopeBytes(part));
    return envelope === null || envelope.byteLength === 0
      ? { status: 'failed' }
      : { status: 'ok', envelope };
  } catch {
    // Réseau coupé, redirection refusée : refus fermé.
    return { status: 'failed' };
  }
}
