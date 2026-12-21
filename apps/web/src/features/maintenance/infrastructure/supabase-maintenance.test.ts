/**
 * Tests des adaptateurs Supabase de la maintenance planifiée (étape 8a,
 * ADR 0022), avec de faux clients (aucune base, aucun stockage).
 *
 * Règles protégées :
 * - purges (`run_maintenance_purges`, sans paramètre) : aucune ligne (verrou
 *   tenu par un autre passage) → 0 ; sinon somme des 11 compteurs (dont
 *   `expired_sessions` depuis l'ADR 0050 et `download_volume_buckets`
 *   depuis l'ADR 0051) ; un compteur absent, négatif, non
 *   entier, non numérique ou NULL → `null` (panne, jamais un total faux ;
 *   NULL est la réponse de la base quand la purge isolée des sessions
 *   échoue) ; erreur, réponse non tableau, exception → `null` ;
 * - orphelins (`list_orphan_media`, `p_limit`) : seuls les noms bien formés
 *   sont rendus ; chemin absolu, `..`, caractère hors ASCII visible (espace,
 *   contrôle, non ASCII), nom vide ou de plus de 1 024 caractères, nom non
 *   textuel : écartés, jamais transmis au stockage ; erreur, réponse non
 *   tableau, exception → `null` ;
 * - suppression : bucket `item-media` SEUL, les noms reçus tels quels ;
 *   rend le nombre d'objets que le stockage dit avoir supprimés (relecture
 *   8a, N5) ; erreur, réponse non tableau ou exception → `null`, jamais
 *   levée ;
 * - un nom écarté par la liste n'atteint jamais `remove`.
 */
import { describe, expect, it, vi } from 'vitest';

import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import {
  createSupabaseMaintenanceStore,
  createSupabaseOrphanMediaRemover,
} from './supabase-maintenance';

/** Ligne de compteurs complète (total : 66). */
const COUNTERS = {
  audit_events: 1,
  auth_attempts: 2,
  released_pseudos: 3,
  contact_invitations: 4,
  contact_invitation_cooldowns: 5,
  calendars: 6,
  pending_items: 7,
  security_signal_counts: 8,
  device_transfers: 9,
  expired_sessions: 10,
  download_volume_buckets: 11,
};

/** Chemin bien formé, de la forme écrite par la base. */
const VALID_NAME =
  '0190f0f0-0000-7000-8000-0000000000d1/0190f0f0-0000-7000-8000-0000000000e1/1/photo';

/**
 * Faux client dont `rpc` renvoie une réponse donnée (ou lève).
 *
 * @param answer - Réponse `{ data, error }`, ou une erreur à lever.
 * @returns Le client et l'espion de `rpc`.
 */
function rpcClient(answer: { data: unknown; error: unknown } | Error) {
  const rpc = vi.fn(() =>
    answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer),
  );
  return { client: { rpc } as unknown as LueurSupabaseClient, rpc };
}

/**
 * Faux client de stockage.
 *
 * @param answer - Réponse de `remove`, ou une erreur à lever.
 * @returns Le client et les espions.
 */
function storageClient(answer: { data: unknown; error: unknown } | Error) {
  const remove = vi.fn<(names: string[]) => Promise<unknown>>(() =>
    answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer),
  );
  const from = vi.fn(() => ({ remove }));
  return { client: { storage: { from } } as unknown as LueurSupabaseClient, from, remove };
}

