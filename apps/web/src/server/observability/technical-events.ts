/**
 * Journal technique du serveur web : le SEUL point d'écriture vers la sortie
 * du processus (logs de l'hébergeur).
 *
 * Pourquoi un module dédié (règle 5 du CLAUDE.md, et règle ESLint
 * `no-console` du monorepo) : on ne peut écrire qu'un code d'événement tiré
 * d'une liste fermée, sans aucun argument libre. Il est donc impossible d'y
 * faire passer par mégarde un email, un mot de passe, un jeton, une empreinte
 * ou un message d'erreur de la base.
 *
 * Ce journal technique est distinct du journal de sécurité (`audit.audit_log`) :
 * il ne sert qu'à la supervision (pannes de services, configuration, et
 * signaux anonymes à surveiller comme `key_set_conflict`, étape 3c-2). Les
 * événements qui concernent un compte précis sont écrits dans le journal de
 * sécurité, pas ici.
 */

/** Événements techniques connus, sans aucune donnée. */
export type TechnicalEvent =
  /** Le journal de sécurité n'a pas pu être écrit. */
  | 'audit_log_unavailable'
  /** Have I Been Pwned n'a pas répondu à temps ou a répondu en erreur. */
  | 'pwned_passwords_unavailable'
  /** Le compteur de tentatives n'a pas répondu. */
  | 'attempt_limiter_unavailable'
  /** Supabase Auth a renvoyé une erreur inattendue. */
  | 'auth_provider_error'
  /** L'enregistrement du profil ou de l'appareil a échoué. */
  | 'account_setup_failed'
  /** Une réponse d'authentification a dépassé sa durée plancher (anti-énumération). */
  | 'auth_timing_floor_exceeded'
  /** Un email de sécurité n'a pas pu être envoyé (SMTP). */
  | 'security_mail_unavailable'
  /**
   * Une alerte de sécurité n'est pas partie : plafond de son type atteint
   * pour ce compte (étape 8b-1, ADR 0023, D1).
   */
  | 'security_mail_capped'
  /** Le registre des facteurs MFA (codes de secours) n'a pas répondu. */
  | 'mfa_registry_unavailable'
  /** Les clés ou les défis de vérification d'appareil n'ont pas pu être lus ou écrits. */
  | 'key_store_unavailable'
  /** Un appareil a tenté de publier un autre jeu de clés que le jeu actif (3c-2). */
  | 'key_set_conflict'
  /** Les appareils du compte n'ont pas pu être lus ou modifiés (3d). */
  | 'device_store_unavailable'
  /** La suppression du compte a échoué ou a reçu une réponse inattendue (ADR 0049). */
  | 'account_deletion_failed'
  /** La session jetable de la réauthentification n'a pas pu être fermée (3d). */
  | 'reauthentication_session_not_closed'
  /** La base a refusé une session de preuve de réauthentification (3d). */
  | 'reauthentication_proof_refused'
  /** Les contacts ou les invitations n'ont pas pu être lus ou modifiés (4b). */
  | 'contact_store_unavailable'
  /** Les calendriers ou leurs destinataires n'ont pas pu être lus ou modifiés (5c-1). */
  | 'calendar_store_unavailable'
  /** Les photos d'un calendrier n'ont pas pu être lues ou modifiées (5c-2). */
  | 'item_store_unavailable'
  /** Les fichiers chiffrés n'ont pas pu être déposés dans le stockage (5c-2). */
  | 'media_upload_failed'
  /**
   * Les fichiers d'une révision remplacée ou d'un item retiré n'ont pas pu
   * être purgés (5c-2) ; rattrapés par le nettoyage horaire des fichiers
   * orphelins (étape 8a, ADR 0022, D3).
   */
  | 'media_purge_failed'
  /** L'Edge Function de révélation n'a pas répondu comme attendu (étape 6). */
  | 'reveal_function_unavailable'
  /**
   * Le secret d'appel de l'Edge Function de révélation n'est pas configuré
   * (`LUEUR_REVEAL_CALLER_SECRET`, ADR 0052) : possible hors production
   * seulement, la production refuse de démarrer sans lui.
   */
  | 'reveal_caller_secret_missing'
  /**
   * L'Edge Function de révélation a refusé le secret du site (ADR 0052) : les
   * deux valeurs diffèrent, plus aucune photo ne s'ouvre.
   */
  | 'reveal_caller_rejected'
  /** Un fichier chiffré n'a pas pu être téléchargé par son URL signée (étape 6). */
  | 'media_download_failed'
  /** Les notifications dues n'ont pas pu être réservées en base (étape 7b-1). */
  | 'notification_store_unavailable'
  /** Les réactions sur les photos n'ont pas pu être lues ou écrites (ADR 0036). */
  | 'reaction_store_unavailable'
  /** Un email de notification n'a pas pu partir (étape 7b-1). */
  | 'notification_email_failed'
  /** Une notification push n'a pas pu partir (étape 7b-2). */
  | 'notification_push_failed'
  /**
   * Appel refusé d'une route interne (secret absent ou faux, étape 7b-1,
   * relecture N5) : sans en-tête, ni valeur, ni adresse.
   */
  | 'internal_route_refused'
  /** Les purges ou la désignation des fichiers orphelins n'ont pas répondu (étape 8a). */
  | 'maintenance_store_unavailable'
  /** Des fichiers orphelins n'ont pas pu être supprimés du stockage (étape 8a). */
  | 'media_cleanup_failed'
  /** Les signaux de sécurité n'ont pas pu être lus ou réservés en base (8c, ADR 0040). */
  | 'security_signals_unavailable'
  /** Alerte : pic d'échecs ou de blocages de connexion (8c, ADR 0040, D3). */
  | 'security_alert_sign_in'
  /** Alerte : pic de téléchargements (8c, ADR 0040, D3). */
  | 'security_alert_downloads'
  /** Alerte : pic de refus de livraison, notamment avant la date (8c, ADR 0040, D3). */
  | 'security_alert_access_refused'
  /** Alerte : volume livré anormal sur 24 h glissantes, au total ou pour un compte (ADR 0051, D2). */
  | 'security_alert_egress'
  /** L'email d'une alerte réservée n'a pas pu partir (8c, ADR 0040, D4). */
  | 'security_alert_mail_failed'
  /** Jeton bien signé, mais émis pour un autre projet, une autre audience ou un autre rôle. */
  | 'session_token_unexpected'
  /** Exception non interceptée d'une page, d'une action ou d'une route (`instrumentation.ts`). */
  | 'unexpected_server_error'
  /** La configuration du serveur est invalide. */
  | 'server_configuration_invalid';

/** Niveau de gravité d'un événement technique. */
export type TechnicalEventLevel = 'warn' | 'error';

/**
 * Signale un événement technique.
 *
 * @param level - Gravité.
 * @param event - Code de l'événement (aucune donnée associée possible).
 * @example
 * ```ts
 * reportTechnicalEvent('warn', 'pwned_passwords_unavailable');
 * ```
 */
export function reportTechnicalEvent(level: TechnicalEventLevel, event: TechnicalEvent): void {
  // Format JSON d'une ligne, exploitable par la supervision de l'hébergeur.
  const line = JSON.stringify({ level, event, at: new Date().toISOString() });
  // eslint-disable-next-line no-console -- unique point d'écriture, codes fermés sans donnée (règle 5).
  console[level](line);
}
