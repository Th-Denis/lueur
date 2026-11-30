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
 * - Autorisée : réserve puis envoie les emails dus, puis les emails
 *   d'invitation différés (8b-1, ADR 0023, D2), puis les notifications push
 *   vides si VAPID est configuré (7b-2, ADR 0021) ; ne renvoie que des
 *   compteurs cumulés, jamais une adresse email ni une
 *   adresse d'abonnement (règle 5). 503 si la base ne répond pas pour l'un
 *   des trois envois ; chacun est tenté même si un autre a échoué
 *   (réservations indépendantes).
 */
import type { NextRequest } from 'next/server';

import {
  dispatchEmailNotifications,
  dispatchInvitationEmails,
  dispatchPushNotifications,
} from '../../../../../features/notifications/application/dispatch';
import {
  createDispatchDependencies,
  createPushDispatchDependencies,
} from '../../../../../features/notifications/interface/composition';
import {
  INTERNAL_ROUTE_HEADERS as BASE_HEADERS,
  internalNotFound as notFound,
  isAuthorizedInternalRequest,
} from '../../../../../server/http/internal-route';

/**
 * Lance un passage d'envoi : emails du jour, emails d'invitation différés,
 * puis push, sous un seul budget de durée.
 *
 * @param request - Requête du planificateur.
 * @returns 200 `{ sent, failed }` (cumulés sur les trois envois), 404
 *   (désactivée ou refusée) ou 503 (base muette pour l'un des envois).
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @throws {CryptoError} si `LUEUR_SERVER_SECRET` est invalide ou si libsodium
 *   échoue pendant la comparaison (`getServerCrypto`, `matchesBearerSecret`).
 */
export async function POST(request: NextRequest): Promise<Response> {
  // Contrôle partagé des routes internes (secret, temps constant, refus
  // signalé) : `server/http/internal-route.ts`.
  if (!(await isAuthorizedInternalRequest(request))) {
    return notFound();
  }
  // Un seul budget de durée pour les trois envois du passage (relecture
  // 8b-1, N4) : le passage suivant arrive 10 minutes plus tard.
  const passStartedAt = Date.now();
  const dependencies = { ...(await createDispatchDependencies()), passStartedAt };
  const email = await dispatchEmailNotifications(dependencies);
  // Emails d'invitation différés et regroupés (8b-1, ADR 0023, D2) : même
  // transport, réservation indépendante.
  const invitations = await dispatchInvitationEmails(dependencies);
  // Push (7b-2) : seulement si VAPID est configuré et valide ; sinon le
  // canal compte pour zéro, sans erreur (push désactivé, ADR 0021, D5).
  const pushDependencies = createPushDispatchDependencies();
  const push =
    pushDependencies === null
      ? ({ outcome: 'dispatched', sent: 0, failed: 0 } as const)
      : await dispatchPushNotifications({ ...pushDependencies, passStartedAt });
  if (
    email.outcome !== 'dispatched' ||
    invitations.outcome !== 'dispatched' ||
    push.outcome !== 'dispatched'
  ) {
    return new Response(null, { status: 503, headers: BASE_HEADERS });
  }
  // Compteurs cumulés des trois envois, jamais une adresse.
  return Response.json(
    {
      sent: email.sent + invitations.sent + push.sent,
      failed: email.failed + invitations.failed + push.failed,
    },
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
