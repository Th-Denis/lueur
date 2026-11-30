/**
 * Envoi des notifications du jour de révélation, par email (étape 7b-1,
 * ADR 0020, D2 et D3) et par web push sans contenu (étape 7b-2, ADR 0021).
 *
 * Appelé par la route interne `POST /api/internal/notifications/dispatch`,
 * elle-même déclenchée toutes les 10 minutes par le planificateur. La base
 * réserve les notifications dues AVANT l'envoi (au plus une fois) : une panne
 * SMTP ou d'un service de push fait perdre une notification, elle n'en fait
 * jamais envoyer deux. Les deux canaux sont réservés indépendamment : un
 * compte peut recevoir l'email et le push du même jour.
 *
 * Le texte est fixe (`item_opened_today` pour l'email, texte embarqué dans le
 * service worker pour le push, règle 10) : aucun titre, expéditeur ni nombre
 * de cases. Seuls des compteurs ressortent d'ici ; aucune adresse email ni
 * adresse d'abonnement n'est journalisée (règle 5).
 */
import { reportTechnicalEvent } from '../../../server/observability/technical-events';
import type { PushSender } from '../../../server/notifications/push-sender';
import type { SecurityMailer } from '../../../server/notifications/security-mailer';
import type {
  ClaimedNotification,
  NotificationChannel,
  NotificationClaimer,
  PushEndpointDirectory,
} from './ports';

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

/** Compteurs d'un lot. */
interface BatchCounts {
  readonly sent: number;
  readonly failed: number;
}

/**
 * Réserve et traite les notifications dues d'un canal, par lots.
 *
 * Pourquoi par lots, avec une limite de durée : le planificateur repasse
 * toutes les 10 minutes ; un passage ne doit ni chevaucher le suivant, ni
 * réserver plus qu'il ne peut envoyer. Il s'arrête quand un lot n'est pas
 * plein (plus rien de dû), après `DISPATCH_MAX_BATCHES` lots, ou quand
 * `DISPATCH_TIME_BUDGET_MS` est dépassé ; ce qui reste est envoyé au
 * passage suivant.
 *
 * @param claimer - Réservation en base.
 * @param now - Horloge en millisecondes.
 * @param channel - Canal.
 * @param handle - Envoi d'un lot réservé ; `overBudget` dit si la durée du
 *   passage est dépassée (les envois restants du lot sont alors comptés en
 *   échec, jamais réessayés : au plus une fois).
 * @returns Les compteurs, ou `unavailable` si la base tombe au premier lot.
 */
async function runBatches(
  claimer: NotificationClaimer,
  now: () => number,
  channel: NotificationChannel,
  handle: (
    claimed: readonly ClaimedNotification[],
    overBudget: () => boolean,
  ) => Promise<BatchCounts>,
): Promise<DispatchOutcome> {
  const startedAt = now();
  let sent = 0;
  let failed = 0;
  for (let batch = 0; batch < DISPATCH_MAX_BATCHES; batch += 1) {
    if (batch > 0 && now() - startedAt > DISPATCH_TIME_BUDGET_MS) {
      break;
    }
    const claimed = await claimer.claimDue(channel, DISPATCH_BATCH_SIZE);
    if (claimed === null) {
      reportTechnicalEvent('error', 'notification_store_unavailable');
      // Panne au premier lot : rien n'a été fait. Plus tard : les lots déjà
      // envoyés restent comptés.
      if (batch === 0) {
        return { outcome: 'unavailable' };
      }
      break;
    }
    // Budget aussi vérifié entre deux envois d'un lot (relecture 7b-2, N4) :
    // un lot push peut viser jusqu'à 10 appareils par compte.
    const counts = await handle(claimed, () => now() - startedAt > DISPATCH_TIME_BUDGET_MS);
    sent += counts.sent;
    failed += counts.failed;
    if (claimed.length < DISPATCH_BATCH_SIZE) {
      break;
    }
  }
  return { outcome: 'dispatched', sent, failed };
}

