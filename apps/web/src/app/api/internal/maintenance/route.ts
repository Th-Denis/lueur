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
 *   renvoie que des compteurs `{ rows, files, failed, alerts }`, jamais un
 *   nom de fichier ni un identifiant (règle 5). 503 si la base ne répond pas.
 * - Depuis l'étape 8c (ADR 0040) : contrôle des signaux de sécurité après la
 *   maintenance, et email d'alerte au besoin ; `alerts` est le nombre
 *   d'emails envoyés (0 ou 1). Une panne de ce contrôle ne change pas la
 *   réponse de la maintenance.
 */
import type { NextRequest } from 'next/server';

import { runMaintenance } from '../../../../features/maintenance/application/maintenance';
import { runSecurityAlerts } from '../../../../features/maintenance/application/security-alerts';
import {
  createMaintenanceDependencies,
  createSecurityAlertDependencies,
} from '../../../../features/maintenance/interface/composition';
import { reportTechnicalEvent } from '../../../../server/observability/technical-events';
import {
  INTERNAL_ROUTE_HEADERS,
  internalNotFound,
  isAuthorizedInternalRequest,
} from '../../../../server/http/internal-route';

/**
 * Contrôle des alertes, sans jamais lever (relecture de sécurité 8c-1, N1) :
 * l'assemblage des dépendances peut lever (configuration, transport SMTP),
 * et la réponse de la maintenance, déjà faite, ne doit pas en dépendre.
 *
 * @returns Le nombre d'emails envoyés, 0 en cas de panne.
 */
async function checkSecurityAlerts(): Promise<{ readonly sent: number }> {
  try {
    return await runSecurityAlerts(createSecurityAlertDependencies());
  } catch {
    reportTechnicalEvent('error', 'security_signals_unavailable');
    return { sent: 0 };
  }
}

/**
 * Lance un passage de maintenance, puis le contrôle des alertes.
 *
 * Les alertes sont contrôlées même si la maintenance a échoué : une base
 * lente pour les purges peut encore répondre à une lecture de compteurs, et
 * une attaque ne doit pas passer inaperçue parce que le nettoyage a échoué.
 *
 * @param request - Requête du planificateur.
 * @returns 200 `{ rows, files, failed, alerts }`, 404 (désactivée ou
 *   refusée) ou 503.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @throws {CryptoError} si libsodium échoue pendant la comparaison du secret.
 */
export async function POST(request: NextRequest): Promise<Response> {
  if (!(await isAuthorizedInternalRequest(request))) {
    return internalNotFound();
  }
  const result = await runMaintenance(createMaintenanceDependencies());
  const alerts = await checkSecurityAlerts();
  if (result.outcome !== 'completed') {
    return new Response(null, { status: 503, headers: INTERNAL_ROUTE_HEADERS });
  }
  return Response.json(
    { rows: result.rows, files: result.files, failed: result.failed, alerts: alerts.sent },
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