describe('createSupabaseMaintenanceStore : runPurges', () => {
  it('appelle run_maintenance_purges sans paramètre et additionne les 11 compteurs', async () => {
    // Arrange
    const { client, rpc } = rpcClient({ data: [COUNTERS], error: null });

    // Act
    const total = await createSupabaseMaintenanceStore(client).runPurges();

    // Assert
    expect(total).toBe(66);
    expect(rpc).toHaveBeenCalledExactlyOnceWith('run_maintenance_purges');
  });

  it('renvoie 0 quand la base ne renvoie aucune ligne (un autre passage tient le verrou)', async () => {
    // Arrange
    const { client } = rpcClient({ data: [], error: null });

    // Act + Assert
    await expect(createSupabaseMaintenanceStore(client).runPurges()).resolves.toBe(0);
  });

  it.each(Object.keys(COUNTERS))('renvoie null si le compteur %s est absent', async (column) => {
    // Arrange
    const row = Object.fromEntries(Object.entries(COUNTERS).filter(([name]) => name !== column));
    const { client } = rpcClient({ data: [row], error: null });

    // Act + Assert
    await expect(createSupabaseMaintenanceStore(client).runPurges()).resolves.toBeNull();
  });

  it.each([
    ['négatif', -1],
    ['non entier', 1.5],
    ['en texte', '3'],
    ['null', null],
    ['hors des entiers sûrs', Number.MAX_SAFE_INTEGER + 1],
    ['infini', Number.POSITIVE_INFINITY],
  ])('renvoie null pour un compteur %s', async (_label, value) => {
    // Arrange
    const { client } = rpcClient({ data: [{ ...COUNTERS, calendars: value }], error: null });

    // Act + Assert
    await expect(createSupabaseMaintenanceStore(client).runPurges()).resolves.toBeNull();
  });

  it.each([
    ['négatif', -1],
    ['non entier', 2.5],
    ['null', null],
  ])(
    'renvoie null si le compteur download_volume_buckets est %s (ADR 0051)',
    async (_label, value) => {
      // Arrange : la purge des tranches de volume n'est pas isolée en base ;
      // une valeur inattendue reste une panne, jamais un total faux.
      const { client } = rpcClient({
        data: [{ ...COUNTERS, download_volume_buckets: value }],
        error: null,
      });

      // Act + Assert
      await expect(createSupabaseMaintenanceStore(client).runPurges()).resolves.toBeNull();
    },
  );

  it.each([
    ['une erreur de la base', { data: null, error: { message: 'boom', code: 'XX000' } }],
    ['une réponse non tableau', { data: COUNTERS, error: null }],
    ['une réponse nulle', { data: null, error: null }],
  ])('renvoie null pour %s', async (_label, answer) => {
    // Arrange
    const { client } = rpcClient(answer);

    // Act + Assert
    await expect(createSupabaseMaintenanceStore(client).runPurges()).resolves.toBeNull();
  });

  it('renvoie null, sans lever, si le client lève', async () => {
    // Arrange
    const { client } = rpcClient(new Error('réseau'));

    // Act + Assert
    await expect(createSupabaseMaintenanceStore(client).runPurges()).resolves.toBeNull();
  });
});

describe('createSupabaseMaintenanceStore : listOrphans', () => {
  it('appelle list_orphan_media avec la borne et rend les noms bien formés', async () => {
    // Arrange
    const other = 'garbage.bin';
    const { client, rpc } = rpcClient({
      data: [{ name: VALID_NAME }, { name: other }],
      error: null,
    });

    // Act
    const names = await createSupabaseMaintenanceStore(client).listOrphans(500);

    // Assert
    expect(names).toEqual([VALID_NAME, other]);
    expect(rpc).toHaveBeenCalledExactlyOnceWith('list_orphan_media', { p_limit: 500 });
  });

  it('accepte un nom de 1 024 caractères exactement', async () => {
    // Arrange
    const longest = 'a'.repeat(1024);
    const { client } = rpcClient({ data: [{ name: longest }], error: null });

    // Act + Assert
    await expect(createSupabaseMaintenanceStore(client).listOrphans(500)).resolves.toEqual([
      longest,
    ]);
  });

  it.each([
    ['un chemin absolu', `/${VALID_NAME}`],
    ['une remontée de dossier', 'cal/../autre-bucket/x'],
    ['une remontée finale', 'cal/item/..'],
    ['un nom vide', ''],
    ['un nom de plus de 1 024 caractères', 'a'.repeat(1025)],
    ['une espace', 'cal/item/1/pho to'],
    ['un retour à la ligne', `${VALID_NAME}\n`],
    ['un caractère de contrôle', 'cal/\u0000/photo'],
    ['un caractère non ASCII', 'cal/é/photo'],
    ['un caractère DEL', 'cal/\u007f/photo'],
    ['un nombre', 42],
    ['null', null],
    ['un objet', { path: VALID_NAME }],
  ])('écarte %s, sans écarter les autres noms', async (_label, bad) => {
    // Arrange
    const { client } = rpcClient({
      data: [{ name: bad }, { name: VALID_NAME }, {}],
      error: null,
    });

    // Act
    const names = await createSupabaseMaintenanceStore(client).listOrphans(500);

    // Assert : seul le nom bien formé reste.
    expect(names).toEqual([VALID_NAME]);
  });

  it.each([
    ['une erreur de la base', { data: null, error: { message: 'boom', code: '22023' } }],
    ['une réponse non tableau', { data: { name: VALID_NAME }, error: null }],
    ['une réponse nulle', { data: null, error: null }],
  ])('renvoie null pour %s', async (_label, answer) => {
    // Arrange
    const { client } = rpcClient(answer);

    // Act + Assert
    await expect(createSupabaseMaintenanceStore(client).listOrphans(500)).resolves.toBeNull();
  });

  it('renvoie null, sans lever, si le client lève', async () => {
    // Arrange
    const { client } = rpcClient(new Error('réseau'));

    // Act + Assert
    await expect(createSupabaseMaintenanceStore(client).listOrphans(500)).resolves.toBeNull();
  });
});

