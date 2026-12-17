/**
 * Cas d'usage de l'ajout d'un appareil par QR code (ADR 0047, PR B).
 *
 * Le serveur n'est qu'un relais : il transmet des clés publiques éphémères
 * et une enveloppe chiffrée qu'il ne peut pas ouvrir (règle 1). Toutes les
 * décisions de sécurité sont prises par la base (fonctions `service_role` de
 * la migration 20261218090000) : appareil cible non vérifié, appareil source
 * vérifié, même compte, transfert non expiré, usage unique, budget commun des
 * remises. Ces cas d'usage ajoutent, dans cet ordre : session vérifiée (et
 * MFA), compteur par IP, puis l'appel à la base, et traduisent ses réponses
 * en issues fermées (aucun message de la base vers le navigateur).
 *
 * Compteurs par IP (règle 13) :
 * - `device_transfer` : ouverture et jonction (le compteur par compte est en
 *   base) ;
 * - `device_transfer_poll` : interrogation (toutes les 2 s), dépôt et
 *   annulation ;
 * - `key_backup_delivery` : relève, comme la phrase et la passkey, avec le
 *   budget commun de 5 remises par 24 h tenu en base.
 *
 * Ordre imposé par la relecture de sécurité de la PR A (B1) : le nouvel
 * appareil n'appelle la relève qu'APRÈS que l'utilisateur a confirmé sur lui
 * que les codes sont identiques. Le serveur ne peut pas le vérifier ;
 * l'interface l'impose et l'e2e le prouve.
 */
import { AttemptLimiterError } from '../../../server/security/attempt-limiter';
import type { RequestContext, VerifiedSession } from '../../auth/application/ports';
import {
  authorizeKeyOperation,
  notifyAccountHolder,
  type CommonRefusal,
  type KeyOperationCounter,
} from './authorization';
import type { KeyDependencies } from './ports';

/** Plateforme d'un appareil, telle que la base l'enregistre. */
export type DevicePlatform = 'web' | 'ios' | 'android';

/** Réponse de la base à l'ouverture d'un transfert. */
export type TransferStartResult =
  | { readonly status: 'started'; readonly transferId: string; readonly expiresAt: string }
  /** Appareil déjà vérifié ou révoqué (42501). */
  | { readonly status: 'forbidden' }
  /** Trop d'ouvertures pour ce compte (23514). */
  | { readonly status: 'throttled' }
  | { readonly status: 'failed' };

/** Réponse de la base à la jonction d'un transfert. */
export type TransferJoinResult =
  | {
      readonly status: 'joined';
      readonly deviceName: string;
      readonly devicePlatform: DevicePlatform;
      readonly deviceCreatedAt: string;
      readonly expiresAt: string;
    }
  /** Appareil appelant non vérifié (42501). */
  | { readonly status: 'forbidden' }
  /** Transfert inconnu, d'un autre compte, expiré, déjà rejoint ou autre clé (P0002). */
  | { readonly status: 'not_found' }
  /** Trop de jonctions pour ce compte (23514). */
  | { readonly status: 'throttled' }
  | { readonly status: 'failed' };

/** Réponse de la base à l'interrogation par le nouvel appareil. */
export type TransferPollResult =
  | {
      readonly status: 'pending';
      /** Clé publique de la source (32 octets), `null` avant la jonction. */
      readonly sourcePublicKey: Uint8Array | null;
      /** L'enveloppe est déposée. */
      readonly sealed: boolean;
    }
  | { readonly status: 'not_found' }
  | { readonly status: 'failed' };

/** Réponse de la base au dépôt de l'enveloppe. */
export type TransferSealResult =
  | 'sealed'
  /** Appareil appelant non vérifié, ou c'est la cible (42501). */
  | 'forbidden'
  | 'not_found'
  /** Le jeu de clés désigné n'est plus le jeu actif (40001). */
  | 'stale_keys'
  | 'failed';

/** Réponse de la base à la relève de l'enveloppe. */
export type TransferDeliverResult =
  | { readonly status: 'delivered'; readonly envelope: Uint8Array }
  | { readonly status: 'not_found' }
  /** Budget commun des remises épuisé (23514). */
  | { readonly status: 'limit_reached' }
  /** Jeu de clés remplacé depuis le dépôt (40001). */
  | { readonly status: 'stale_keys' }
  | { readonly status: 'failed' };

