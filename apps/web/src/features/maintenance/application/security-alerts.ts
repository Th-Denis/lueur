/**
 * Alertes sur comportements anormaux (étape 8c, ADR 0040).
 *
 * Appelée par la route interne de maintenance, une fois par heure, après les
 * purges :
 *
 * 1. la base renvoie des nombres sur la dernière heure (échecs de connexion,
 *    compteurs verrouillés, comptes qui téléchargent beaucoup, refus de
 *    livraison) et sur 24 h glissantes (volume livré au total et au plus gros
 *    compte, ADR 0051), jamais un compte, une adresse ou une empreinte (D1) ;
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
export const SECURITY_ALERT_CATEGORIES = [
  'sign_in',
  'downloads',
  'access_refused',
  'egress',
] as const;

/** Un mébioctet, pour écrire les seuils de volume lisiblement. */
const MEBIBYTE = 1024 * 1024;

/** Catégorie d'alerte. */
export type SecurityAlertCategory = (typeof SECURITY_ALERT_CATEGORIES)[number];

/**
 * Seuils de déclenchement (ADR 0040, D3), sur la dernière heure, sauf
 * `egress` sur 24 h glissantes (ADR 0051, D2). Une catégorie est déclenchée
 * dès qu'UN de ses signaux atteint son seuil.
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
  // ADR 0051, D2 : sur 24 h glissantes. 1 Gio au total annonce un mois au-delà
  // de la sortie du plan gratuit (environ 170 Mio par jour en moyenne) ; un
  // compte à 512 Mio a consommé la moitié de son quota de volume.
  egress: { deliveredBytes24h: 1024 * MEBIBYTE, maxAccountDeliveredBytes24h: 512 * MEBIBYTE },
};

/**
 * Multiple du seuil au-delà duquel une catégorie part même si elle a déjà eu
 * un email depuis moins de 6 h (relecture de sécurité 8c-1, N3).
 *
 * Pourquoi : sans cela, un attaquant pourrait déclencher exprès une
 * catégorie (20 refus sur des items inconnus) pour occuper le créneau de
 * 6 h, puis lancer la vraie attaque sans qu'aucun email ne parte. Le passage
 * étant horaire, ce rappel envoie au plus un email par heure. Certaines
 * catégories ont un seuil fort fixé à la main (`STRONG_OVERSHOOT_THRESHOLDS`).
 */
export const STRONG_OVERSHOOT_FACTOR = 5;

/**
 * Seuils de dépassement fort fixés à la main, quand « 5 fois le seuil » serait
 * inatteignable ou trop tardif (relecture de sécurité du lot C, N2).
 *
 * Pourquoi pour `egress` : un compte ne peut pas dépasser son quota de 1 Gio
 * (5 × 512 Mio ne serait jamais atteint), et 5 Gio au total, c'est déjà toute
 * la sortie du mois. Sans ces valeurs, un attaquant qui occupe le créneau de
 * 6 h avec un seul compte à 512 Mio ferait ensuite sortir plusieurs gibioctets
 * sans nouvel email. Un compte au quota (1 Gio) ou 2 Gio au total relancent
 * donc l'alerte à chaque passage horaire. Un compte peut atteindre 1 Gio pile
 * (le quota permet de l'atteindre, pas de le dépasser) : le seuil fort par
 * compte reste atteignable.
 *
 * Les catégories absentes de cette table gardent `STRONG_OVERSHOOT_FACTOR`
 * fois leur seuil (voir `strongThreshold`).
 */
export const STRONG_OVERSHOOT_THRESHOLDS: Readonly<
  Partial<Record<SecurityAlertCategory, Readonly<Partial<Record<keyof SecuritySignals, number>>>>>
> = {
  egress: { deliveredBytes24h: 2048 * MEBIBYTE, maxAccountDeliveredBytes24h: 1024 * MEBIBYTE },
};

/**
 * Seuil de dépassement fort d'un signal : la valeur fixée à la main si elle
 * existe, sinon `STRONG_OVERSHOOT_FACTOR` fois le seuil.
 *
 * @param category - Catégorie du signal.
 * @param signal - Signal, champ de `SecuritySignals`.
 * @param threshold - Seuil ordinaire du signal (`SECURITY_ALERT_THRESHOLDS`).
 * @returns Le seuil de dépassement fort, dans la même unité que le signal
 *   (nombre d'événements, ou octets pour `egress`).
 * @example
 * ```ts
 * strongThreshold('access_refused', 'accessRefused', 20); // 100 (5 × 20)
 * strongThreshold('egress', 'maxAccountDeliveredBytes24h', 512 * 1024 * 1024); // 1 Gio (fixé)
 * ```
 */
export function strongThreshold(
  category: SecurityAlertCategory,
  signal: keyof SecuritySignals,
  threshold: number,
): number {
  return STRONG_OVERSHOOT_THRESHOLDS[category]?.[signal] ?? threshold * STRONG_OVERSHOOT_FACTOR;
}

/** Code du journal technique de chaque catégorie. */
const CATEGORY_EVENTS: Readonly<Record<SecurityAlertCategory, TechnicalEvent>> = {
  sign_in: 'security_alert_sign_in',
  downloads: 'security_alert_downloads',
  access_refused: 'security_alert_access_refused',
  egress: 'security_alert_egress',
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
 * @param signals - Nombres de la dernière heure (24 h pour le volume livré).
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
 * Catégories en dépassement fort : au moins un signal à son seuil fort
 * (`strongThreshold` : valeur fixée à la main, sinon
 * `STRONG_OVERSHOOT_FACTOR` fois le seuil).
 *
 * @param signals - Nombres de la dernière heure (24 h pour le volume livré).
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
        signals[signal as keyof SecuritySignals] >=
        strongThreshold(category, signal as keyof SecuritySignals, threshold),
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
