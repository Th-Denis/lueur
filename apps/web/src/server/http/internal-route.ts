/**
 * Contrôle d'accès des routes internes du planificateur (étapes 7b-1 et 8a,
 * ADR 0020, D1 ; ADR 0022, D1).
 *
 * Les routes `/api/internal/*` ne sont appelées que par le déclencheur cron de
 * l'hébergeur, avec `Authorization: Bearer <LUEUR_NOTIFICATION_DISPATCH_SECRET>`
 * (un seul secret pour toutes : même appelant, même niveau de confiance).
 *
 * - Variable absente : routes désactivées.
 * - Secret absent ou faux, autre méthode que POST : le même 404 vide,
 *   comparaison à temps constant (`@lueur/crypto/server`), chaque refus de
 *   secret signalé par un code technique anonyme (relecture 7b-1, N5).
 *
 * Limite assumée (relecture 7b-1, N4) : ce 404 vide diffère du 404 HTML d'une
 * adresse inconnue ; l'existence d'une route se devine, sans rien apprendre
 * du secret.
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import { getServerEnvironment } from '../config/environment';
import { reportTechnicalEvent } from '../observability/technical-events';
import { getServerCrypto } from '../security/server-crypto';

/** En-têtes de toute réponse : jamais mise en cache, jamais interprétée. */
export const INTERNAL_ROUTE_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
} as const;

/**
 * Réponse de tout refus : la même, sans corps.
 *
 * @returns 404 vide.
 */
export function internalNotFound(): Response {
  return new Response(null, { status: 404, headers: INTERNAL_ROUTE_HEADERS });
}

/**
 * Lit le jeton d'un en-tête `Authorization: Bearer …`.
 *
 * Pourquoi si strict : `Bearer`, une seule espace, puis 1 à 512 caractères
 * sans espace. Toute autre forme est refusée avant la comparaison.
 *
 * @param header - Valeur de l'en-tête.
 * @returns Le jeton, ou `null`.
 */
function readBearer(header: string | null): string | null {
  const match = header === null ? null : /^Bearer (\S{1,512})$/.exec(header);
  return match?.[1] ?? null;
}

/**
 * Dit si une requête vient bien du planificateur.
 *
 * @param request - Requête reçue.
 * @returns `true` seulement si le secret est configuré et présenté exactement.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @throws {CryptoError} si libsodium ne peut pas être chargé.
 * @example
 * ```ts
 * if (!(await isAuthorizedInternalRequest(request))) return internalNotFound();
 * ```
 */
export async function isAuthorizedInternalRequest(request: Request): Promise<boolean> {
  const expected = getServerEnvironment().LUEUR_NOTIFICATION_DISPATCH_SECRET;
  if (expected === undefined) {
    return false;
  }
  const presented = readBearer(request.headers.get('authorization'));
  const serverCrypto = await getServerCrypto();
  if (!serverCrypto.matchesBearerSecret(presented, expected)) {
    // Signalé pour repérer une force brute (specs 7 bis, alertes), sans
    // l'en-tête ni la valeur présentée (règle 5).
    reportTechnicalEvent('warn', 'internal_route_refused');
    return false;
  }
  return true;
}
