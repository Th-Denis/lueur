/**
 * Route de livraison d'un fichier chiffré : `GET /api/item-reveal/{item}/{photo|thumbnail}`
 * (étape 6, ADR 0018, D4).
 *
 * Le navigateur ne parle jamais à Supabase et ne détient pas son jeton : la
 * route demande l'URL signée de 60 s à l'Edge Function de révélation (règle
 * 3) au nom de la session, télécharge le fichier par cette URL et le renvoie
 * tel quel. L'URL signée ne quitte jamais le serveur (règle 11).
 *
 * Le corps est un fichier chiffré opaque (règle 1) : le navigateur vérifie
 * signature, révision et empreinte avant de déchiffrer (étape 7).
 *
 * Réponses sans corps ni détail en cas de refus (règle 5) : 200 fichier, 400
 * adresse mal formée, 401 sans session ou MFA, 403 appareil non vérifié ou
 * requête d'une autre origine (`Sec-Fetch-Site`), 404 tout refus d'accès (pas destinataire, pas encore ouvert, inexistant :
 * aucune distinction), 429 trop de demandes, 503 panne. Jamais mis en cache.
 */
import type { NextRequest } from 'next/server';

import {
  revealItemMedia,
  type RevealOutcome,
} from '../../../../../features/calendars/application/item-reveal';
import { createRevealDependencies } from '../../../../../features/calendars/interface/composition';
import { readRequestContext } from '../../../../../features/auth/interface/composition';

/** Statut HTTP de chaque refus. */
const STATUS: Record<Exclude<RevealOutcome['outcome'], 'delivered'>, number> = {
  rejected: 400,
  not_signed_in: 401,
  mfa_required: 401,
  forbidden: 403,
  not_found: 404,
  throttled: 429,
  unavailable: 503,
};

/** En-têtes de toute réponse : jamais mise en cache, jamais interprétée. */
const BASE_HEADERS = {
  'Cache-Control': 'no-store, private',
  'X-Content-Type-Options': 'nosniff',
} as const;

/** Paramètres de route (asynchrones depuis Next.js 15). */
interface RouteContext {
  readonly params: Promise<{ readonly itemId: string; readonly part: string }>;
}

/**
 * Livre un fichier chiffré.
 *
 * Pourquoi un contrôle d'origine sur une simple lecture : elle peut poser le
 * gel définitif (première livraison). Une page tierce qui forcerait cette
 * requête (balise `<img>`) ne lirait rien, et les cookies `SameSite=Lax` ne
 * suivent pas une telle requête ; `Sec-Fetch-Site` doit en plus valoir
 * `same-origin` (seconde barrière). Une adresse saisie dans la barre
 * d'adresse (`none`) est donc refusée aussi : seule l'application lit cette
 * route. En-tête absent : refusé (ASVS 3.5.3). Tous les navigateurs capables
 * d'afficher le site l'envoient (Tailwind 4 demande déjà Safari 16.4,
 * première version à le faire).
 *
 * Pourquoi pas `server/http/same-origin.ts` comme la route d'envoi : il exige
 * l'en-tête `Origin`, qu'un navigateur n'envoie pas sur un `GET` de même
 * origine.
 *
 * @param request - Requête `GET`.
 * @param context - Paramètres de route.
 * @returns Le fichier chiffré, ou une réponse vide.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 */
export async function GET(request: NextRequest, context: RouteContext): Promise<Response> {
  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite !== 'same-origin') {
    return new Response(null, { status: 403, headers: BASE_HEADERS });
  }
  const result = await revealItemMedia(
    await createRevealDependencies(),
    await readRequestContext(),
    await context.params,
  );
  if (result.outcome !== 'delivered') {
    return new Response(null, { status: STATUS[result.outcome], headers: BASE_HEADERS });
  }
  return new Response(result.envelope.body, {
    status: 200,
    headers: {
      ...BASE_HEADERS,
      'Content-Type': 'application/octet-stream',
      // Indicatif seulement : Next.js transmet un flux par morceaux et peut
      // retirer cet en-tête. Le navigateur (étape 7) borne donc lui-même sa
      // lecture à maxPartEnvelopeBytes(part) ; il ne s'y fie jamais.
      'Content-Length': String(result.envelope.size),
      // Jamais affiché ni enregistré tel quel par le navigateur.
      // Nom fixe : sans lui, le navigateur en tirerait un de l'adresse (ASVS 5.4.1).
      'Content-Disposition': 'attachment; filename="lueur.bin"',
    },
  });
}
