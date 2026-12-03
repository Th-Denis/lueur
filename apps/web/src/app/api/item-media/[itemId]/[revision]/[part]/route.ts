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
 * la photo ni la vidéo). Cette route est exclue du proxy (`proxy.ts`) : le
 * proxy ne met en mémoire que les 10 premiers Mo d'un corps, ce qui
 * tronquerait une photo ou une vidéo ; la session est lue ici directement
 * depuis les cookies.
 *
 * Mémoire et durée bornées (ADR 0037, D3) : la taille attendue dépend du
 * type de l'item (26 214 441 octets pour une photo ou une miniature,
 * 52 428 841 pour le fichier principal d'une vidéo) ; elle est réservée dans
 * le budget d'envoi du processus (`upload-slots.ts`) avant toute lecture, le
 * corps est lu dans un seul tampon de cette taille, et la lecture est
 * abandonnée après 20 s plus 1 s par 256 Kio. En amont, Caddy limite le corps
 * à 55 Mo (`infra/alpha/Caddyfile.lueur`).
 *
 * Réponses sans corps ni détail (règle 5) : 204 déposé, 400 refusé (adresse,
 * item, révision, taille, type ou corps arrivé trop tard), 401 sans session
 * ou MFA, 403 origine étrangère, 409 fichier déjà présent, 429 trop de
 * demandes ou budget d'envoi épuisé, 503 panne.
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

/** Délai fixe accordé à tout envoi, en plus du temps de transfert. */
const BODY_BASE_DELAY_MS = 20_000;

/**
 * Débit minimal exigé d'un envoi, en octets par seconde (2 Mbit/s environ) :
 * une vidéo de 50 Mio a ainsi 220 s, une photo de 5 Mio 40 s.
 */
const BODY_MIN_BYTES_PER_SECOND = 256 * 1024;

/**
 * Délai maximal de lecture d'un corps de `maxBytes` octets.
 *
 * Pourquoi (relecture de sécurité vidéos, 2e passe, N1) : une place d'envoi
 * réserve jusqu'à 50 Mio du budget (`upload-slots.ts`) tant que le corps
 * arrive ; un client qui l'enverrait au compte-gouttes immobiliserait ce
 * budget pour tout le monde. Le délai suit la taille, pour ne pas pénaliser
 * une petite photo ni une vidéo sur une connexion mobile correcte.
 *
 * @param maxBytes - Taille attendue du corps.
 * @returns Le délai en millisecondes.
 */
function bodyReadDeadlineMs(maxBytes: number): number {
  return BODY_BASE_DELAY_MS + Math.ceil((maxBytes / BODY_MIN_BYTES_PER_SECOND) * 1000);
}

/**
 * Lit le corps d'une requête en refusant tout dépassement, sans jamais le
 * mettre en mémoire au-delà de la limite, ni attendre au-delà du délai
 * `bodyReadDeadlineMs`.
 *
 * Un seul tampon de `maxBytes` octets, réservé d'emblée : chaque morceau y
 * est copié dès sa réception, puis libéré. Pourquoi (relecture de sécurité
 * vidéos, B1) : garder les morceaux puis les concaténer doublait la mémoire
 * d'un envoi (2 × 50 Mio pour une vidéo). `maxBytes` est la taille exacte
 * annoncée par l'item, déjà comptée dans le budget d'envoi
 * (`upload-slots.ts`).
 *
 * @param request - Requête.
 * @param maxBytes - Taille maximale acceptée.
 * @returns Les octets, ou `null` si le corps dépasse la limite, est absent,
 *   ou n'est pas arrivé à temps.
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
  const body = new Uint8Array(maxBytes);
  let total = 0;
  // Échéance unique pour tout le corps : passée, la lecture est abandonnée
  // et la place d'envoi rendue par l'appelant.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<'expired'>((resolve) => {
    timer = setTimeout(() => {
      resolve('expired');
    }, bodyReadDeadlineMs(maxBytes));
  });
  try {
    for (;;) {
      const chunk = await Promise.race([reader.read(), expired]);
      if (chunk === 'expired') {
        // Sans attendre : un client muet pourrait aussi ignorer l'annulation.
        reader.cancel().catch(() => undefined);
        return null;
      }
      if (chunk.done) {
        break;
      }
      if (total + chunk.value.length > maxBytes) {
        await reader.cancel();
        return null;
      }
      body.set(chunk.value, total);
      total += chunk.value.length;
    }
  } finally {
    clearTimeout(timer);
  }
  // Vue sans copie sur les octets reçus ; un corps plus court que prévu est
  // refusé ensuite (taille exacte exigée par le cas d'usage).
  return body.subarray(0, total);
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
