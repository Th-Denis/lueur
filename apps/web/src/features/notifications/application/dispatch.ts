/**
 * Envoi des notifications du jour de révélation par email (étape 7b-1,
 * ADR 0020, D2 et D3).
 *
 * Appelé par la route interne `POST /api/internal/notifications/dispatch`,
 * elle-même déclenchée toutes les 10 minutes par le planificateur. La base
 * réserve les notifications dues AVANT l'envoi (au plus une fois) : une panne
 * SMTP fait perdre une notification, elle n'en fait jamais envoyer deux.
 *
 * Le texte est fixe (`item_opened_today`, règle 10) : aucun titre, expéditeur
 * ni nombre de cases. Seuls des compteurs ressortent d'ici ; aucune adresse
 * n'est journalisée (règle 5).
 */
import { reportTechnicalEvent } from '../../../server/observability/technical-events';
import type { SecurityMailer } from '../../../server/notifications/security-mailer';
import type { NotificationClaimer } from './ports';

/**
 * Réservations demandées par lot (la fonction de la base en accepte 500).
 * Pourquoi petit : une réservation est posée AVANT l'envoi ; si le passage
 * doit s'arrêter (SMTP lent), seules les notifications du lot en cours
 * peuvent être perdues, jamais celles des lots suivants, restées dues.
 */
export const DISPATCH_BATCH_SIZE = 25;

/** Lots au plus par passage (200 notifications). */
export const DISPATCH_MAX_BATCHES = 8;

/**
 * Durée au-delà de laquelle un passage ne réserve plus de nouveau lot :
 * nettement moins que les 10 minutes entre deux passages (relecture de la
 * documentation 7b-1, point 2 : 200 envois lents un par un pouvaient
 * dépasser cet intervalle).
 */
export const DISPATCH_TIME_BUDGET_MS = 4 * 60 * 1000;

/** Dépendances de l'envoi. */
export interface DispatchDependencies {
  /** Réservation en base des notifications dues (`claim_due_notifications`). */
  readonly claimer: NotificationClaimer;
  /** Envoi SMTP à texte fixe, partagé avec les emails de sécurité. */
  readonly mailer: SecurityMailer;
  /** Horloge en millisecondes (injectée pour les tests ; `Date.now` sinon). */
  readonly now?: () => number;
}

/** Issue d'un passage du planificateur. */
export type DispatchOutcome =
  | { readonly outcome: 'dispatched'; readonly sent: number; readonly failed: number }
  | { readonly outcome: 'unavailable' };

/**
 * Réserve puis envoie les emails dus.
 *
 * Pourquoi par lots, avec une limite de durée : le planificateur repasse
 * toutes les 10 minutes ; un passage ne doit ni chevaucher le suivant, ni
 * réserver plus qu'il ne peut envoyer. Il s'arrête quand un lot n'est pas
 * plein (plus rien de dû), après `DISPATCH_MAX_BATCHES` lots, ou quand
 * `DISPATCH_TIME_BUDGET_MS` est dépassé ; ce qui reste est envoyé au
 * passage suivant.
 *
 * @param dependencies - Réservation et envoi.
 * @returns Le nombre d'emails partis et échoués, ou `unavailable`.
 * @example
 * ```ts
 * const result = await dispatchEmailNotifications(await createDispatchDependencies());
 * ```
 */
export async function dispatchEmailNotifications(
  dependencies: DispatchDependencies,
): Promise<DispatchOutcome> {
  const now = dependencies.now ?? Date.now;
  const startedAt = now();
  let sent = 0;
  let failed = 0;
  for (let batch = 0; batch < DISPATCH_MAX_BATCHES; batch += 1) {
    if (batch > 0 && now() - startedAt > DISPATCH_TIME_BUDGET_MS) {
      break;
    }
    const claimed = await dependencies.claimer.claimDue('email', DISPATCH_BATCH_SIZE);
    if (claimed === null) {
      reportTechnicalEvent('error', 'notification_store_unavailable');
      // Panne au premier lot : rien n'a été fait. Plus tard : les lots déjà
      // envoyés restent comptés.
      if (batch === 0) {
        return { outcome: 'unavailable' };
      }
      break;
    }
    // Un envoi après l'autre : un serveur SMTP modeste n'accepte pas des
    // centaines de connexions simultanées, et l'ordre n'a pas d'importance.
    for (const notification of claimed) {
      if (notification.email === null) {
        // Réservation déjà posée mais sans adresse lisible : comptée comme un
        // échec, jamais réessayée (au plus une fois).
        failed += 1;
        continue;
      }
      const delivered = await dependencies.mailer.send(notification.email, 'item_opened_today');
      if (delivered) {
        sent += 1;
      } else {
        failed += 1;
      }
    }
    if (claimed.length < DISPATCH_BATCH_SIZE) {
      break;
    }
  }
  if (failed > 0) {
    // Un seul signalement par passage, sans adresse ni identifiant.
    reportTechnicalEvent('warn', 'notification_email_failed');
  }
  return { outcome: 'dispatched', sent, failed };
}