/** Accès aux transferts (fonctions `service_role` de la base). */
export interface DeviceTransferStore {
  /**
   * Jeu de clés actif du compte : identifiant et clé publique de signature.
   *
   * @returns Le jeu, `null` s'il n'y en a pas, ou `'failed'`.
   */
  activeKeySet(
    userId: string,
  ): Promise<{ readonly id: string; readonly signingPublicKey: Uint8Array } | null | 'failed'>;
  /** Ouvre un transfert pour l'appareil de la session (la cible). */
  start(
    userId: string,
    sessionId: string,
    targetPublicKey: Uint8Array,
  ): Promise<TransferStartResult>;
  /** Rejoint un transfert depuis l'appareil vérifié de la session (la source). */
  join(
    userId: string,
    sessionId: string,
    transferId: string,
    targetPublicKey: Uint8Array,
    sourcePublicKey: Uint8Array,
  ): Promise<TransferJoinResult>;
  /** État du transfert, vu par la cible. */
  poll(userId: string, sessionId: string, transferId: string): Promise<TransferPollResult>;
  /** Dépôt de l'enveloppe par la source. */
  seal(
    userId: string,
    sessionId: string,
    transferId: string,
    envelope: Uint8Array,
    userKeyId: string,
  ): Promise<TransferSealResult>;
  /** Relève de l'enveloppe par la cible (comptée, usage unique). */
  deliver(userId: string, sessionId: string, transferId: string): Promise<TransferDeliverResult>;
  /** Annule (supprime) le transfert ; `false` s'il n'y avait rien à annuler. */
  cancel(userId: string, sessionId: string, transferId: string): Promise<boolean | 'failed'>;
}

/** Dépendances des transferts : celles des clés, plus le magasin. */
export interface DeviceTransferDependencies extends KeyDependencies {
  readonly transfers: DeviceTransferStore;
}

/**
 * Exécute un cas d'usage après les contrôles communs, et traduit la panne du
 * compteur en `unavailable` (refus fermé).
 *
 * @param dependencies - Dépendances.
 * @param context - IP de la requête.
 * @param counter - Compteur par IP de l'opération.
 * @param run - Suite, avec la session vérifiée.
 * @returns L'issue de `run`, ou le refus commun.
 * @throws Toute erreur inattendue autre que la panne du compteur.
 */
async function withAuthorization<Outcome>(
  dependencies: DeviceTransferDependencies,
  context: RequestContext,
  counter: KeyOperationCounter,
  run: (session: VerifiedSession) => Promise<Outcome>,
): Promise<Outcome | CommonRefusal> {
  try {
    const authorization = await authorizeKeyOperation(dependencies, context, counter);
    if (!('session' in authorization)) {
      return authorization;
    }
    return await run(authorization.session);
  } catch (error) {
    if (error instanceof AttemptLimiterError) {
      return { outcome: 'unavailable' };
    }
    throw error;
  }
}

/** Issue de l'ouverture. */
export type StartTransferOutcome =
  | { readonly outcome: 'started'; readonly transferId: string; readonly expiresAt: string }
  /** Aucun jeu de clés publié : rien à transférer. */
  | { readonly outcome: 'no_keys' }
  /** Cet appareil est déjà vérifié. */
  | { readonly outcome: 'already_verified' }
  | CommonRefusal;

/**
 * Ouvre un transfert pour le nouvel appareil de la session.
 *
 * @param dependencies - Dépendances.
 * @param context - IP de la requête.
 * @param targetPublicKey - Clé publique éphémère de cet appareil (validée par Zod).
 * @returns L'identifiant et l'échéance du transfert, ou le motif du refus.
 * @throws Toute erreur inattendue d'un port.
 */
export async function startDeviceTransfer(
  dependencies: DeviceTransferDependencies,
  context: RequestContext,
  targetPublicKey: Uint8Array,
): Promise<StartTransferOutcome> {
  return withAuthorization(dependencies, context, 'device_transfer', async (session) => {
    const status = await dependencies.keys.getStatus(session);
    if (status === null) {
      return { outcome: 'unavailable' };
    }
    if (status.activeSigningPublicKey === null) {
      return { outcome: 'no_keys' };
    }
    if (status.deviceVerified) {
      return { outcome: 'already_verified' };
    }
    const started = await dependencies.transfers.start(
      session.userId,
      session.sessionId,
      targetPublicKey,
    );
    switch (started.status) {
      case 'started':
        return {
          outcome: 'started',
          transferId: started.transferId,
          expiresAt: started.expiresAt,
        };
      case 'forbidden':
        // Vérifié entre-temps, ou appareil révoqué : la page relira l'état.
        return { outcome: 'already_verified' };
      case 'throttled':
        return { outcome: 'throttled' };
      case 'failed':
        return { outcome: 'unavailable' };
    }
  });
}

