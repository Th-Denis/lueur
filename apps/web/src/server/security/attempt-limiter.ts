/**
 * Limitation des tentatives (verrouillage progressif), adaptateur vers les
 * enveloppes RPC `public.*auth_attempt*` (service_role, migration
 * 20261129135755, décision de Thibaut du 2026-11-29).
 *
 * Rôle : traduire les appels de la couche application en appels RPC, avec des
 * empreintes de 32 octets transmises en hexadécimal `\x…` (format `bytea` de
 * PostgREST) :
 * - `consume` (`public.consume_auth_attempt`) : réserver une tentative AVANT
 *   l'opération limitée, en une seule transaction (refus si le sujet est
 *   verrouillé, sinon comptage). C'est le seul appel à utiliser avant une
 *   opération (relecture de sécurité 3b, B2 ; ADR 0009) ;
 * - `clear` (`public.clear_auth_attempts`) : effacer le compteur d'un
 *   identifiant après un succès ;
 * - les enveloppes `auth_attempt_retry_after` et `record_auth_attempt`
 *   (lecture du verrou et comptage séparés) existent en base mais ne sont
 *   volontairement PAS exposées par ce port : enchaînées avant une opération,
 *   elles laisseraient passer des requêtes parallèles (correctif B2).
 *
 * Pourquoi aucune valeur en clair : la couche application ne transmet que des
 * empreintes calculées par `@lueur/crypto/server` ; ce module ne journalise
 * jamais ces empreintes, ni les erreurs détaillées de la base (règle 5).
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import type { LueurSupabaseClient } from '../supabase/clients';

/** Opération limitée (valeurs de `private.auth_attempt_action` acceptées par les enveloppes). */
export type AttemptAction =
  | 'sign_in'
  | 'sign_up'
  | 'password_reset'
  | 'magic_link'
  | 'mfa_verify'
  | 'pseudo_change'
  | 'key_backup_delivery'
  // Ajout et retrait d'une passkey (ADR 0032), comptés par IP par l'action
  // serveur ; le compteur par compte est tenu par la base.
  | 'passkey_backup_change'
  // Ajout d'un appareil par QR code (ADR 0047), comptés par IP par l'action
  // serveur : ouverture et jonction (`device_transfer`, le compteur par
  // compte est en base), interrogation, dépôt et annulation
  // (`device_transfer_poll`, appelée toutes les 2 s pendant un transfert).
  | 'device_transfer'
  | 'device_transfer_poll'
  // Émission et réponse au défi de vérification de l'appareil (étape 3c-1).
  | 'device_verification'
  // Envoi d'une invitation de contact, compté par IP par l'action serveur
  // (étape 4b, ADR 0013) ; le compteur par compte est tenu par la base.
  | 'contact_invitation'
  // Acceptation, refus d'une invitation ou retrait d'un contact, comptés par
  // IP (relecture de sécurité 4b, N1 ; règle 13).
  | 'contact_change'
  // Écritures des calendriers et de leurs destinataires, comptées par IP
  // (étape 5c-1, ADR 0016, D6) ; les plafonds par compte sont tenus par la base.
  | 'calendar_change'
  // Téléchargements de fichiers chiffrés, comptés par IP par la route web de
  // révélation (étape 6, ADR 0018, D6) ; le compteur par compte est en base.
  | 'item_download'
  // Changement des préférences de notification, compté par IP par l'action
  // serveur (étape 7b-1, ADR 0020, D4).
  | 'notification_settings'
  // Dépôts de fichiers chiffrés, comptés PAR COMPTE par la route d'envoi
  // (étape 8a, ADR 0022, D4) : 800 par 24 h (seuils tenus par la base) ;
  // l'IP reste comptée par `calendar_change`, et d'abord.
  | 'media_upload'
  // Alertes de sécurité par email, comptées par compte ET par type d'alerte
  // (étape 8b-1, ADR 0023, D1) : 5 par 24 h et par type.
  | 'security_email'
  // Marquage des cases vues, compté PAR COMPTE par l'action serveur
  // (ADR 0038, relecture de sécurité N1) : 600 par heure (seuils en base).
  | 'item_view';

/** Nature du sujet compté. */
export type AttemptSubjectKind = 'identifier' | 'ip';

