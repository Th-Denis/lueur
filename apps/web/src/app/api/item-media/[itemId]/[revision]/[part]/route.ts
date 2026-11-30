/**
 * Route d'envoi d'un fichier chiffré : `PUT /api/item-media/{item}/{révision}/{photo|thumbnail}`
 * (étape 5c-2, ADR 0017, D3).
 *
 * Pourquoi une route de notre origine plutôt qu'une URL d'envoi signée remise
 * au navigateur :
 * - le navigateur ne parle jamais à Supabase (ADR 0009, CSP
 *   `connect-src 'self'`) ;
 * - une URL signée ne doit jamais être transmise (règle 11) ;
 * - le serveur vérifie l'item, la révision et la taille exacte AVANT
 *   d'écrire, puis écrit sans jamais remplacer un fichier (relecture 5b, N6).
 *
 * Le corps est un fichier chiffré opaque (règle 1 : le serveur ne voit jamais
 * la photo). Cette route est exclue du proxy (`proxy.ts`) : le proxy ne
 * met en mémoire que les 10 premiers Mo d'un corps, ce qui tronquerait une
 * photo ; la session est lue ici directement depuis les cookies.
 *
 * Réponses sans corps ni détail (règle 5) : 204 déposé, 400 refusé (adresse,
 * item, révision, taille ou type), 401 sans session ou MFA, 403 origine
 * étrangère, 409 fichier déjà présent, 429 trop de demandes, 503 panne.
 */
import type { NextRequest } from 'next/server';

import {
  uploadItemMedia,
  type MediaUploadOutcome,
} from '../../../../../../features/calendars/application/item-management';
import { createItemDependencies } from '../../../../../../features/calendars/interface/composition';
import { readRequestContext } from '../../../../../../features/auth/interface/composition';
import { isSameOriginRequest } from '../../../../../../server/http/same-origin';

/** Statut HTTP de chaque issue. */
const STATUS: Record<MediaUploadOutcome['outcome'], number> = {
  stored: 204,
  rejected: 400,
  conflict: 409,
  throttled: 429,
  not_signed_in: 401,
  mfa_required: 401,
  unavailable: 503,
};

/** Paramètres de route (asynchrones depuis Next.js 15). */
interface RouteContext {
  /** Segments bruts du chemin, revalidés par Zod dans le cas d'usage. */
  readonly params: Promise<{
    /** Identifiant de l'item (UUID v7 attendu). */
    readonly itemId: string;
    /** Révision, en texte décimal. */
    readonly revision: string;
    /** `photo` ou `thumbnail`. */
    readonly part: string;
  }>;
}

/**
 * Réponse vide, jamais mise en cache.
 *
 * @param status - Statut HTTP.
 * @returns La réponse.
 */
function emptyResponse(status: number): Response {
  return new Response(null, { status, headers: { 'Cache-Control': 'no-store' } });
}

/**
 * Lit le corps d'une requête en refusant tout dépassement, sans jamais le
 * mettre en mémoire au-delà de la limite.
 *
 * @param request - Requête.
 * @param maxBytes - Taille maximale acceptée.
 * @returns Les octets, ou `null` si le corps dépasse la limite ou est absent.
 */
async function readBody(request: NextRequest, maxBytes: number): Promise<Uint8Array | null> {
  // Taille annoncée : refus immédiat d'un corps démesuré, sans le lire. Elle
  // n'est qu'indicative (absente en envoi par morceaux, ou mensongère) : le
  // compte réel des octets lus ci-dessous fait foi.
  const announced = Number(request.headers.get('content-length') ?? Number.NaN);
  if (Number.isFinite(announced) && announced > maxBytes) {
    return null;
  }
  if (request.body === null) {
    return null;
  }
  // Lecture par morceaux plutôt que `arrayBuffer()` : on peut s'arrêter dès
  // que la limite est dépassée, au lieu de tout recevoir d'abord.
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.length;
  }
  return body;
}

/**
 * Dépose un fichier chiffré.
 *
 * @param request - Requête `PUT`, corps `application/octet-stream`.
 * @param context - Paramètres de route.
 * @returns Une réponse vide (voir l'en-tête du fichier).
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 */
export async function PUT(request: NextRequest, context: RouteContext): Promise<Response> {
  // Protection CSRF : une route n'a pas celle des actions serveur.
  if (!isSameOriginRequest(request.headers)) {
    return emptyResponse(403);
  }
  // Type exact exigé : un fichier chiffré est opaque, et ce type ne fait pas
  // partie des requêtes « simples » qu'un formulaire étranger peut envoyer.
  if (request.headers.get('content-type') !== 'application/octet-stream') {
    return emptyResponse(400);
  }
  const result = await uploadItemMedia(
    await createItemDependencies(),
    await readRequestContext(),
    await context.params,
    { read: (maxBytes) => readBody(request, maxBytes) },
  );
  return emptyResponse(STATUS[result.outcome]);
}