/** Issue de la jonction. */
export type JoinTransferOutcome =
  | {
      readonly outcome: 'joined';
      readonly deviceName: string;
      readonly devicePlatform: DevicePlatform;
      readonly deviceCreatedAt: string;
      readonly expiresAt: string;
    }
  /** QR code périmé, d'un autre compte ou déjà utilisé : indistincts. */
  | { readonly outcome: 'not_found' }
  /** Cet appareil n'est pas vérifié : il ne peut pas transmettre de clés. */
  | { readonly outcome: 'not_verified' }
  | CommonRefusal;

/**
 * Rejoint, depuis un appareil vérifié, le transfert lu dans un QR code.
 *
 * @param dependencies - Dépendances.
 * @param context - IP de la requête.
 * @param input - Transfert, clé de la cible (du QR code) et clé de la source.
 * @returns Le nom et la date d'ajout de l'appareil à ajouter (à montrer
 *   avant toute confirmation), ou le motif du refus.
 * @throws Toute erreur inattendue d'un port.
 */
export async function joinDeviceTransfer(
  dependencies: DeviceTransferDependencies,
  context: RequestContext,
  input: {
    readonly transferId: string;
    readonly targetPublicKey: Uint8Array;
    readonly sourcePublicKey: Uint8Array;
  },
): Promise<JoinTransferOutcome> {
  return withAuthorization(dependencies, context, 'device_transfer', async (session) => {
    const joined = await dependencies.transfers.join(
      session.userId,
      session.sessionId,
      input.transferId,
      input.targetPublicKey,
      input.sourcePublicKey,
    );
    switch (joined.status) {
      case 'joined':
        return {
          outcome: 'joined',
          deviceName: joined.deviceName,
          devicePlatform: joined.devicePlatform,
          deviceCreatedAt: joined.deviceCreatedAt,
          expiresAt: joined.expiresAt,
        };
      case 'forbidden':
        return { outcome: 'not_verified' };
      case 'not_found':
        return { outcome: 'not_found' };
      case 'throttled':
        return { outcome: 'throttled' };
      case 'failed':
        return { outcome: 'unavailable' };
    }
  });
}

/** Issue de l'interrogation. */
export type PollTransferOutcome =
  | {
      readonly outcome: 'pending';
      readonly sourcePublicKey: Uint8Array | null;
      readonly sealed: boolean;
    }
  /** Transfert expiré, annulé ou inconnu. */
  | { readonly outcome: 'not_found' }
  | CommonRefusal;

/**
 * Lit l'état du transfert depuis le nouvel appareil.
 *
 * @param dependencies - Dépendances.
 * @param context - IP de la requête.
 * @param transferId - Transfert ouvert par cet appareil.
 * @returns La clé de la source (une fois jointe) et l'état du dépôt.
 * @throws Toute erreur inattendue d'un port.
 */
export async function pollDeviceTransfer(
  dependencies: DeviceTransferDependencies,
  context: RequestContext,
  transferId: string,
): Promise<PollTransferOutcome> {
  return withAuthorization(dependencies, context, 'device_transfer_poll', async (session) => {
    const polled = await dependencies.transfers.poll(session.userId, session.sessionId, transferId);
    switch (polled.status) {
      case 'pending':
        return {
          outcome: 'pending',
          sourcePublicKey: polled.sourcePublicKey,
          sealed: polled.sealed,
        };
      case 'not_found':
        return { outcome: 'not_found' };
      case 'failed':
        return { outcome: 'unavailable' };
    }
  });
}

/** Issue du dépôt. */
export type SealTransferOutcome =
  | { readonly outcome: 'sealed' }
  /** Les clés de cet appareil ne sont plus celles du compte. */
  | { readonly outcome: 'stale_keys' }
  | { readonly outcome: 'not_found' }
  | { readonly outcome: 'not_verified' }
  | CommonRefusal;

/**
 * Dépose l'enveloppe chiffrée par l'appareil vérifié, après confirmation des
 * codes par l'utilisateur sur cet appareil.
 *
 * @param dependencies - Dépendances.
 * @param context - IP de la requête.
 * @param input - Transfert, enveloppe et clé publique de signature du jeu chiffré.
 * @returns `sealed`, ou le motif du refus.
 * @throws Toute erreur inattendue d'un port.
 */