/** Résultat d'une réservation de tentative. */
export interface AttemptConsumption {
  /** La tentative est permise (le sujet n'était pas verrouillé). */
  readonly allowed: boolean;
  /**
   * Fin du verrouillage : en cours (refus) ou déclenché par cette tentative
   * (permise, mais la suivante sera refusée) ; `null` sinon.
   */
  readonly lockedUntil: Date | null;
}

/** Port de la couche application : compteurs de tentatives. */
export interface AttemptLimiter {
  /**
   * Réserve une tentative, de façon ATOMIQUE : refuse si le sujet est
   * verrouillé, sinon la compte. À appeler AVANT l'opération limitée.
   * Pourquoi : lire le verrou puis compter en deux appels laisserait des
   * requêtes parallèles passer toutes le contrôle (relecture de sécurité 3b, B2).
   *
   * @param action - Opération limitée.
   * @param kind - Nature du sujet (identifiant ou IP).
   * @param subjectHash - Empreinte du sujet, 32 octets.
   * @returns La décision et l'éventuelle fin de verrouillage.
   * @throws {AttemptLimiterError} si la base ne répond pas ou refuse l'appel :
   *   l'appelant doit alors refuser l'opération (refus fermé).
   */
  consume(
    action: AttemptAction,
    kind: AttemptSubjectKind,
    subjectHash: Uint8Array,
  ): Promise<AttemptConsumption>;
  /**
   * Efface le compteur d'un identifiant après un succès (jamais un compteur par
   * IP : la base le refuse).
   *
   * @throws {AttemptLimiterError} si la base ne répond pas ou refuse l'appel.
   */
  clear(action: AttemptAction, subjectHash: Uint8Array): Promise<void>;
}

/** Erreur d'infrastructure, sans détail de la base (règle 5). */
export class AttemptLimiterError extends Error {
  public constructor() {
    super('Compteur de tentatives indisponible.');
    this.name = 'AttemptLimiterError';
  }
}

/**
 * Encode une empreinte au format `bytea` hexadécimal attendu par PostgREST.
 *
 * @param bytes - Empreinte de 32 octets.
 * @returns La chaîne `\x` suivie de 64 chiffres hexadécimaux.
 */
export function toPostgresBytea(bytes: Uint8Array): string {
  return `\\x${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * Crée le compteur de tentatives adossé aux enveloppes RPC.
 *
 * @param serviceClient - Client service_role (jamais un client utilisateur :
 *   les enveloppes refusent anon et authenticated).
 * @returns Le port `AttemptLimiter` ; ses méthodes lèvent `AttemptLimiterError`
 *   en cas d'échec de la base.
 * @example
 * ```ts
 * const limiter = createAttemptLimiter(createServiceSupabaseClient());
 * const { allowed } = await limiter.consume('sign_in', 'ip', ipSubjectHash);
 * if (!allowed) {
 *   return { outcome: 'throttled' };
 * }
 * ```
 */
export function createAttemptLimiter(serviceClient: LueurSupabaseClient): AttemptLimiter {
  return {
    async consume(action, kind, subjectHash) {
      const { data, error } = await serviceClient.rpc('consume_auth_attempt', {
        p_action: action,
        p_subject_kind: kind,
        p_subject_hash: toPostgresBytea(subjectHash),
      });
      // PostgREST renvoie la ligne unique de la fonction (`returns table`) dans
      // un tableau. Toute forme inattendue est traitée comme une panne : refus
      // fermé plutôt qu'une tentative permise par erreur.
      const row = (Array.isArray(data) ? data[0] : data) as
        { allowed?: unknown; locked_until?: unknown } | null | undefined;
      if (error !== null || row === null || row === undefined || typeof row.allowed !== 'boolean') {
        throw new AttemptLimiterError();
      }
      return {
        allowed: row.allowed,
        lockedUntil: typeof row.locked_until === 'string' ? new Date(row.locked_until) : null,
      };
    },

    async clear(action, subjectHash) {
      const { error } = await serviceClient.rpc('clear_auth_attempts', {
        p_action: action,
        p_subject_kind: 'identifier',
        p_subject_hash: toPostgresBytea(subjectHash),
      });
      if (error !== null) {
        throw new AttemptLimiterError();
      }
    },
  };
}