/**
 * Réserve puis envoie les emails dus.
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
  const result = await runBatches(
    dependencies.claimer,
    dependencies.now ?? Date.now,
    'email',
    async (claimed, overBudget) => {
      let sent = 0;
      let failed = 0;
      // Un envoi après l'autre : un serveur SMTP modeste n'accepte pas des
      // centaines de connexions simultanées, et l'ordre n'a pas d'importance.
      for (const notification of claimed) {
        if (overBudget()) {
          failed += 1;
          continue;
        }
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
      return { sent, failed };
    },
  );
  if (result.outcome === 'dispatched' && result.failed > 0) {
    // Un seul signalement par passage, sans adresse ni identifiant.
    reportTechnicalEvent('warn', 'notification_email_failed');
  }
  return result;
}

/** Dépendances de l'envoi des notifications push (étape 7b-2, ADR 0021). */
export interface PushDispatchDependencies {
  /** Réservation en base, canal `push`. */
  readonly claimer: NotificationClaimer;
  /** Adresses des comptes réservés, oubli des abonnements expirés. */
  readonly directory: PushEndpointDirectory;
  /** Envoi d'une notification vide, authentifiée par VAPID. */
  readonly sender: PushSender;
  /** Horloge en millisecondes (injectée pour les tests ; `Date.now` sinon). */
  readonly now?: () => number;
}

/**
 * Réserve puis envoie les notifications push dues, une par abonnement de
 * chaque compte réservé (un compte peut avoir plusieurs appareils).
 *
 * Un abonnement expiré (404 ou 410) est oublié. Les compteurs portent sur les
 * envois aux appareils ; un compte réservé dont les adresses ne peuvent pas
 * être lues compte comme un échec (au plus une fois). Un compte réservé
 * dont les abonnements ont disparu entre la réservation et la lecture ne
 * compte ni comme envoyé ni comme échoué.
 *
 * Les envois partent l'un après l'autre, chacun borné à 10 s
 * (`push-sender.ts`) ; le budget de durée du passage
 * (`DISPATCH_TIME_BUDGET_MS`) n'est vérifié qu'entre deux lots.
 *
 * @param dependencies - Réservation, adresses et envoi.
 * @returns Les compteurs, ou `unavailable`.
 * @example
 * ```ts
 * const result = await dispatchPushNotifications(pushDependencies);
 * ```
 */
export async function dispatchPushNotifications(
  dependencies: PushDispatchDependencies,
): Promise<DispatchOutcome> {
  const result = await runBatches(
    dependencies.claimer,
    dependencies.now ?? Date.now,
    'push',
    async (claimed, overBudget) => {
      // Lot vide : aucun appel inutile à la base.
      if (claimed.length === 0) {
        return { sent: 0, failed: 0 };
      }
      const endpoints = await dependencies.directory.endpointsFor(
        claimed.map((notification) => notification.recipientId),
      );
      if (endpoints === null) {
        // Réservations déjà posées : perdues pour aujourd'hui, jamais
        // rejouées (au plus une fois).
        reportTechnicalEvent('error', 'notification_store_unavailable');
        return { sent: 0, failed: claimed.length };
      }
      let sent = 0;
      let failed = 0;
      for (const { endpoint } of endpoints) {
        if (overBudget()) {
          failed += 1;
          continue;
        }
        const delivery = await dependencies.sender.send(endpoint);
        if (delivery === 'delivered') {
          sent += 1;
          continue;
        }
        failed += 1;
        // Abonnement mort côté service de push : l'oublier évite de le
        // solliciter chaque jour. Un simple échec (`failed`) le garde.
        if (delivery === 'expired') {
          await dependencies.directory.forget(endpoint);
        }
      }
      return { sent, failed };
    },
  );
  if (result.outcome === 'dispatched' && result.failed > 0) {
    // Un seul signalement par passage, sans adresse ni identifiant (règle 5).
    reportTechnicalEvent('warn', 'notification_push_failed');
  }
  return result;
}
