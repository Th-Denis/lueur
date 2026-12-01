/**
 * Envois du planificateur des notifications :
 * - notifications du jour de révélation, par email (étape 7b-1, ADR 0020,
 *   D2 et D3) et par web push sans contenu (étape 7b-2, ADR 0021) ;
 * - emails d'invitation différés et regroupés (étape 8b-1, ADR 0023, D2) :
 *   l'action d'invitation n'envoie plus rien, l'invité est prévenu ici, au
 *   plus 10 minutes après, au plus une fois par 24 h.
 *
 * Appelé par la route interne `POST /api/internal/notifications/dispatch`,
 * elle-même déclenchée toutes les 10 minutes par le planificateur. La base
 * réserve les envois dus AVANT l'envoi (au plus une fois) : une panne SMTP ou
 * d'un service de push fait perdre un envoi, elle n'en fait jamais envoyer
 * deux. Les trois envois sont réservés indépendamment (un compte peut
 * recevoir l'email et le push du même jour), mais partagent un seul budget de
 * durée par passage (`passStartedAt`, relecture 8b-1, N4).
 *
 * Le texte est fixe (`item_opened_today` ou `contact_invitation_received`
 * pour l'email, texte embarqué dans le service worker pour le push,
 * règle 10) : aucun titre, expéditeur, pseudo ni nombre. Seuls des compteurs
 * ressortent d'ici ; aucune adresse email ni adresse d'abonnement n'est
 * journalisée (règle 5).
 */
import { reportTechnicalEvent } from '../../../server/observability/technical-events';
import type { PushSender } from '../../../server/notifications/push-sender';
import type { SecurityMailer } from '../../../server/notifications/security-mailer';
import type { ClaimedNotification, NotificationClaimer, PushEndpointDirectory } from './ports';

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
 * dépasser cet intervalle). Depuis 8b-1 (relecture N4), ce budget est commun
 * aux trois envois d'un passage quand la route donne `passStartedAt`.
 */
export const DISPATCH_TIME_BUDGET_MS = 4 * 60 * 1000;

