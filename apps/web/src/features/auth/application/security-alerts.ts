/**
 * Point d'envoi unique des alertes de sécurité, avec un plafond par compte et
 * par type d'alerte (étape 8b-1, ADR 0023, D1 ; relecture 3c-2, N1).
 *
 * Pourquoi un point unique : chaque alerte n'était bornée, au mieux, que par
 * le compteur de l'action qui la déclenche ; un tiers qui a le mot de passe
 * pouvait faire envoyer au titulaire une rafale d'emails. Ici, chaque alerte
 * consomme d'abord le compteur `security_email` du couple {compte, type} :
 * 5 par 24 h, verrou de 24 h au-delà (seuils tenus par la base). Exceptions :
 * les alertes de `UNCAPPED_ALERTS` (`key_backup_delivered`, `passkey_added`,
 * `passkey_removed`, `device_transfer_delivered`), dont chaque événement est
 * déjà borné en base (relecture 8b-1, N1), et `account_deleted`, qui ne peut
 * partir qu'une fois par compte (ADR 0049, D3).
 *
 * - Plafond atteint : l'email ne part pas, l'action continue (une alerte ne
 *   bloque jamais une action de sécurité), signalé `security_mail_capped`.
 * - Compteur en panne : l'email part quand même (échec ouvert), signalé
 *   `attempt_limiter_unavailable`. Perdre une alerte coûte plus qu'un email
 *   de trop pendant une panne.
 *
 * L'adresse vient de Supabase Auth (API admin), jamais d'une saisie ; elle
 * n'est ni journalisée ni renvoyée (règle 5). Le texte est fixe (règle 10).
 *
 * Aucun autre module n'appelle le mailer pour une alerte : le test
 * d'architecture `src/security/mail-send-points.test.ts` l'impose (relecture
 * 8b-1, N5). Pourquoi le plafond est ici et pas dans le mailer : le mailer ne
 * connaît que l'adresse ; compter par adresse la transmettrait à la base
 * (règle 5).
 */
import type { SecurityNotice } from '../../../server/notifications/security-mailer';
import { reportTechnicalEvent } from '../../../server/observability/technical-events';
import { AttemptLimiterError } from '../../../server/security/attempt-limiter';
import type { AuthDependencies } from './ports';

/**
 * Alertes de sécurité envoyées par ce module. Les deux emails planifiés
 * (`contact_invitation_received`, `item_opened_today`) en sont exclus : leur
 * réservation en base les borne déjà à un par jour.
 */
export type SecurityAlert = Exclude<
  SecurityNotice,
  'contact_invitation_received' | 'item_opened_today'
>;

/**
 * Alertes jamais plafonnées ici. `key_backup_delivered` (un nouvel appareil
 * reçoit la sauvegarde des clés) est la plus importante, et chaque remise est
 * déjà bornée en base (`deliver_key_backup`, 5 par 24 h) : un second compteur,
 * aux fenêtres décalées, pourrait laisser une remise réelle sans email
 * (relecture 8b-1, N1).
 *
 * Même raisonnement pour l'ajout et le retrait d'une passkey (relecture
 * 0032, B1) : chaque changement est déjà borné en base (10 par 24 h,
 * `passkey_backup_change`), et la section 7 bis promet un email pour CHAQUE
 * ajout ou retrait.
 */
const UNCAPPED_ALERTS: ReadonlySet<SecurityAlert> = new Set([
  'key_backup_delivered',
  'passkey_added',
  'passkey_removed',
  // Remise des clés par QR code (ADR 0047) : comme key_backup_delivered,
  // chaque remise est déjà bornée en base (budget commun de 5 par 24 h).
  'device_transfer_delivered',
  // Suppression du compte (ADR 0049, D3) : un seul envoi possible par compte,
  // et le compteur (clé du compte) n'aurait de toute façon plus de titulaire.
  'account_deleted',
]);

/**
 * Consomme une place du plafond d'alertes du couple {compte, type}.
 *
 * @param dependencies - Compteurs et empreintes.
 * @param userId - Compte prévenu (UUID, sans deux-points : le sujet
 *   `{compte}:{type}` est sans ambiguïté).
 * @param alert - Type d'alerte.
 * @returns `true` si l'alerte peut partir (y compris compteur en panne).
 * @throws Toute erreur autre qu'une panne du compteur, propagée.
 */
async function reserveAlert(
  dependencies: Pick<AuthDependencies, 'limiter' | 'hasher'>,
  userId: string,
  alert: SecurityAlert,
): Promise<boolean> {
  try {
    const consumption = await dependencies.limiter.consume(
      'security_email',
      'identifier',
      dependencies.hasher.hashAttemptSubject('account', `${userId}:${alert}`),
    );
    if (!consumption.allowed) {
      reportTechnicalEvent('warn', 'security_mail_capped');
      return false;
    }
    return true;
  } catch (error) {
    if (error instanceof AttemptLimiterError) {
      // Échec ouvert (ADR 0023, D1) : l'alerte part, la panne est signalée.
      reportTechnicalEvent('error', 'attempt_limiter_unavailable');
      return true;
    }
    throw error;
  }
}

/**
 * Prévient le titulaire d'un compte par une alerte de sécurité plafonnée.
 *
 * @param dependencies - Ports d'authentification (compteur, empreintes,
 *   API admin, mailer).
 * @param userId - Compte à prévenir, tiré de la session vérifiée.
 * @param alert - Type d'alerte (texte fixe).
 * @param knownEmail - Adresse déjà lue dans Supabase Auth par l'appelant
 *   (par exemple avant une déconnexion générale) ; lue ici si absente.
 *   `null` : adresse illisible, rien n'est envoyé.
 * @returns Une promesse résolue une fois l'envoi tenté ou écarté (plafond
 *   atteint, adresse illisible).
 * @throws Une erreur inattendue de l'API admin, ou du compteur hors panne
 *   (`AttemptLimiterError` est absorbée : échec ouvert), propagée ; le
 *   mailer, lui, ne lève jamais.
 * @example
 * ```ts
 * await sendSecurityAlert(dependencies, session.userId, 'device_revoked');
 * ```
 */
export async function sendSecurityAlert(
  dependencies: Pick<AuthDependencies, 'limiter' | 'hasher' | 'administration' | 'mailer'>,
  userId: string,
  alert: SecurityAlert,
  knownEmail?: string | null,
): Promise<void> {
  // Adresse lue AVANT de consommer le plafond : une adresse illisible ne doit
  // pas coûter une place sans rien envoyer (relecture 8b-1, N2).
  const email =
    knownEmail === undefined ? await dependencies.administration.getEmail(userId) : knownEmail;
  if (email === null) {
    // Adresse illisible (API admin en panne) : l'alerte ne part pas, signalé
    // comme une panne d'envoi (relecture 3c-2, N4), sans donnée.
    reportTechnicalEvent('warn', 'security_mail_unavailable');
    return;
  }
  if (!UNCAPPED_ALERTS.has(alert) && !(await reserveAlert(dependencies, userId, alert))) {
    return;
  }
  await dependencies.mailer.send(email, alert);
}
