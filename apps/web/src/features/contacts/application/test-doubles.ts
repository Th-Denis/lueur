/**
 * Doublures des ports de la gestion des contacts (étapes 4b et 4c), pour les tests
 * unitaires des cas d'usage (jamais importées par le code livré) : aucun
 * réseau, aucune base, aucun appel à Supabase Auth, aucun `after()` réel.
 *
 * Chaque appel est consigné dans le journal commun aux doublures de
 * l'authentification (`calls`), pour vérifier l'ORDRE des contrôles (compteur
 * par IP avant la base, réponse avant l'email…) et l'absence d'appel après un
 * refus.
 *
 * Tâches après la réponse : `background.schedule` NE LES EXÉCUTE PAS ; il les
 * range dans `scheduledTasks`. Le test les lance lui-même (`runScheduledTasks`)
 * après avoir obtenu la réponse, comme le fait `after()` de Next.js : on
 * vérifie ainsi qu'aucun email ne part pendant la réponse.
 */
import type { InvitationTarget } from '@lueur/core';
import { vi } from 'vitest';

import {
  createAuthDoubles,
  type AuthDoubles,
  type Mocked,
} from '../../auth/application/test-doubles';
import type { VerifiedSession } from '../../auth/application/ports';
import type {
  BackgroundTasks,
  ContactDependencies,
  ContactDirectory,
  ContactOverview,
  ContactWriter,
  ContactWriteResult,
  InvitationSendResult,
} from './ports';

/** Compte à prévenir désigné par la fausse base (invité existant). */
export const NOTIFIED_USER_ID = '0190f0f0-0000-7000-8000-0000000000c2';
/** Invitation reçue. */
export const INVITATION_ID = '0190f0f0-0000-7000-8000-0000000000e1';
/** Compte d'un contact. */
export const CONTACT_USER_ID = '0190f0f0-0000-7000-8000-0000000000c3';

/** Vue d'ensemble renvoyée par défaut (volontairement non triée). */
export const OVERVIEW: ContactOverview = {
  contacts: [
    { userId: CONTACT_USER_ID, pseudo: 'zoe', keys: null, verification: null },
    {
      userId: '0190f0f0-0000-7000-8000-0000000000c4',
      pseudo: 'bea',
      keys: null,
      verification: null,
    },
  ],
  invitations: [
    { id: INVITATION_ID, inviterPseudo: 'marc' },
    { id: '0190f0f0-0000-7000-8000-0000000000e2', inviterPseudo: 'claire' },
  ],
};

/** Réglages des doublures propres aux contacts. */
export interface ContactSettings {
  /** Vue d'ensemble (`null` : panne). */
  overview: ContactOverview | null;
  /** Résultat de l'envoi d'une invitation. */
  sendResult: InvitationSendResult;
  /** Exception levée par l'envoi, s'il y en a une (prioritaire sur `sendResult`). */
  sendThrows: Error | null;
  /** Résultat de l'acceptation. */
  acceptResult: ContactWriteResult;
  /** Résultat du refus. */
  declineResult: ContactWriteResult;
  /** Résultat du retrait. */
  removeResult: ContactWriteResult;
  /** Résultat de l'enregistrement d'une vérification (étape 4c). */
  verifyResult: ContactWriteResult;
  /** Exception levée par la lecture de l'email dans la tâche planifiée. */
  getEmailThrows: Error | null;
}

/** Doublures assemblées des cas d'usage des contacts. */
export interface ContactDoubles {
  readonly auth: AuthDoubles;
  readonly dependencies: ContactDependencies;
  readonly settings: ContactSettings;
  /** Journal commun (partagé avec les doublures de l'authentification). */
  readonly calls: string[];
  readonly directory: Mocked<ContactDirectory>;
  readonly writer: Mocked<ContactWriter>;
  readonly background: Mocked<BackgroundTasks>;
  /** Tâches planifiées, non encore exécutées. */
  readonly scheduledTasks: (() => Promise<void>)[];
  /** Exécute (et vide) les tâches planifiées, comme `after()` après la réponse. */
  readonly runScheduledTasks: () => Promise<void>;
}

/**
 * Crée les doublures, réglées sur le cas nominal (compte sans MFA, session
 * `aal1`, base qui accepte, invitation créée avec email à envoyer).
 *
 * @returns Doublures, réglages et journal.
 */
export function createContactDoubles(): ContactDoubles {
  const auth = createAuthDoubles();
  const { calls } = auth;
  const settings: ContactSettings = {
    overview: OVERVIEW,
    sendResult: { outcome: 'processed', notifyUserId: NOTIFIED_USER_ID },
    sendThrows: null,
    acceptResult: 'done',
    declineResult: 'done',
    removeResult: 'done',
    verifyResult: 'done',
    getEmailThrows: null,
  };

  // La lecture de l'email peut lever dans la tâche planifiée : on enveloppe la
  // doublure de l'authentification sans changer son journal.
  const getEmail = auth.administration.getEmail.getMockImplementation();
  auth.administration.getEmail.mockImplementation((userId: string) => {
    if (settings.getEmailThrows !== null) {
      calls.push('admin.getEmail');
      return Promise.reject(settings.getEmailThrows);
    }
    return getEmail === undefined ? Promise.resolve(null) : getEmail(userId);
  });

  const directory: Mocked<ContactDirectory> = {
    readOverview: vi.fn(() => {
      calls.push('directory.readOverview');
      return Promise.resolve(settings.overview);
    }),
  };

  const writer: Mocked<ContactWriter> = {
    sendInvitation: vi.fn((_session: VerifiedSession, target: InvitationTarget) => {
      calls.push(
        `writer.sendInvitation ${target.kind}:${target.kind === 'email' ? target.email : target.pseudo}`,
      );
      if (settings.sendThrows !== null) {
        return Promise.reject(settings.sendThrows);
      }
      return Promise.resolve(settings.sendResult);
    }),
    acceptInvitation: vi.fn((_session: VerifiedSession, invitationId: string) => {
      calls.push(`writer.acceptInvitation ${invitationId}`);
      return Promise.resolve(settings.acceptResult);
    }),
    declineInvitation: vi.fn((_session: VerifiedSession, invitationId: string) => {
      calls.push(`writer.declineInvitation ${invitationId}`);
      return Promise.resolve(settings.declineResult);
    }),
    removeContact: vi.fn((_session: VerifiedSession, contactId: string) => {
      calls.push(`writer.removeContact ${contactId}`);
      return Promise.resolve(settings.removeResult);
    }),
    verifyContact: vi.fn((_session: VerifiedSession, contactId: string, keyId: string) => {
      calls.push(`writer.verifyContact ${contactId} ${keyId}`);
      return Promise.resolve(settings.verifyResult);
    }),
  };

  const scheduledTasks: (() => Promise<void>)[] = [];
  const background: Mocked<BackgroundTasks> = {
    schedule: vi.fn((task: () => Promise<void>) => {
      calls.push('background.schedule');
      scheduledTasks.push(task);
    }),
  };

  return {
    auth,
    dependencies: { auth: auth.dependencies, directory, writer, background },
    settings,
    calls,
    directory,
    writer,
    background,
    scheduledTasks,
    runScheduledTasks: async () => {
      const tasks = scheduledTasks.splice(0);
      for (const task of tasks) {
        calls.push('background.run');
        await task();
      }
    },
  };
}
