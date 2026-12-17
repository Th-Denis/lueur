/**
 * Doublure du magasin des transferts entre appareils (ADR 0047, PR B),
 * partagée par les tests des cas d'usage : aucune base, aucun réseau.
 *
 * Chaque appel est consigné dans le journal commun aux doublures de
 * l'authentification et des clés (`calls`), pour vérifier l'ORDRE des
 * contrôles et l'absence d'appel à la base après un refus.
 *
 * Pourquoi un fichier à part plutôt que `test-doubles.ts` : ce dernier est
 * importé par tous les tests des clés ; le magasin des transferts n'intéresse
 * que les tests de `device-transfers.ts`.
 */
import { vi } from 'vitest';

import type { Mocked } from '../../auth/application/test-doubles';
import type { DeviceTransferDependencies, DeviceTransferStore } from './device-transfers';
import { SIGNING_KEY, type KeyDoubles } from './test-doubles';

/** Identifiant du jeu de clés actif, tel que lu en base. */
export const ACTIVE_KEY_ID = '0190f0f0-0000-7000-8000-0000000000c1';
/** Transfert de test (UUID v7). */
export const TRANSFER_ID = '0190f0f0-0000-7000-8000-0000000000d1';
/** Échéance renvoyée par la fausse base. */
export const EXPIRES_AT = '2026-12-17T10:05:00.000Z';
/** Clé publique éphémère de la cible (nouvel appareil). */
export const TARGET_PUBLIC_KEY = new Uint8Array(32).fill(0x21);
/** Clé publique éphémère de la source (appareil vérifié). */
export const SOURCE_PUBLIC_KEY = new Uint8Array(32).fill(0x22);
/** Enveloppe chiffrée (169 octets). */
export const ENVELOPE = new Uint8Array(169).fill(0x23);

/** Réglages de la fausse base des transferts (cas nominal par défaut). */
export interface TransferSettings {
  activeKeySet: Awaited<ReturnType<DeviceTransferStore['activeKeySet']>>;
  startResult: Awaited<ReturnType<DeviceTransferStore['start']>>;
  joinResult: Awaited<ReturnType<DeviceTransferStore['join']>>;
  pollResult: Awaited<ReturnType<DeviceTransferStore['poll']>>;
  sealResult: Awaited<ReturnType<DeviceTransferStore['seal']>>;
  deliverResult: Awaited<ReturnType<DeviceTransferStore['deliver']>>;
  cancelResult: Awaited<ReturnType<DeviceTransferStore['cancel']>>;
}

/** Doublure assemblée. */
export interface TransferDoubles {
  readonly settings: TransferSettings;
  readonly transfers: Mocked<DeviceTransferStore>;
  readonly dependencies: DeviceTransferDependencies;
}

/**
 * Crée la doublure du magasin, branchée sur le journal des doublures des clés.
 *
 * @param keyDoubles - Doublures des clés (journal commun, autres ports).
 * @returns Réglages, magasin espionné et dépendances complètes.
 */
export function createTransferDoubles(keyDoubles: KeyDoubles): TransferDoubles {
  const { calls } = keyDoubles;
  const settings: TransferSettings = {
    activeKeySet: { id: ACTIVE_KEY_ID, signingPublicKey: SIGNING_KEY },
    startResult: { status: 'started', transferId: TRANSFER_ID, expiresAt: EXPIRES_AT },
    joinResult: {
      status: 'joined',
      deviceName: 'Firefox sur Linux',
      devicePlatform: 'web',
      deviceCreatedAt: '2026-12-17T09:59:00.000Z',
      expiresAt: EXPIRES_AT,
    },
    pollResult: { status: 'pending', sourcePublicKey: null, sealed: false },
    sealResult: 'sealed',
    deliverResult: { status: 'delivered', envelope: ENVELOPE },
    cancelResult: true,
  };
  /**
   * Méthode espionnée qui consigne son nom puis renvoie le réglage courant.
   *
   * @param name - Nom consigné (`transfers.<name>`).
   * @param read - Lecture du réglage au moment de l'appel.
   * @returns La fonction espionnée.
   */
  function tracked<Result>(name: string, read: () => Result) {
    return vi.fn(() => {
      calls.push(`transfers.${name}`);
      return Promise.resolve(read());
    });
  }
  const transfers: Mocked<DeviceTransferStore> = {
    activeKeySet: tracked('activeKeySet', () => settings.activeKeySet),
    start: tracked('start', () => settings.startResult),
    join: tracked('join', () => settings.joinResult),
    poll: tracked('poll', () => settings.pollResult),
    seal: tracked('seal', () => settings.sealResult),
    deliver: tracked('deliver', () => settings.deliverResult),
    cancel: tracked('cancel', () => settings.cancelResult),
  };
  return {
    settings,
    transfers,
    dependencies: { ...keyDoubles.dependencies, transfers },
  };
}
