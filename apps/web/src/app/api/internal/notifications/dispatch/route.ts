/**
 * Route interne du planificateur des notifications :
 * `POST /api/internal/notifications/dispatch` (étape 7b-1, ADR 0020, D1).
 *
 * Appelée toutes les 10 minutes par le déclencheur cron de l'hébergeur
 * (Scaleway Serverless Containers, Terraform à l'étape 9), avec
 * `Authorization: Bearer <LUEUR_NOTIFICATION_DISPATCH_SECRET>`. Aucune session :
 * ce n'est pas une route d'utilisateur.
 *
 * - Variable absente : la route est désactivée (404).
 * - Toute autre méthode que POST : le même 404.
 * - Secret absent ou faux : 404 vide, identique à la route désactivée et à
 *   toute autre méthode ; comparaison à temps constant (`@lueur/crypto/server`).
 *   Limite assumée (relecture 7b-1, N4) : ce 404 vide diffère du 404 HTML
 *   d'une adresse inconnue, et une route désactivée répond sans calculer
 *   d'empreinte ; l'existence de la route se devine donc, mais le secret
 *   reste le seul contrôle et ne fuit pas. Chaque refus est signalé par un
 *   code technique anonyme (N5).
 * - Autorisée : réserve puis envoie les emails dus, puis les notifications
 *   push vides si VAPID est configuré (7b-2, ADR 0021) ; ne renvoie que des
 *   compteurs cumulés des deux canaux, jamais une adresse email ni une
 *   adresse d'abonnement (règle 5). 503 si la base ne répond pas pour l'un
 *   des deux canaux ; le push est tenté même si l'email a échoué (canaux
 *   réservés indépendamment).
 */
import type { NextRequest } from 'next/server';

import {
  dispatchEmailNotifications,
  dispatchPushNotifications,
} from '../../../../../features/notifications/application/dispatch';
import {
  createDispatchDependencies,
  createPushDispatchDependencies,
} from '../../../../../features/notifications/interface/composition';
import { getServerEnvironment } from '../../../../../server/config/environment';
import { reportTechnicalEvent } from '../../../../../server/observability/technical-events';
import { getServerCrypto } from '../../../../../server/security/server-crypto';

/** En-têtes de toute réponse : jamais mise en cache, jamais interprétée. */
const BASE_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
} as const;

/** Réponse de tout refus : la même, sans corps. */
function notFound(): Response {
  return new Response(null, { status: 404, headers: BASE_HEADERS });
}

/**
 * Lit le jeton d'un en-tête `Authorization: Bearer …`.
 *
 * Forme stricte : schéma `Bearer` exact, un seul espace, 1 à 512 caractères
 * sans blanc (la borne de `matchesBearerSecret`). Tout le reste donne `null`,
 * donc le même refus qu'un secret faux.
 *
 * @param header - Valeur de l'en-tête.
 * @returns Le jeton, ou `null`.
 */
function readBearer(header: string | null): string | null {
  const match = header === null ? null : /^Bearer (\S{1,512})$/.exec(header);
  return match?.[1] ?? null;
}

/**
 * Lance un passage d'envoi des notifications.
 *
 * @param request - Requête du planificateur.
 * @returns 200 `{ sent, failed }`, 404 (désactivée ou refusée) ou 503.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @throws {CryptoError} si `LUEUR_SERVER_SECRET` est invalide ou si libsodium
 *   échoue pendant la comparaison (`getServerCrypto`, `matchesBearerSecret`).
 */
export async function POST(request: NextRequest): Promise<Response> {
  const expected = getServerEnvironment().LUEUR_NOTIFICATION_DISPATCH_SECRET;
  if (expected === undefined) {
    return notFound();
  }
  const presented = readBearer(request.headers.get('authorization'));
  const serverCrypto = await getServerCrypto();
  if (!serverCrypto.matchesBearerSecret(presented, expected)) {
    // Signalé pour repérer une force brute (specs 7 bis, alertes), sans
    // l'en-tête ni la valeur présentée (règle 5).
    reportTechnicalEvent('warn', 'internal_route_refused');
    return notFound();
  }
  const email = await dispatchEmailNotifications(await createDispatchDependencies());
  // Push (7b-2) : seulement si VAPID est configuré et valide ; sinon le
  // canal compte pour zéro, sans erreur (push désactivé, ADR 0021, D5).
  const pushDependencies = createPushDispatchDependencies();
  const push =
    pushDependencies === null
      ? ({ outcome: 'dispatched', sent: 0, failed: 0 } as const)
      : await dispatchPushNotifications(pushDependencies);
  if (email.outcome !== 'dispatched' || push.outcome !== 'dispatched') {
    return new Response(null, { status: 503, headers: BASE_HEADERS });
  }
  // Compteurs cumulés des deux canaux, jamais une adresse.
  return Response.json(
    { sent: email.sent + push.sent, failed: email.failed + push.failed },
    { status: 200, headers: BASE_HEADERS },
  );
}

/**
 * Toute autre méthode : le même 404 vide que la route désactivée. Sans ces
 * exports, Next.js répondrait 405 et trahirait l'existence de la route
 * (relecture des tests 7b-1, bug 1). HEAD découle de GET.
 *
 * @returns 404 vide.
 */
export function GET(): Response {
  return notFound();
}

/** @returns 404 vide (voir `GET`). */
export function PUT(): Response {
  return notFound();
}

/** @returns 404 vide (voir `GET`). */
export function PATCH(): Response {
  return notFound();
}

/** @returns 404 vide (voir `GET`). */
export function DELETE(): Response {
  return notFound();
}

/** @returns 404 vide (voir `GET`). */
export function OPTIONS(): Response {
  return notFound();
}
