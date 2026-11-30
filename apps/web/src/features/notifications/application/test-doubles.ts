/**
 * Doublures des ports des notifications du jour de révélation (étape 7b-1,
 * ADR 0020), pour les tests unitaires des cas d'usage (jamais importées par
 * le code livré) : aucun réseau, aucune base, aucun SMTP.
 *
 * Chaque appel est consigné dans le journal commun aux doublures de
 * l'authentification (`calls`), pour vérifier l'ORDRE des contrôles (compteur
 * par IP avant l'écriture) et l'absence d'appel après un refus.
 */
import { createAuthDoubles, type AuthDoubles } from '../../auth/application/test-doubles';
import type { SecurityMailer, SecurityNotice } from '../../../server/notifications/security-mailer';
import type { DispatchDependencies } from './dispatch';
import type {
  ClaimedNotification,
  NotificationChannel,
  NotificationClaimer,
  NotificationSettings,
  NotificationSettingsStore,
  SettingsWriteResult,
} from './ports';
import type { SettingsDependencies } from './settings';

/** Réglages des doublures des préférences, modifiables par chaque test. */
export interface SettingsStoreSettings {
  /** Préférences lues (`null` : panne). */
  readResult: NotificationSettings | null;
  /** Résultat de l'écriture. */
  writeResult: SettingsWriteResult;
}

/** Doublures des préférences et journal. */
export interface SettingsDoubles {
  /** Dépendances à passer au cas d'usage. */
  readonly dependencies: SettingsDependencies;
  /** Doublures de l'authentification (session, MFA, compteur). */
  readonly auth: AuthDoubles;
  /** Réglages du faux magasin. */
  readonly store: SettingsStoreSettings;
  /** Préférences reçues par `write`, avec le compte de la session. */
  readonly writes: { userId: string; sessionId: string; settings: NotificationSettings }[];
  /** Journal ordonné commun. */
  readonly calls: string[];
}

/**
 * Crée les doublures des préférences, réglées sur le cas nominal.
 *
 * @returns Doublures, réglages et journal.
 */
export function createSettingsDoubles(): SettingsDoubles {
  const auth = createAuthDoubles();
  const store: SettingsStoreSettings = {
    readResult: { notifyByEmail: true },
    writeResult: 'done',
  };
  const writes: SettingsDoubles['writes'] = [];
  const settings: NotificationSettingsStore = {
    read(session) {
      auth.calls.push(`settings.read ${session.userId}`);
      return Promise.resolve(store.readResult);
    },
    write(session, value) {
      auth.calls.push(`settings.write ${String(value.notifyByEmail)}`);
      writes.push({ userId: session.userId, sessionId: session.sessionId, settings: value });
      return Promise.resolve(store.writeResult);
    },
  };
  return {
    dependencies: { auth: auth.dependencies, settings },
    auth,
    store,
    writes,
    calls: auth.calls,
  };
}

/** Doublures de l'envoi et journal. */
export interface DispatchDoubles {
  /** Dépendances à passer au cas d'usage. */
  readonly dependencies: DispatchDependencies;
  /** Réservations renvoyées (`null` : base en panne). */
  claimed: readonly ClaimedNotification[] | null;
  /**
   * Lots renvoyés l'un après l'autre (prioritaires sur `claimed` tant qu'il
   * en reste) ; épuisés, la réservation renvoie un lot vide.
   */
  batches: (readonly ClaimedNotification[] | null)[] | null;
  /** Horloge factice, en millisecondes. */
  clock: number;
  /** Adresses pour lesquelles le faux SMTP échoue. */
  readonly failingAddresses: Set<string>;
  /**
   * Emails d'invitation réservés (8b-1, ADR 0023, D2 ; `null` : base en
   * panne). Indépendants de `claimed` et `batches`.
   */
  invitationClaimed: readonly ClaimedNotification[] | null;
  /**
   * Lots d'invitations renvoyés l'un après l'autre (prioritaires sur
   * `invitationClaimed` tant qu'il en reste) ; épuisés, lot vide.
   */
  invitationBatches: (readonly ClaimedNotification[] | null)[] | null;
  /** Appels de réservation (canal, ou `invitation`, et limite). */
  readonly claims: { channel: NotificationChannel | 'invitation'; limit: number }[];
  /** Emails « envoyés » (destinataire et événement), y compris ceux qui échouent. */
  readonly sendAttempts: { to: string; notice: SecurityNotice }[];
}

/**
 * Crée les doublures de l'envoi, réglées sur « aucune réservation ».
 *
 * @returns Doublures et journal.
 */
export function createDispatchDoubles(): DispatchDoubles {
  const doubles: Omit<DispatchDoubles, 'dependencies'> & {
    dependencies?: DispatchDependencies;
  } = {
    claimed: [],
    invitationClaimed: [],
    invitationBatches: null,
    batches: null,
    clock: 0,
    failingAddresses: new Set(),
    claims: [],
    sendAttempts: [],
  };
  const claimer: NotificationClaimer = {
    claimDue(channel, limit) {
      doubles.claims.push({ channel, limit });
      if (doubles.batches !== null) {
        // `shift` d'une file vide donne `undefined` : lot vide. Un `null` mis
        // dans la file simule une panne de la base.
        const next = doubles.batches.shift();
        return Promise.resolve(next === undefined ? [] : next);
      }
      return Promise.resolve(doubles.claimed);
    },
    claimDueInvitationEmails(limit) {
      doubles.claims.push({ channel: 'invitation', limit });
      if (doubles.invitationBatches !== null) {
        const next = doubles.invitationBatches.shift();
        return Promise.resolve(next === undefined ? [] : next);
      }
      return Promise.resolve(doubles.invitationClaimed);
    },
  };
  const mailer: SecurityMailer = {
    send(to, notice) {
      doubles.sendAttempts.push({ to, notice });
      return Promise.resolve(!doubles.failingAddresses.has(to));
    },
  };
  doubles.dependencies = { claimer, mailer, now: () => doubles.clock };
  return doubles as DispatchDoubles;
}
