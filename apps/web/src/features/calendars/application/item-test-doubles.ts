/**
 * Doublures des ports des photos d'un calendrier (étape 5c-2, ADR 0017), pour
 * les tests unitaires des cas d'usage (jamais importées par le code livré) :
 * aucun réseau, aucune base, aucun stockage.
 *
 * Chaque appel est consigné dans le journal commun aux doublures de
 * l'authentification (`calls`), pour vérifier l'ORDRE des contrôles (compteur
 * par IP avant la lecture de l'item et avant chaque écriture) et l'absence
 * d'appel après un refus.
 *
 * Places d'envoi (N2) : `acquire` et la fonction rendue notent `slots.acquire`
 * et `slots.release` ; `heldSlots` dit combien de places ne sont pas rendues.
 *
 * Tâches après la réponse : `background.schedule` NE LES EXÉCUTE PAS ; il les
 * range dans `scheduledTasks`, et `runScheduledTasks` les lance (comme
 * `after()` de Next.js, une fois la réponse envoyée).
 */
import { vi } from 'vitest';

import {
  createAuthDoubles,
  type AuthDoubles,
  type Mocked,
} from '../../auth/application/test-doubles';
import type { VerifiedSession } from '../../auth/application/ports';
import type { BackgroundTasks } from './item-ports';
import type { UploadSlots } from '../../../server/security/upload-slots';
import type {
  ItemDependencies,
  ItemDirectory,
  ItemWriter,
  ItemWriteResult,
  MediaObjectAddress,
  MediaStore,
  MediaUploadResult,
  OwnedItem,
  UploadableItem,
} from './item-ports';
import { CALENDAR_ID } from './test-doubles';

/** Item de test (UUID v7). */
export const ITEM_ID = '0190f0f0-0000-7000-8000-0000000000e1';

/** Item lu par défaut : en attente de ses fichiers, révision 1. */
export const PENDING_ITEM: UploadableItem = {
  calendarId: CALENDAR_ID,
  revision: 1,
  status: 'pending',
  mediaType: 'photo',
  photoSize: 1_041,
  thumbnailSize: 141,
};

/**
 * Item de la liste.
 *
 * @param id - Identifiant.
 * @param revealLocal - Date d'ouverture.
 * @returns L'item.
 */
export function ownedItem(id: string, revealLocal: string): OwnedItem {
  return {
    id,
    revision: 1,
    revealLocal,
    mediaType: 'photo',
    status: 'ready',
    photoHash: 'cGhvdG8',
    thumbnailHash: 'bWluaQ',
    ownerGrant: null,
    frozen: false,
  };
}

/** Réglages des doublures propres aux photos. */
export interface ItemSettings {
  /** Liste des items (`null` : panne). */
  list: readonly OwnedItem[] | null;
  /** Item lu (`null` : panne). */
  item: UploadableItem | 'not_found' | null;
  /** Résultat de toute écriture. */
  writeResult: ItemWriteResult;
  /** Résultat d'un dépôt de fichier. */
  uploadResult: MediaUploadResult;
  /** Une place d'envoi est libre (relecture 5c-2, N2). */
  slotAvailable: boolean;
}

/** Doublures assemblées des cas d'usage des photos. */
export interface ItemDoubles {
  readonly auth: AuthDoubles;
  readonly dependencies: ItemDependencies;
  readonly settings: ItemSettings;
  /** Journal commun (partagé avec les doublures de l'authentification). */
  readonly calls: string[];
  readonly directory: Mocked<ItemDirectory>;
  readonly writer: Mocked<ItemWriter>;
  readonly media: Mocked<MediaStore>;
  readonly background: Mocked<BackgroundTasks>;
  readonly uploadSlots: Mocked<UploadSlots>;
  /** Places prises et pas encore rendues. */
  readonly heldSlots: () => number;
  /** Lance les tâches planifiées (après la réponse). */
  readonly runScheduledTasks: () => Promise<void>;
}

/**
 * Crée les doublures, réglées sur le cas nominal (compte sans MFA, session
 * `aal1`, base et stockage qui acceptent).
 *
 * @returns Doublures, réglages et journal.
 */
export function createItemDoubles(): ItemDoubles {
  const auth = createAuthDoubles();
  const { calls } = auth;
  const settings: ItemSettings = {
    list: [],
    item: PENDING_ITEM,
    writeResult: 'done',
    uploadResult: 'stored',
    slotAvailable: true,
  };

  const directory: Mocked<ItemDirectory> = {
    listOwned: vi.fn((_session: VerifiedSession, calendarId: string) => {
      calls.push(`directory.listOwned ${calendarId}`);
      return Promise.resolve(settings.list);
    }),
    readOwned: vi.fn((_session: VerifiedSession, itemId: string) => {
      calls.push(`directory.readOwned ${itemId}`);
      return Promise.resolve(settings.item);
    }),
  };

  const write = (name: string) => {
    calls.push(`writer.${name}`);
    return Promise.resolve(settings.writeResult);
  };
  const writer: Mocked<ItemWriter> = {
    createItem: vi.fn(() => write('createItem')),
    replaceItem: vi.fn(() => write('replaceItem')),
    confirmUpload: vi.fn(() => write('confirmUpload')),
    deleteItem: vi.fn(() => write('deleteItem')),
    addItemKeys: vi.fn(() => write('addItemKeys')),
  };

  const media: Mocked<MediaStore> = {
    upload: vi.fn((address: MediaObjectAddress) => {
      calls.push(
        `media.upload ${address.calendarId}/${address.itemId}/${String(address.revision)}/${address.part}`,
      );
      return Promise.resolve(settings.uploadResult);
    }),
    purge: vi.fn((calendarId: string, itemId: string, keepRevision: number | null) => {
      calls.push(`media.purge ${calendarId}/${itemId} keep=${String(keepRevision)}`);
      return Promise.resolve();
    }),
  };

  const scheduledTasks: (() => Promise<void>)[] = [];
  const background: Mocked<BackgroundTasks> = {
    schedule: vi.fn((task: () => Promise<void>) => {
      calls.push('background.schedule');
      scheduledTasks.push(task);
    }),
  };

  let held = 0;
  const uploadSlots: Mocked<UploadSlots> = {
    acquire: vi.fn((accountId: string) => {
      calls.push(`slots.acquire ${accountId}`);
      if (!settings.slotAvailable) {
        return null;
      }
      held += 1;
      return () => {
        calls.push('slots.release');
        held -= 1;
      };
    }),
  };

  return {
    auth,
    dependencies: { auth: auth.dependencies, directory, writer, media, background, uploadSlots },
    settings,
    calls,
    directory,
    writer,
    media,
    background,
    uploadSlots,
    heldSlots: () => held,
    runScheduledTasks: async () => {
      const tasks = scheduledTasks.splice(0);
      for (const task of tasks) {
        calls.push('background.run');
        await task();
      }
    },
  };
}
