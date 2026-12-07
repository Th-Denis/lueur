/**
 * Alertes sur comportements anormaux (étape 8c, ADR 0040).
 *
 * Appelée par la route interne de maintenance, une fois par heure, après les
 * purges :
 *
 * 1. la base renvoie des nombres sur la dernière heure (échecs de connexion,
 *    compteurs verrouillés, comptes qui téléchargent beaucoup, refus de
 *    livraison), jamais un compte, une adresse ou une empreinte (D1) ;
 * 2. ce module les compare aux seuils de l'ADR (D3) et en tire des
 *    catégories déclenchées ;
 * 3. chaque catégorie déclenchée est signalée au journal technique, puis
 *    réservée en base (au plus une toutes les 6 h) ; seules les catégories
 *    réservées partent par email à l'adresse d'exploitation (D4), sauf un
 *    dépassement fort (5 fois le seuil), qui part à chaque passage horaire
 *    (relecture de sécurité 8c-1, N3).
 *
 * Pourquoi les seuils sont ici et pas en base : « alerter ou non » n'a aucun
 * effet sur l'accès aux données ; dans le code, la règle se teste
 * unitairement et se règle par une simple PR après observation.
 *
 * Rien de ce module ne lève ni ne fait échouer la maintenance : une panne est
 * signalée par un code technique anonyme et le passage continue (règle 5).
 */
import {
  reportTechnicalEvent,
  type TechnicalEvent,
} from '../../../server/observability/technical-events';
import type { OpsAlertMailer, SecuritySignals, SecuritySignalStore } from './ports';

/** Catégories d'alerte, dans l'ordre d'affichage (liste fermée, D3). */
export const SECURITY_ALERT_CATEGORIES = ['sign_in', 'downloads', 'access_refused'] as const;

/** Catégorie d'alerte. */
export type SecurityAlertCategory = (typeof SECURITY_ALERT_CATEGORIES)[number];

/**
 * Seuils de déclenchement (ADR 0040, D3), sur la dernière heure. Une
 * catégorie est déclenchée dès qu'UN de ses signaux atteint son seuil.
 *
 * Pourquoi ces valeurs (alpha et bêta, quelques dizaines de comptes) : un
 * utilisateur qui se trompe de mot de passe, ou qui regarde tout un
 * calendrier, ne déclenche rien ; un essai de mots de passe en masse ou une
 * moisson de fichiers, si.
 */
export const SECURITY_ALERT_THRESHOLDS: Readonly<
  Record<SecurityAlertCategory, Readonly<Partial<Record<keyof SecuritySignals, number>>>>
> = {
  sign_in: { signInFailed: 50, signInThrottled: 20, signInLocked: 5 },
  downloads: { downloadHeavy: 1, downloadLocked: 1 },
  access_refused: { accessRefused: 20 },
};

/**
 * Multiple du seuil au-delà duquel une catégorie part même si elle a déjà eu
 * un email depuis moins de 6 h (relecture de sécurité 8c-1, N3).
 *
 * Pourquoi : sans cela, un attaquant pourrait déclencher exprès une
 * catégorie (20 refus sur des items inconnus) pour occuper le créneau de
 * 6 h, puis lancer la vraie attaque sans qu'aucun email ne parte. Le passage
 * étant horaire, ce rappel envoie au plus un email par heure.
 */
export const STRONG_OVERSHOOT_FACTOR = 5;

/** Code du journal technique de chaque catégorie. */
const CATEGORY_EVENTS: Readonly<Record<SecurityAlertCategory, TechnicalEvent>> = {
  sign_in: 'security_alert_sign_in',
  downloads: 'security_alert_downloads',
  access_refused: 'security_alert_access_refused',
};

/** Dépendances du contrôle des alertes. */
export interface SecurityAlertDependencies {
  /** Signaux et réservations, en base (`service_role`). */
  readonly signals: SecuritySignalStore;
  /** Envoi à l'adresse d'exploitation ; `null` si aucune adresse n'est configurée. */
  readonly mailer: OpsAlertMailer | null;
}

