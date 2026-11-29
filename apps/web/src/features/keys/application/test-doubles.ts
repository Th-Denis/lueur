/**
 * Doublures des ports des clés (étapes 3c-1 et 3c-2), partagées par les tests
 * des cas d'usage : aucun réseau, aucune base, aucune crypto réelle.
 *
 * Chaque appel est consigné dans le journal commun aux doublures de
 * l'authentification (`calls`), pour vérifier l'ORDRE des contrôles.
 */
import { bytesToBase64Url } from '@lueur/core';
import { vi } from 'vitest';

import {
  createAuthDoubles,
  TEST_CONTEXT,
  TEST_SESSION,
  type AuthDoubles,
  type Mocked,
} from '../../auth/application/test-doubles';
import type {
  BackupDeliveryResult,
  ChallengeConsumption,
  ChallengeCrypto,
  DeliveredKeyBackup,
  DeviceVerification,
  KeyDependencies,
  KeyRepository,
  KeyStatus,
  KeyWriteResult,
  SignupResetResult,
} from './ports';

/**
 * Valeur base64url de `length` octets identiques.
 *
 * @param length - Nombre d'octets.
 * @param fill - Valeur de chaque octet.
 * @returns Le texte base64url.
 */
export function encoded(length: number, fill = 7): string {
  return bytesToBase64Url(new Uint8Array(length).fill(fill));
}

/** Clé publique de chiffrement du jeu soumis. */
export const ENCRYPTION_KEY = new Uint8Array(32).fill(1);
/** Clé publique de signature du jeu soumis. */
export const SIGNING_KEY = new Uint8Array(32).fill(2);
/** Une AUTRE clé publique (jeu déjà publié par quelqu'un d'autre ?). */
export const OTHER_KEY = new Uint8Array(32).fill(9);
/** Défi tiré par la fausse fonction crypto. */
export const ISSUED_CHALLENGE = new Uint8Array(32).fill(5);
/** Signature soumise par le navigateur. */
export const SIGNATURE = new Uint8Array(64).fill(6);

/** Formulaire de publication valide (tailles exactes). */
export const VALID_PUBLICATION = {
  encryptionPublicKey: bytesToBase64Url(ENCRYPTION_KEY),
  signingPublicKey: bytesToBase64Url(SIGNING_KEY),
  backupEnvelope: encoded(169, 3),
  kdfParams: {
    algorithm: 'argon2id13',
    opsLimit: 3,
    memLimitBytes: 67_108_864,
    salt: '00112233445566778899aabbccddeeff',
  },
} as const;

/** Réponse au défi valide. */
export const VALID_RESPONSE = {
  challenge: bytesToBase64Url(ISSUED_CHALLENGE),
  signature: bytesToBase64Url(SIGNATURE),
} as const;

/** Appels attendus des contrôles communs, dans l'ordre. */
export const AUTHORIZE_CALLS = [
  'auth.getVerifiedSession',
  'auth.listTotpFactors',
  `limiter.consume device_verification/ip/ip:${TEST_CONTEXT.clientIp}`,
  `limiter.consume device_verification/identifier/account:${TEST_SESSION.userId}`,
] as const;

/** Sauvegarde remise par la fausse base (3c-2). */
export const DELIVERED_BACKUP: DeliveredKeyBackup = {
  envelope: new Uint8Array(169).fill(3),
  kdfParams: {
    algorithm: 'argon2id13',
    opsLimit: 3,
    memLimitBytes: 67_108_864,
    salt: '00112233445566778899aabbccddeeff',
  },
};

/** Réglages des doublures propres aux clés. */
export interface KeySettings {
  /** État renvoyé par `getStatus` (`null` : panne). */
  status: KeyStatus | null;
  insertKeySetResult: KeyWriteResult;
  insertBackupResult: KeyWriteResult;
  issueResult: boolean;
  consumeResult: ChallengeConsumption;
  signatureValid: boolean;
  markResult: boolean;
  /** Existence de la sauvegarde du jeu actif, lue en service_role (`null` : panne). */
  backupExists: boolean | null;
  /** Résultat de la remise de la sauvegarde (3c-2). */
  deliveryResult: BackupDeliveryResult;
  /** Résultat de la réinitialisation d'une inscription abandonnée (3c-2). */
  resetResult: SignupResetResult;
}