describe('createSupabaseOrphanMediaRemover', () => {
  it('supprime les noms reçus dans le bucket item-media seulement, et rend le nombre supprimé', async () => {
    // Arrange : le stockage renvoie un objet par fichier supprimé.
    const names = [VALID_NAME, 'garbage.bin'];
    const { client, from, remove } = storageClient({
      data: names.map((name) => ({ name })),
      error: null,
    });

    // Act
    const removed = await createSupabaseOrphanMediaRemover(client).remove(names);

    // Assert
    expect(removed).toBe(2);
    expect(from).toHaveBeenCalledExactlyOnceWith('item-media');
    expect(remove).toHaveBeenCalledExactlyOnceWith(names);
  });

  it('rend le nombre que le stockage dit avoir supprimé, même inférieur à la demande', async () => {
    // Arrange : réponse sans erreur, un seul objet supprimé sur deux.
    const { client } = storageClient({ data: [{ name: VALID_NAME }], error: null });

    // Act + Assert
    await expect(
      createSupabaseOrphanMediaRemover(client).remove([VALID_NAME, 'garbage.bin']),
    ).resolves.toBe(1);
  });

  it.each([
    ['une erreur', { data: null, error: { message: 'refusé' } }],
    ['une erreur avec des données', { data: [{ name: VALID_NAME }], error: { message: 'refusé' } }],
    ['une réponse non tableau', { data: { name: VALID_NAME }, error: null }],
    ['une réponse nulle', { data: null, error: null }],
  ])('renvoie null si le stockage répond %s', async (_label, answer) => {
    // Arrange
    const { client } = storageClient(answer);

    // Act + Assert
    await expect(createSupabaseOrphanMediaRemover(client).remove([VALID_NAME])).resolves.toBeNull();
  });

  it('renvoie null, sans lever, si le stockage lève', async () => {
    // Arrange
    const { client } = storageClient(new Error('réseau'));

    // Act + Assert
    await expect(createSupabaseOrphanMediaRemover(client).remove([VALID_NAME])).resolves.toBeNull();
  });
});

describe('chaîne complète : un nom mal formé n’atteint jamais le stockage', () => {
  it('ne transmet à remove que les noms bien formés listés par la base', async () => {
    // Arrange : la base renvoie un nom avec `..` et un chemin absolu.
    const rpc = vi.fn(() =>
      Promise.resolve({
        data: [{ name: 'cal/../autre/x' }, { name: `/${VALID_NAME}` }, { name: VALID_NAME }],
        error: null,
      }),
    );
    const remove = vi.fn<(names: string[]) => Promise<unknown>>(() =>
      Promise.resolve({ data: [{ name: VALID_NAME }], error: null }),
    );
    const client = { rpc, storage: { from: () => ({ remove }) } } as unknown as LueurSupabaseClient;
    const store = createSupabaseMaintenanceStore(client);
    const remover = createSupabaseOrphanMediaRemover(client);

    // Act
    const names = await store.listOrphans(500);
    const removed = names === null ? null : await remover.remove(names);

    // Assert
    expect(removed).toBe(1);
    expect(remove).toHaveBeenCalledExactlyOnceWith([VALID_NAME]);
  });
});