/** Bilan d'un contrôle : nombres seulement, sans détail. */
export interface SecurityAlertOutcome {
  /** Catégories déclenchées par les seuils. */
  readonly triggered: number;
  /** Emails d'alerte effectivement envoyés (0 ou 1 : un seul email groupé). */
  readonly sent: number;
}

/**
 * Catégories déclenchées par des signaux.
 *
 * @param signals - Nombres de la dernière heure.
 * @returns Les catégories dont au moins un signal atteint son seuil, dans
 *   l'ordre de `SECURITY_ALERT_CATEGORIES`.
 * @example
 * ```ts
 * triggeredCategories({ ...quiet, accessRefused: 25 }); // ['access_refused']
 * ```
 */
export function triggeredCategories(signals: SecuritySignals): SecurityAlertCategory[] {
  return SECURITY_ALERT_CATEGORIES.filter((category) =>
    Object.entries(SECURITY_ALERT_THRESHOLDS[category]).some(
      ([signal, threshold]) => signals[signal as keyof SecuritySignals] >= threshold,
    ),
  );
}

/**
 * Catégories en dépassement fort : au moins un signal à
 * `STRONG_OVERSHOOT_FACTOR` fois son seuil.
 *
 * @param signals - Nombres de la dernière heure.
 * @returns Les catégories concernées, dans l'ordre d'affichage.
 * @example
 * ```ts
 * stronglyTriggeredCategories({ ...quiet, accessRefused: 100 }); // ['access_refused']
 * ```
 */
export function stronglyTriggeredCategories(signals: SecuritySignals): SecurityAlertCategory[] {
  return SECURITY_ALERT_CATEGORIES.filter((category) =>
    Object.entries(SECURITY_ALERT_THRESHOLDS[category]).some(
      ([signal, threshold]) =>
        signals[signal as keyof SecuritySignals] >= threshold * STRONG_OVERSHOOT_FACTOR,
    ),
  );
}

/**
 * Contrôle les signaux et envoie, au besoin, un email d'alerte.
 *
 * Ordre et pourquoi :
 * - journal technique d'abord, pour chaque catégorie déclenchée : la trace
 *   existe même sans adresse d'exploitation ou si la réservation échoue ;
 * - réservation en base AVANT l'envoi : deux passages qui se chevauchent ne
 *   peuvent pas envoyer deux fois la même alerte. Une alerte réservée dont
 *   l'email échoue attendra 6 h : c'est accepté (le journal en garde trace)
 *   plutôt que de risquer un envoi par passage pendant une panne SMTP.
 *
 * @param dependencies - Base et envoi.
 * @returns Le bilan, en nombres.
 * @example
 * ```ts
 * const outcome = await runSecurityAlerts(createSecurityAlertDependencies());
 * ```
 */
export async function runSecurityAlerts(
  dependencies: SecurityAlertDependencies,
): Promise<SecurityAlertOutcome> {
  const signals = await dependencies.signals.readSignals();
  if (signals === null) {
    reportTechnicalEvent('error', 'security_signals_unavailable');
    return { triggered: 0, sent: 0 };
  }
  const triggered = triggeredCategories(signals);
  for (const category of triggered) {
    reportTechnicalEvent('warn', CATEGORY_EVENTS[category]);
  }
  if (triggered.length === 0 || dependencies.mailer === null) {
    return { triggered: triggered.length, sent: 0 };
  }
  const claimed = await dependencies.signals.claimAlerts(triggered);
  if (claimed === null) {
    reportTechnicalEvent('error', 'security_signals_unavailable');
    return { triggered: triggered.length, sent: 0 };
  }
  // Ordre d'affichage fixe, et rien d'autre que ce qui a été demandé ; une
  // catégorie en dépassement fort part même sans réservation (N3).
  const strong = stronglyTriggeredCategories(signals);
  const toSend = triggered.filter(
    (category) => claimed.includes(category) || strong.includes(category),
  );
  if (toSend.length === 0) {
    return { triggered: triggered.length, sent: 0 };
  }
  const delivered = await dependencies.mailer.send(toSend, signals);
  if (!delivered) {
    reportTechnicalEvent('error', 'security_alert_mail_failed');
  }
  return { triggered: triggered.length, sent: delivered ? 1 : 0 };
}