/** Dépendances de l'envoi. */
export interface DispatchDependencies {
  /**
   * Réservation en base des envois dus (`claim_due_notifications`, et
   * `claim_due_invitation_emails` depuis 8b-1).
   */
  readonly claimer: NotificationClaimer;
  /** Envoi SMTP à texte fixe, partagé avec les emails de sécurité. */
  readonly mailer: SecurityMailer;
  /** Horloge en millisecondes (injectée pour les tests ; `Date.now` sinon). */
  readonly now?: () => number;
  /**
   * Début du passage du planificateur, en millisecondes de `now` : budget de
   * durée commun à tous les envois d'un passage (relecture 8b-1, N4). Absent :
   * chaque envoi a son propre budget.
   */
  readonly passStartedAt?: number;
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
 * @param claim - Réservation en base d'un lot (taille donnée) ; `null` si
 *   la base ne répond pas.
 * @param now - Horloge en millisecondes.
 * @param handle - Envoi d'un lot réservé ; `overBudget` dit si la durée du
 *   passage est dépassée (les envois restants du lot sont alors comptés en
 *   échec, jamais réessayés : au plus une fois).
 * @param passStartedAt - Début du passage entier (budget commun aux envois
 *   de la route) ; absent : le budget part de l'appel.
 * @returns Les compteurs (zéro si le budget commun est déjà épuisé : aucun
 *   lot n'est alors réservé), ou `unavailable` si la base tombe au premier
 *   lot.
 */
async function runBatches(
  claim: (limit: number) => Promise<readonly ClaimedNotification[] | null>,
  now: () => number,
  handle: (
    claimed: readonly ClaimedNotification[],
    overBudget: () => boolean,
  ) => Promise<BatchCounts>,
  passStartedAt?: number,
): Promise<DispatchOutcome> {
  // Début du passage entier quand il est donné (relecture 8b-1, N4) : les
  // trois envois de la route partagent un seul budget, pour ne jamais
  // dépasser le pas de 10 minutes du planificateur.
  const startedAt = passStartedAt ?? now();
  let sent = 0;
  let failed = 0;
  for (let batch = 0; batch < DISPATCH_MAX_BATCHES; batch += 1) {
    // Vérifié dès le premier lot : avec un budget commun (`passStartedAt`)
    // déjà consommé par un envoi précédent, réserver un lot pour ne rien en
    // envoyer ferait perdre ces notifications (réservées, comptées en échec,
    // jamais rejouées). Sans `passStartedAt`, le premier lot passe toujours.
    if (now() - startedAt > DISPATCH_TIME_BUDGET_MS) {
      break;
    }
    const claimed = await claim(DISPATCH_BATCH_SIZE);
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
 * Réserve puis envoie les emails du jour de révélation dus. Depuis l'ADR 0030,
 * la base ne réserve sur ce canal que les comptes sans abonnement web push
 * (email de secours) ; rien à filtrer ici. Appelée AVANT le push à chaque
 * passage : un compte dont le dernier abonnement vient d'être oublié (404 ou
 * 410) reçoit donc l'email au passage suivant.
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
  return sendClaimedEmails(
    dependencies,
    (limit) => dependencies.claimer.claimDue('email', limit),
    'item_opened_today',
  );
}

/**
 * Réserve puis envoie les emails d'invitation dus (étape 8b-1, ADR 0023,
 * D2) : un email `contact_invitation_received` par invité, qui regroupe les
 * invitations reçues depuis son dernier email, au plus un par 24 h. La base
 * réserve avant l'envoi (`claim_due_invitation_emails`) : une panne SMTP fait
 * perdre un email, l'invitation reste visible dans l'application.
 *
 * @param dependencies - Réservation et envoi.
 * @returns Le nombre d'emails partis et échoués, ou `unavailable`.
 * @example
 * ```ts
 * const result = await dispatchInvitationEmails(await createDispatchDependencies());
 * ```
 */
export async function dispatchInvitationEmails(
  dependencies: DispatchDependencies,
): Promise<DispatchOutcome> {
  return sendClaimedEmails(
    dependencies,
    (limit) => dependencies.claimer.claimDueInvitationEmails(limit),
    'contact_invitation_received',
  );
}

/**
 * Réserve par lots puis envoie un email à texte fixe à chaque compte
 * réservé, un envoi après l'autre.
 *
 * @param dependencies - Envoi et horloge.
 * @param claim - Réservation d'un lot.
 * @param notice - Texte fixe envoyé.
 * @returns Les compteurs, ou `unavailable`.
 */
async function sendClaimedEmails(
  dependencies: DispatchDependencies,
  claim: (limit: number) => Promise<readonly ClaimedNotification[] | null>,
  notice: 'item_opened_today' | 'contact_invitation_received',
): Promise<DispatchOutcome> {
  const result = await runBatches(
    claim,
    dependencies.now ?? Date.now,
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
        const delivered = await dependencies.mailer.send(notification.email, notice);
        if (delivered) {
          sent += 1;
        } else {
          failed += 1;
        }
      }
      return { sent, failed };
    },
    dependencies.passStartedAt,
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
  /**
   * Début du passage du planificateur, en millisecondes de `now` : budget de
   * durée commun à tous les envois d'un passage (relecture 8b-1, N4). Absent :
   * chaque envoi a son propre budget.
   */
  readonly passStartedAt?: number;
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
 * (`DISPATCH_TIME_BUDGET_MS`, commun aux trois envois de la route depuis
 * 8b-1) est vérifié avant chaque lot et entre deux envois d'un lot.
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
    (limit) => dependencies.claimer.claimDue('push', limit),
    dependencies.now ?? Date.now,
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
    dependencies.passStartedAt,
  );
  if (result.outcome === 'dispatched' && result.failed > 0) {
    // Un seul signalement par passage, sans adresse ni identifiant (règle 5).
    reportTechnicalEvent('warn', 'notification_push_failed');
  }
  return result;
}
