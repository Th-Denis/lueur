/**
 * Cas d'usage des sauvegardes de clés par passkey (ADR 0032) : enregistrer,
 * lister et retirer les passkeys d'un compte (PR 2), et remettre l'enveloppe
 * d'une passkey à un nouvel appareil (PR 3).
 *
 * Le navigateur crée la passkey, obtient sa sortie PRF et chiffre lui-même
 * les clés privées (`LueurCrypto.createPasskeyKeyBackup`) : le serveur ne
 * reçoit que l'identifiant de la passkey, l'enveloppe chiffrée et la clé
 * publique de signature du jeu de clés chiffré (règle 1). À la restauration,
 * il ne reçoit que l'identifiant de la passkey utilisée.
 *
 * Contrôles des écritures, dans l'ordre : session (et MFA), compteur par IP
 * (`passkey_backup_change`), appareil vérifié et jeu de clés actif décidés
 * par la base (`register_passkey_backup`, etc.), compteur par compte tenu
 * par la base. Un email d'alerte sans contenu suit chaque ajout ET chaque
 * retrait effectifs (relecture 0032, N3) ; pour le retrait, c'est la base
 * qui dit si CET appel a supprimé une ligne (migration 20261211090000).
 *
 * La remise suit exactement la remise par phrase (`key_backup_delivery`
 * par IP, compteur par compte commun tenu en base, email « nouvel
 * appareil ») : une passkey n'ouvre pas un second budget de remises.
 */
import { AttemptLimiterError } from '../../../server/security/attempt-limiter';
import type { RequestContext } from '../../auth/application/ports';
import {
  authorizeKeyOperation,
  notifyAccountHolder,
  requireKeySession,
  type CommonRefusal,
} from './authorization';
import type { KeyDependencies } from './ports';

/** Une passkey enregistrée, telle que l'écran de gestion l'affiche. */
export interface PasskeyBackupSummary {
  /** Identifiant de la passkey (base64url). */
  readonly credentialId: string;
  /** Date d'enregistrement (ISO 8601). */
  readonly createdAt: string;
  /** Dernière remise de son enveloppe, ou `null`. */
  readonly lastUsedAt: string | null;
  /** L'enveloppe chiffre le jeu de clés actif (sinon : à réenregistrer). */
  readonly forActiveKeySet: boolean;
}

/** Résultat fermé d'une écriture de la base. */
export type PasskeyWriteResult =
  | 'ok'
  /** Déjà 5 passkeys (HINT `lueur_passkey_backup_limit`). */
  | 'limit_reached'
  /** Trop de changements pour ce compte (24 h). */
  | 'throttled'
  /** Le jeu de clés chiffré n'est plus le jeu actif (40001). */
  | 'stale_keys'
  /** Session inconnue ou appareil non vérifié (42501). */
  | 'forbidden'
  /** Panne. */
  | 'failed';

/** Accès aux sauvegardes par passkey (RPC service_role). */
export interface PasskeyBackupStore {
  /**
   * Jeu de clés actif du compte : identifiant et clé publique de signature.
   *
   * @returns Le jeu, `null` s'il n'y en a pas, ou `'failed'`.
   */
  activeKeySet(
    userId: string,
  ): Promise<{ readonly id: string; readonly signingPublicKey: Uint8Array } | null | 'failed'>;
  /** Enregistre (ou remplace) l'enveloppe d'une passkey. */
  register(
    userId: string,
    sessionId: string,
    credentialId: string,
    envelope: Uint8Array,
    userKeyId: string,
  ): Promise<PasskeyWriteResult>;
  /**
   * Retire une passkey. `removed` : une ligne a été retirée ; `absent` :
   * rien à retirer (idempotent, sans email).
   */
  remove(
    userId: string,
    sessionId: string,
    credentialId: string,
  ): Promise<'removed' | 'absent' | 'throttled' | 'forbidden' | 'failed'>;
  /**
   * Remet l'enveloppe d'une passkey à l'appareil de la session (mêmes règles
   * que la remise par phrase ; P0002 et passkey inconnue : `not_found`).
   */
  deliver(
    userId: string,
    sessionId: string,
    credentialId: string,
  ): Promise<
    | { readonly status: 'delivered'; readonly envelope: Uint8Array }
    | { readonly status: 'not_found' | 'limit_reached' | 'failed' }
  >;
  /** Liste les passkeys du compte (jamais les enveloppes). */
  list(
    userId: string,
    sessionId: string,
  ): Promise<readonly PasskeyBackupSummary[] | 'forbidden' | 'failed'>;
}

/** Dépendances : celles des clés, plus le magasin des passkeys. */
export interface PasskeyDependencies extends KeyDependencies {
  readonly passkeys: PasskeyBackupStore;
}