/** Doublures assemblées des cas d'usage des clés. */
export interface KeyDoubles {
  readonly auth: AuthDoubles;
  readonly dependencies: KeyDependencies;
  readonly settings: KeySettings;
  /** Journal commun (partagé avec les doublures de l'authentification). */
  readonly calls: string[];
  readonly keys: Mocked<KeyRepository>;
  readonly verification: Mocked<DeviceVerification>;
  readonly challengeCrypto: Mocked<ChallengeCrypto>;
}

/** État « aucune clé publiée, appareil non vérifié ». */
export const NO_KEYS: KeyStatus = {
  activeSigningPublicKey: null,
  activeEncryptionPublicKey: null,
  backupStored: false,
  deviceVerified: false,
};

/**
 * État « jeu publié », par défaut celui que le formulaire soumet.
 *
 * @param override - Champs à remplacer.
 * @returns L'état.
 */
export function publishedStatus(override: Partial<KeyStatus> = {}): KeyStatus {
  return {
    activeSigningPublicKey: SIGNING_KEY,
    activeEncryptionPublicKey: ENCRYPTION_KEY,
    backupStored: false,
    deviceVerified: false,
    ...override,
  };
}

/**
 * Crée les doublures, réglées sur le cas nominal (aucune clé publiée).
 *
 * @returns Doublures, réglages et journal.
 */
export function createKeyDoubles(): KeyDoubles {
  const auth = createAuthDoubles();
  const { calls } = auth;
  const settings: KeySettings = {
    status: NO_KEYS,
    insertKeySetResult: 'written',
    insertBackupResult: 'written',
    issueResult: true,
    consumeResult: 'consumed',
    signatureValid: true,
    markResult: true,
    backupExists: false,
    deliveryResult: { status: 'delivered', backup: DELIVERED_BACKUP },
    resetResult: 'reset',
  };
  const keys: Mocked<KeyRepository> = {
    getStatus: vi.fn(() => {
      calls.push('keys.getStatus');
      return Promise.resolve(settings.status);
    }),
    insertKeySet: vi.fn(() => {
      calls.push('keys.insertKeySet');
      return Promise.resolve(settings.insertKeySetResult);
    }),
    insertBackup: vi.fn(() => {
      calls.push('keys.insertBackup');
      return Promise.resolve(settings.insertBackupResult);
    }),
  };
  const verification: Mocked<DeviceVerification> = {
    issueChallenge: vi.fn(() => {
      calls.push('verification.issueChallenge');
      return Promise.resolve(settings.issueResult);
    }),
    consumeChallenge: vi.fn(() => {
      calls.push('verification.consumeChallenge');
      return Promise.resolve(settings.consumeResult);
    }),
    markDeviceVerified: vi.fn(() => {
      calls.push('verification.markDeviceVerified');
      return Promise.resolve(settings.markResult);
    }),
    activeKeyBackupExists: vi.fn(() => {
      calls.push('verification.activeKeyBackupExists');
      return Promise.resolve(settings.backupExists);
    }),
    deliverKeyBackup: vi.fn(() => {
      calls.push('verification.deliverKeyBackup');
      return Promise.resolve(settings.deliveryResult);
    }),
    resetAbandonedSignup: vi.fn(() => {
      calls.push('verification.resetAbandonedSignup');
      return Promise.resolve(settings.resetResult);
    }),
  };
  const challengeCrypto: Mocked<ChallengeCrypto> = {
    generateDeviceChallenge: vi.fn(() => {
      calls.push('crypto.generateDeviceChallenge');
      return ISSUED_CHALLENGE;
    }),
    verifyDeviceChallenge: vi.fn(() => {
      calls.push('crypto.verifyDeviceChallenge');
      return settings.signatureValid;
    }),
  };
  return {
    auth,
    dependencies: { auth: auth.dependencies, keys, verification, challengeCrypto },
    settings,
    calls,
    keys,
    verification,
    challengeCrypto,
  };
}
