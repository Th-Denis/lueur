/**
 * Email d'alerte à l'adresse d'exploitation (étape 8c, ADR 0040, D4).
 *
 * Destinataire : `LUEUR_OPS_ALERT_EMAIL`, l'adresse de l'équipe qui exploite
 * Lueur, jamais celle d'un utilisateur. Contenu : les catégories déclenchées,
 * leurs nombres et la fenêtre (« dernière heure », ou 24 heures pour la
 * sortie de données, ADR 0051). Rien d'autre : ni compte,
 * ni email, ni adresse IP, ni empreinte, ni lien (règles 5 et 10). La base ne
 * fournit d'ailleurs que des nombres (D1).
 *
 * Même transport SMTP que les emails de sécurité (TLS exigé, certificat
 * vérifié, délais courts, nodemailer muet) ; un échec ne lève pas et n'est
 * signalé que par un code anonyme, par l'appelant.
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import type { Transporter } from 'nodemailer';

import type { OpsAlertMailer, SecuritySignals } from '../../features/maintenance/application/ports';
import type { SecurityAlertCategory } from '../../features/maintenance/application/security-alerts';
import { createSmtpTransport, type MailerConfiguration } from './security-mailer';

/**
 * Octets en mébioctets arrondis à l'unité : un nombre lisible, sans autre
 * précision utile pour une alerte (les seuils `egress` sont des multiples de
 * 512 Mio, ADR 0051).
 *
 * @param bytes - Nombre d'octets.
 * @returns Par exemple « 1 024 Mio ».
 */
function formatMebibytes(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024)).toLocaleString('fr-FR')} Mio`;
}

/** Libellé et lignes chiffrées de chaque catégorie (textes fixes). */
const CATEGORY_LINES: Readonly<
  Record<SecurityAlertCategory, { title: string; lines: (signals: SecuritySignals) => string[] }>
> = {
  sign_in: {
    title: 'Connexions',
    lines: (signals) => [
      `Échecs de connexion : ${String(signals.signInFailed)}`,
      `Connexions bloquées par le compteur : ${String(signals.signInThrottled)}`,
      `Compteurs de connexion verrouillés : ${String(signals.signInLocked)}`,
    ],
  },
  downloads: {
    title: 'Téléchargements',
    lines: (signals) => [
      `Comptes à 1 000 téléchargements ou plus sur 24 h : ${String(signals.downloadHeavy)}`,
      `Compteurs de téléchargement verrouillés : ${String(signals.downloadLocked)}`,
    ],
  },
  access_refused: {
    title: 'Refus d’accès',
    lines: (signals) => [
      `Refus de livraison (case pas encore ouverte, autre compte, photo inconnue) : ${String(signals.accessRefused)}`,
    ],
  },
  egress: {
    title: 'Sortie de données',
    lines: (signals) => [
      `Volume livré à tous les comptes sur 24 h : ${formatMebibytes(signals.deliveredBytes24h)}`,
      `Plus gros volume livré à un seul compte sur 24 h : ${formatMebibytes(signals.maxAccountDeliveredBytes24h)}`,
    ],
  },
};

/**
 * Compose l'email d'alerte.
 *
 * @param categories - Catégories à signaler (réservées, ou en dépassement
 *   fort), dans l'ordre d'affichage.
 * @param signals - Nombres de la dernière heure (24 h pour le volume livré).
 * @returns Sujet et texte brut. Pourquoi pas de HTML : un email d'exploitation
 *   n'a pas besoin de mise en forme, et le texte seul ne peut rien injecter.
 * @example
 * ```ts
 * const { subject, text } = composeOpsAlertEmail(['downloads'], signals);
 * ```
 */
export function composeOpsAlertEmail(
  categories: readonly SecurityAlertCategory[],
  signals: SecuritySignals,
): { subject: string; text: string } {
  const sections = categories.map((category) => {
    const { title, lines } = CATEGORY_LINES[category];
    return [title, ...lines(signals).map((line) => `- ${line}`)].join('\n');
  });
  return {
    subject: `Lueur : alerte d’exploitation (${categories
      .map((category) => CATEGORY_LINES[category].title.toLowerCase())
      .join(', ')})`,
    text: [
      'Comportement anormal détecté sur la dernière heure, ou sur 24 heures pour la sortie de données (ADR 0040, ADR 0051).',
      ...sections,
      'Aucune donnée de compte n’est jointe. Suivre la procédure d’incident (docs/securite/incident.md) pour enquêter dans le journal de sécurité.',
      'Prochaine alerte de la même catégorie : pas avant 6 heures, sauf dépassement fort (5 fois le seuil ; pour la sortie de données, 2 Gio au total ou un compte à son quota de 1 Gio), signalé à chaque passage horaire.',
    ].join('\n\n'),
  };
}

/** Configuration utile : SMTP, expéditeur et adresse d'exploitation. */
export type OpsAlertMailerConfiguration = MailerConfiguration & {
  /** Adresse d'exploitation (validée par la configuration du serveur). */
  readonly LUEUR_OPS_ALERT_EMAIL: string;
};

/**
 * Crée l'envoi des alertes d'exploitation.
 *
 * @param configuration - SMTP, expéditeur et adresse d'exploitation.
 * @param transport - Transport SMTP (remplaçable dans les tests).
 * @returns Le port `OpsAlertMailer`.
 * @example
 * ```ts
 * const mailer = createOpsAlertMailer({ ...environment, LUEUR_OPS_ALERT_EMAIL: address });
 * ```
 */
export function createOpsAlertMailer(
  configuration: OpsAlertMailerConfiguration,
  transport: Pick<Transporter, 'sendMail'> = createSmtpTransport(configuration),
): OpsAlertMailer {
  return {
    async send(categories, signals) {
      const { subject, text } = composeOpsAlertEmail(categories, signals);
      try {
        await transport.sendMail({
          from: { name: 'Lueur', address: configuration.LUEUR_MAIL_FROM },
          to: configuration.LUEUR_OPS_ALERT_EMAIL,
          subject,
          text,
        });
        return true;
      } catch {
        // Aucun détail ici : l'appelant signale l'échec par un code anonyme.
        return false;
      }
    },
  };
}