/** Enveloppe et contexte envoyés par le navigateur (déjà validés par Zod). */
export interface PasskeyBackupInput {
  /** Identifiant de la passkey (base64url). */
  readonly credentialId: string;
  /** Enveloppe chiffrée (169 octets). */
  readonly envelope: Uint8Array;
  /** Clé publique de signature du jeu de clés chiffré. */
  readonly signingPublicKey: Uint8Array;
}

/** Issue de l'enregistrement. */
export type RegisterPasskeyOutcome =
  | { readonly outcome: 'registered' }
  /** Les clés chiffrées par le navigateur ne sont pas celles du compte. */
  | { readonly outcome: 'stale_keys' }
  | { readonly outcome: 'limit_reached' }
  | { readonly outcome: 'not_verified' }
  | CommonRefusal;

/**
 * Compare deux clés publiques (données publiques : comparaison simple).
 *
 * @param a - Première clé.
 * @param b - Seconde clé.
 * @returns `true` si les octets sont identiques.
 */
function samePublicKey(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

/**
 * Enregistre la sauvegarde par passkey chiffrée par le navigateur.
 *
 * @param dependencies - Dépendances.
 * @param context - IP de la requête (compteur par IP).
 * @param input - Identifiant, enveloppe et clé publique de signature.
 * @returns L'issue, fermée.
 */
export async function registerPasskeyBackup(
  dependencies: PasskeyDependencies,
  context: RequestContext,
  input: PasskeyBackupInput,
): Promise<RegisterPasskeyOutcome> {
  try {
    const authorization = await authorizeKeyOperation(
      dependencies,
      context,
      'passkey_backup_change',
    );
    if (!('session' in authorization)) {
      return authorization;
    }
    const { session } = authorization;
    const active = await dependencies.passkeys.activeKeySet(session.userId);
    if (active === 'failed') {
      return { outcome: 'unavailable' };
    }
    // Le navigateur a chiffré SON jeu de clés : il doit être le jeu actif du
    // compte, sinon l'enveloppe ne servirait à rien (ou à d'anciennes clés).
    if (active === null || !samePublicKey(active.signingPublicKey, input.signingPublicKey)) {
      return { outcome: 'stale_keys' };
    }
    const result = await dependencies.passkeys.register(
      session.userId,
      session.sessionId,
      input.credentialId,
      input.envelope,
      active.id,
    );
    switch (result) {
      case 'ok':
        // Après la base : seuls les ajouts acceptés (et comptés) alertent.
        await notifyAccountHolder(dependencies, session.userId, 'passkey_added');
        return { outcome: 'registered' };
      case 'limit_reached':
        return { outcome: 'limit_reached' };
      case 'throttled':
        return { outcome: 'throttled' };
      case 'stale_keys':
        return { outcome: 'stale_keys' };
      case 'forbidden':
        return { outcome: 'not_verified' };
      case 'failed':
        return { outcome: 'unavailable' };
    }
  } catch (error) {
    if (error instanceof AttemptLimiterError) {
      return { outcome: 'unavailable' };
    }
    throw error;
  }
}

/** Issue du retrait. */
export type RemovePasskeyOutcome =
  { readonly outcome: 'removed' } | { readonly outcome: 'not_verified' } | CommonRefusal;

/**
 * Retire une passkey du compte (idempotent).
 *
 * @param dependencies - Dépendances.
 * @param context - IP de la requête.
 * @param credentialId - Identifiant de la passkey (déjà validé).
 * @returns L'issue, fermée (`removed` aussi si elle n'existait pas).
 */
export async function removePasskeyBackup(
  dependencies: PasskeyDependencies,
  context: RequestContext,
  credentialId: string,
): Promise<RemovePasskeyOutcome> {
  try {
    const authorization = await authorizeKeyOperation(
      dependencies,
      context,
      'passkey_backup_change',
    );
    if (!('session' in authorization)) {
      return authorization;
    }
    const { session } = authorization;
    const result = await dependencies.passkeys.remove(
      session.userId,
      session.sessionId,
      credentialId,
    );
    switch (result) {
      case 'removed':
        // Un retrait peut priver le compte d'un moyen de récupération : le
        // titulaire est prévenu (relecture 0032, N3).
        await notifyAccountHolder(dependencies, session.userId, 'passkey_removed');
        return { outcome: 'removed' };
      case 'absent':
        return { outcome: 'removed' };
      case 'throttled':
        return { outcome: 'throttled' };
      case 'forbidden':
        return { outcome: 'not_verified' };
      case 'failed':
        return { outcome: 'unavailable' };
    }
  } catch (error) {
    if (error instanceof AttemptLimiterError) {
      return { outcome: 'unavailable' };
    }
    throw error;
  }
}

/** Issue de la liste. */
export type ListPasskeysOutcome =
  | { readonly outcome: 'listed'; readonly passkeys: readonly PasskeyBackupSummary[] }
  | { readonly outcome: 'not_verified' }
  | Exclude<CommonRefusal, { outcome: 'throttled' }>;

/**
 * Liste les passkeys du compte (sans compteur : lecture seule).
 *
 * @param dependencies - Dépendances.
 * @returns La liste, ou le refus.
 */
export async function listPasskeyBackups(
  dependencies: PasskeyDependencies,
): Promise<ListPasskeysOutcome> {
  const signedIn = await requireKeySession(dependencies);
  if (!('session' in signedIn)) {
    return signedIn;
  }
  const result = await dependencies.passkeys.list(
    signedIn.session.userId,
    signedIn.session.sessionId,
  );
  if (result === 'forbidden') {
    return { outcome: 'not_verified' };
  }
  if (result === 'failed') {
    return { outcome: 'unavailable' };
  }
  return { outcome: 'listed', passkeys: result };
}

/** Enveloppe remise à un nouvel appareil, avec les clés publiques attendues. */
export interface DeliveredPasskeyBackup {
  /** Enveloppe chiffrée (169 octets). */
  readonly envelope: Uint8Array;
  /** Clé publique de signature du jeu actif (contrôle après déchiffrement). */
  readonly signingPublicKey: Uint8Array;
  /** Clé publique de chiffrement du jeu actif (même contrôle). */
  readonly encryptionPublicKey: Uint8Array;
}

/** Issue de la remise par passkey. */
export type DeliverPasskeyOutcome =
  | { readonly outcome: 'delivered'; readonly backup: DeliveredPasskeyBackup }
  /** Aucune clé publiée : rien à restaurer. */
  | { readonly outcome: 'no_keys' }
  /** Pas de sauvegarde pour cette passkey (absente, périmée, autre compte). */
  | { readonly outcome: 'no_backup' }
  /** Appareil déjà vérifié : il a déjà les clés. */
  | { readonly outcome: 'already_verified' }
  | CommonRefusal;

/**
 * Remet l'enveloppe de la passkey utilisée à l'appareil de la session
 * (nouvel appareil), sur le modèle exact de la remise par phrase
 * (`deliverKeyBackupToDevice`) : même compteur par IP, même compteur par
 * compte (commun, tenu en base), même email au titulaire, avant de rendre
 * l'enveloppe.
 *
 * Les clés publiques du jeu actif sont rendues avec l'enveloppe : le
 * navigateur vérifie que les clés déchiffrées sont bien celles-là avant de
 * les enregistrer (relecture 0032, N4).
 *
 * @param dependencies - Dépendances.
 * @param context - IP de la requête.
 * @param credentialId - Passkey réellement utilisée (déjà validée).
 * @returns L'issue, fermée. `no_backup` est identique pour une passkey
 *   inconnue et pour celle d'un autre compte (aucune énumération).
 * @throws Toute erreur imprévue autre qu'une panne du compteur par IP
 *   (`AttemptLimiterError`, traduite en `unavailable`) est propagée.
 */
export async function deliverPasskeyBackupToDevice(
  dependencies: PasskeyDependencies,
  context: RequestContext,
  credentialId: string,
): Promise<DeliverPasskeyOutcome> {
  try {
    const authorization = await authorizeKeyOperation(dependencies, context, 'key_backup_delivery');
    if (!('session' in authorization)) {
      return authorization;
    }
    const { session } = authorization;
    const status = await dependencies.keys.getStatus(session);
    if (status === null) {
      return { outcome: 'unavailable' };
    }
    if (status.activeSigningPublicKey === null || status.activeEncryptionPublicKey === null) {
      return { outcome: 'no_keys' };
    }
    if (status.deviceVerified) {
      return { outcome: 'already_verified' };
    }
    const delivery = await dependencies.passkeys.deliver(
      session.userId,
      session.sessionId,
      credentialId,
    );
    switch (delivery.status) {
      case 'delivered':
        // Même choix que la phrase (relecture 3c-2, N1) : email après la
        // base, avant de rendre l'enveloppe.
        await notifyAccountHolder(dependencies, session.userId, 'key_backup_delivered');
        return {
          outcome: 'delivered',
          backup: {
            envelope: delivery.envelope,
            signingPublicKey: status.activeSigningPublicKey,
            encryptionPublicKey: status.activeEncryptionPublicKey,
          },
        };
      case 'not_found':
        return { outcome: 'no_backup' };
      case 'limit_reached':
        return { outcome: 'throttled' };
      case 'failed':
        return { outcome: 'unavailable' };
    }
  } catch (error) {
    if (error instanceof AttemptLimiterError) {
      return { outcome: 'unavailable' };
    }
    throw error;
  }
}
