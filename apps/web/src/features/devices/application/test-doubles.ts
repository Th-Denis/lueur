/**
 * Doublures des ports de la gestion des appareils (étape 3d), pour les tests
 * unitaires des cas d'usage (jamais importées par le code livré) : aucun
 * réseau, aucune base, aucun appel à Supabase Auth.
 *
 * Chaque appel est consigné dans le journal commun aux doublures de
 * l'authentification (`calls`), pour vérifier l'ORDRE des contrôles (compteurs
 * avant l'ouverture de la session de preuve, base avant l'email…) et
 * l'absence d'appel après un refus.
 */
import { vi } from 'vitest';

import {
  createAuthDoubles,
  type AuthDoubles,
  type Mocked,
} from '../../auth/application/test-doubles';
import type {
  DeviceDependencies,
  DeviceRegistry,
  DeviceRevocationResult,
  DeviceSummary,
  ProofSessionOpener,
  ProofTotp,
  ReauthenticationRecorder,
  ReauthenticationRecordResult,
} from './ports';

/** Identifiant de la session de preuve ouverte par la fausse connexion. */
export const PROOF_SESSION_ID = '0190f0f0-0000-7000-8000-0000000000bb';
/** Appareil courant (session du JWT). */
export const CURRENT_DEVICE_ID = '0190f0f0-0000-7000-8000-0000000000d1';
/** Autre appareil du compte. */
export const OTHER_DEVICE_ID = '0190f0f0-0000-7000-8000-0000000000d2';

/** Appareils renvoyés par défaut par le faux registre. */
export const ACTIVE_DEVICES: readonly DeviceSummary[] = [
  {
    id: CURRENT_DEVICE_ID,
    name: 'Chrome sur Windows',
    platform: 'web',
    createdAt: new Date('2026-11-30T08:00:00Z'),
    lastSeenAt: new Date('2026-12-01T09:00:00Z'),
    verified: true,
    current: true,
  },
  {
    id: OTHER_DEVICE_ID,
    name: 'Firefox sur Linux',
    platform: 'web',
    createdAt: new Date('2026-11-29T08:00:00Z'),
    lastSeenAt: new Date('2026-11-30T20:00:00Z'),
    verified: true,
    current: false,
  },
];

/** Réglages des doublures propres aux appareils. */
export interface DeviceSettings {
  /** Appareils listés (`null` : panne). */
  devices: readonly DeviceSummary[] | null;
  /** Fuseau du profil (`null` : illisible). */
  timezone: string | null;
  /** Résultat de la révocation. */
  revokeResult: DeviceRevocationResult;
  /** Résultat de l'ouverture de la session de preuve. */
  proofOutcome: 'opened' | 'rejected' | 'unavailable';
  /** Résultat de l'enregistrement de la preuve en base. */
  recordResult: ReauthenticationRecordResult;
}

/** Doublures assemblées des cas d'usage des appareils. */
export interface DeviceDoubles {
  readonly auth: AuthDoubles;
  readonly dependencies: DeviceDependencies;
  readonly settings: DeviceSettings;
  /** Journal commun (partagé avec les doublures de l'authentification). */
  readonly calls: string[];
  readonly devices: Mocked<DeviceRegistry>;
  readonly proofSessions: Mocked<ProofSessionOpener>;
  readonly reauthentications: Mocked<ReauthenticationRecorder>;
  /** Fermeture de la session de preuve (espionnée). */
  readonly discard: ReturnType<typeof vi.fn<() => Promise<void>>>;
}

/**
 * Crée les doublures, réglées sur le cas nominal (compte sans MFA, session
 * `aal1`, base qui accepte).
 *
 * @returns Doublures, réglages et journal.
 */
export function createDeviceDoubles(): DeviceDoubles {
  const auth = createAuthDoubles();
  const { calls } = auth;
  const settings: DeviceSettings = {
    devices: ACTIVE_DEVICES,
    timezone: 'Pacific/Kiritimati',
    revokeResult: 'revoked',
    proofOutcome: 'opened',
    recordResult: 'recorded',
  };
  const discard = vi.fn(() => {
    calls.push('proof.discard');
    return Promise.resolve();
  });
  const devices: Mocked<DeviceRegistry> = {
    listActive: vi.fn(() => {
      calls.push('devices.listActive');
      return Promise.resolve(settings.devices);
    }),
    readTimezone: vi.fn(() => {
      calls.push('devices.readTimezone');
      return Promise.resolve(settings.timezone);
    }),
    revokeOther: vi.fn(() => {
      calls.push('devices.revokeOther');
      return Promise.resolve(settings.revokeResult);
    }),
  };
  const proofSessions: Mocked<ProofSessionOpener> = {
    open: vi.fn((_email: string, _password: string, totp: ProofTotp | null) => {
      calls.push(totp === null ? 'proof.open' : `proof.open totp:${totp.factorId}`);
      if (settings.proofOutcome === 'opened') {
        return Promise.resolve({
          outcome: 'opened' as const,
          proofSessionId: PROOF_SESSION_ID,
          discard,
        });
      }
      return Promise.resolve({ outcome: settings.proofOutcome });
    }),
  };
  const reauthentications: Mocked<ReauthenticationRecorder> = {
    record: vi.fn(() => {
      calls.push('reauthentications.record');
      return Promise.resolve(settings.recordResult);
    }),
  };
  return {
    auth,
    dependencies: { auth: auth.dependencies, devices, proofSessions, reauthentications },
    settings,
    calls,
    devices,
    proofSessions,
    reauthentications,
    discard,
  };
}
