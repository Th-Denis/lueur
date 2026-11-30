/**
 * Doublures des ports de la gestion des contacts (étapes 4b et 4c), pour les tests
 * unitaires des cas d'usage (jamais importées par le code livré) : aucun
 * réseau, aucune base, aucun appel à Supabase Auth.
 *
 * Chaque appel est consigné dans le journal commun aux doublures de
 * l'authentification (`calls`), pour vérifier l'ORDRE des contrôles (compteur
 * par IP avant la base) et l'absence d'appel après un refus.
 *
 * Depuis l'étape 8b-1 (ADR 0023, D2), les contacts n'ont plus de port de
 * tâches après la réponse : l'email de synthèse des invitations part du
 * planificateur des notifications. Les tests vérifient donc, par le journal
 * commun, qu'aucune adresse n'est lue et qu'aucun email ne part.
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
  ContactDependencies,
  ContactDirectory,
  ContactOverview,
  ContactWriter,
  ContactWriteResult,
  InvitationSendResult,
} from './ports';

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
}

/**
 * Crée les doublures, réglées sur le cas nominal (compte sans MFA, session
 * `aal1`, base qui accepte, invitation traitée).
 *
 * @returns Doublures, réglages et journal.
 */
export function createContactDoubles(): ContactDoubles {
  const auth = createAuthDoubles();
  const { calls } = auth;
  const settings: ContactSettings = {
    overview: OVERVIEW,
    sendResult: { outcome: 'processed' },
    sendThrows: null,
    acceptResult: 'done',
    declineResult: 'done',
    removeResult: 'done',
    verifyResult: 'done',
  };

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

  return {
    auth,
    dependencies: { auth: auth.dependencies, directory, writer },
    settings,
    calls,
    directory,
    writer,
  };
}