export async function sealDeviceTransfer(
  dependencies: DeviceTransferDependencies,
  context: RequestContext,
  input: {
    readonly transferId: string;
    readonly envelope: Uint8Array;
    readonly signingPublicKey: Uint8Array;
  },
): Promise<SealTransferOutcome> {
  return withAuthorization(dependencies, context, 'device_transfer_poll', async (session) => {
    const active = await dependencies.transfers.activeKeySet(session.userId);
    if (active === 'failed') {
      return { outcome: 'unavailable' };
    }
    // L'appareil a chiffré SON jeu de clés : il doit être le jeu actif, que
    // la base revérifie par son identifiant (40001 sinon).
    if (active === null || !samePublicKey(active.signingPublicKey, input.signingPublicKey)) {
      return { outcome: 'stale_keys' };
    }
    const sealed = await dependencies.transfers.seal(
      session.userId,
      session.sessionId,
      input.transferId,
      input.envelope,
      active.id,
    );
    switch (sealed) {
      case 'sealed':
        return { outcome: 'sealed' };
      case 'forbidden':
        return { outcome: 'not_verified' };
      case 'not_found':
        return { outcome: 'not_found' };
      case 'stale_keys':
        return { outcome: 'stale_keys' };
      case 'failed':
        return { outcome: 'unavailable' };
    }
  });
}

/** Issue de la relève. */
export type DeliverTransferOutcome =
  | {
      readonly outcome: 'delivered';
      readonly envelope: Uint8Array;
      /** Clés publiques du jeu actif : contrôle de cohérence après ouverture. */
      readonly signingPublicKey: Uint8Array;
      readonly encryptionPublicKey: Uint8Array;
    }
  | { readonly outcome: 'no_keys' }
  | { readonly outcome: 'already_verified' }
  /** Transfert expiré, annulé, pas encore déposé, source révoquée… */
  | { readonly outcome: 'not_found' }
  /** Les clés du compte ont changé depuis le dépôt : recommencer. */
  | { readonly outcome: 'stale_keys' }
  | CommonRefusal;

/**
 * Relève l'enveloppe déposée pour le nouvel appareil de la session. À
 * n'appeler qu'après confirmation des codes SUR cet appareil (ADR 0047, D2).
 *
 * @param dependencies - Dépendances.
 * @param context - IP de la requête.
 * @param transferId - Transfert ouvert par cet appareil.
 * @returns L'enveloppe et les clés publiques attendues, ou le motif du refus.
 * @throws Toute erreur inattendue d'un port.
 */
export async function deliverDeviceTransfer(
  dependencies: DeviceTransferDependencies,
  context: RequestContext,
  transferId: string,
): Promise<DeliverTransferOutcome> {
  return withAuthorization(dependencies, context, 'key_backup_delivery', async (session) => {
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
    const delivered = await dependencies.transfers.deliver(
      session.userId,
      session.sessionId,
      transferId,
    );
    switch (delivered.status) {
      case 'delivered':
        // Comme la phrase et la passkey : email après la base (remise
        // comptée et journalisée), avant de rendre l'enveloppe.
        await notifyAccountHolder(dependencies, session.userId, 'device_transfer_delivered');
        return {
          outcome: 'delivered',
          envelope: delivered.envelope,
          signingPublicKey: status.activeSigningPublicKey,
          encryptionPublicKey: status.activeEncryptionPublicKey,
        };
      case 'not_found':
        return { outcome: 'not_found' };
      case 'limit_reached':
        return { outcome: 'throttled' };
      case 'stale_keys':
        return { outcome: 'stale_keys' };
      case 'failed':
        return { outcome: 'unavailable' };
    }
  });
}

/** Issue de l'annulation : toujours `cancelled`, qu'il y ait eu un transfert ou non. */
export type CancelTransferOutcome = { readonly outcome: 'cancelled' } | CommonRefusal;

/**
 * Annule un transfert, depuis la cible ou la source (codes différents,
 * abandon). Idempotent et sans énumération : même réponse dans tous les cas.
 *
 * @param dependencies - Dépendances.
 * @param context - IP de la requête.
 * @param transferId - Transfert à annuler.
 * @returns `cancelled`, ou un refus commun.
 * @throws Toute erreur inattendue d'un port.
 */
export async function cancelDeviceTransfer(
  dependencies: DeviceTransferDependencies,
  context: RequestContext,
  transferId: string,
): Promise<CancelTransferOutcome> {
  return withAuthorization(dependencies, context, 'device_transfer_poll', async (session) => {
    const cancelled = await dependencies.transfers.cancel(
      session.userId,
      session.sessionId,
      transferId,
    );
    return cancelled === 'failed' ? { outcome: 'unavailable' } : { outcome: 'cancelled' };
  });
}

/**
 * Compare deux clés publiques octet par octet (données publiques : aucune
 * exigence de temps constant).
 *
 * @param a - Première clé.
 * @param b - Seconde clé.
 * @returns `true` si elles sont identiques.
 */
function samePublicKey(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}
