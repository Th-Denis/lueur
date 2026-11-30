/**
 * Route interne de maintenance : `POST /api/internal/maintenance`
 * (étape 8a, ADR 0022, D1).
 *
 * Appelée une fois par heure par le déclencheur cron de l'hébergeur
 * (Scaleway Serverless Containers, Terraform à l'étape 9), avec
 * `Authorization: Bearer <LUEUR_NOTIFICATION_DISPATCH_SECRET>` : le même
 * secret que la route des notifications (même appelant, même niveau de
 * confiance). Aucune session : ce n'est pas une route d'utilisateur.
 *
 * - Variable absente, secret absent ou faux, toute autre méthode que POST :
 *   le même 404 vide (`server/http/internal-route.ts`).
 * - Autorisée : purges de lignes puis nettoyage des fichiers orphelins ; ne
 *   renvoie que des compteurs `{ rows, files, failed }`, jamais un nom de
 *   fichier ni un identifiant (règle 5). 503 si la base ne répond pas.
 */
import type { NextRequest } from 'next/server';

import { runMaintenance } from '../../../../features/maintenance/application/maintenance';
import { createMaintenanceDependencies } from '../../../../features/maintenance/interface/composition';
import {
  INTERNAL_ROUTE_HEADERS,
  internalNotFound,
  isAuthorizedInternalRequest,
} from '../../../../server/http/internal-route';

/**
 * Lance un passage de maintenance.
 *
 * @param request - Requête du planificateur.
 * @returns 200 `{ rows, files, failed }`, 404 (désactivée ou refusée) ou 503.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @throws {CryptoError} si libsodium échoue pendant la comparaison du secret.
 */
export async function POST(request: NextRequest): Promise<Response> {
  if (!(await isAuthorizedInternalRequest(request))) {
    return internalNotFound();
  }
  const result = await runMaintenance(createMaintenanceDependencies());
  if (result.outcome !== 'completed') {
    return new Response(null, { status: 503, headers: INTERNAL_ROUTE_HEADERS });
  }
  return Response.json(
    { rows: result.rows, files: result.files, failed: result.failed },
    { status: 200, headers: INTERNAL_ROUTE_HEADERS },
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
  return internalNotFound();
}

/** @returns 404 vide (voir `GET`). */
export function PUT(): Response {
  return internalNotFound();
}

/** @returns 404 vide (voir `GET`). */
export function PATCH(): Response {
  return internalNotFound();
}

/** @returns 404 vide (voir `GET`). */
export function DELETE(): Response {
  return internalNotFound();
}

/** @returns 404 vide (voir `GET`). */
export function OPTIONS(): Response {
  return internalNotFound();
}
