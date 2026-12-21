/**
 * Tests de l'adaptateur Supabase des signaux de sécurité (étape 8c,
 * ADR 0040), avec un faux client (aucune base).
 *
 * Règles protégées :
 * - lecture (`read_security_signals`, sans paramètre) : exactement une ligne
 *   de huit compteurs entiers positifs ou nuls (six sur la dernière heure,
 *   et deux nombres d'octets bigint sur 24 h depuis l'ADR 0051, lus sans
 *   perte au-delà de 2^31 et 2^32) ; zéro ou deux lignes, ligne
 *   non objet, compteur négatif, flottant, textuel, NaN, null ou absent →
 *   `null` (panne, jamais une alerte calculée sur un nombre faux) ; colonnes
 *   en trop ignorées (elles ne sortent jamais de l'adaptateur) ; erreur ou
 *   exception → `null`, jamais levée ;
 * - réservation (`claim_security_alerts`, `p_categories`) : seules les
 *   catégories demandées, et textuelles, sont rendues ; erreur, réponse non
 *   tableau ou exception → `null`, jamais levée.
 */
import { describe, expect, it, vi } from 'vitest';

import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import {
  createSupabaseSecuritySignalStore,
  parseSecuritySignals,
} from './supabase-security-signals';

/** Ligne complète, telle que renvoyée par la base. */
const ROW = {
  sign_in_failed_count: 1,
  sign_in_throttled_count: 2,
  sign_in_locked_count: 3,
  download_heavy_count: 4,
  download_locked_count: 5,
  access_refused_count: 6,
  // bigint (ADR 0051) : PostgREST les rend en nombres JSON ; valeurs au-delà
  // de 2^31 (et de 2^32) pour prouver qu'aucune borne d'integer ne s'applique.
  delivered_bytes_24h: 4_294_967_297,
  max_account_delivered_bytes_24h: 2_147_483_648,
};

/** Signaux attendus pour `ROW`. */
const SIGNALS = {
  signInFailed: 1,
  signInThrottled: 2,
  signInLocked: 3,
  downloadHeavy: 4,
  downloadLocked: 5,
  accessRefused: 6,
  deliveredBytes24h: 4_294_967_297,
  maxAccountDeliveredBytes24h: 2_147_483_648,
};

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

describe('parseSecuritySignals', () => {
  it('rend les huit signaux d’une ligne complète', () => {
    expect(parseSecuritySignals([ROW])).toEqual(SIGNALS);
  });

  it('accepte des compteurs à zéro', () => {
    // Arrange
    const zeros = Object.fromEntries(Object.keys(ROW).map((column) => [column, 0]));

    // Act + Assert
    expect(parseSecuritySignals([zeros])).toEqual(
      Object.fromEntries(Object.keys(SIGNALS).map((field) => [field, 0])),
    );
  });

  it('ignore les colonnes en trop, qui ne sortent pas de l’adaptateur', () => {
    // Act
    const signals = parseSecuritySignals([{ ...ROW, user_id: 'inattendu', email_hash: 'x' }]);

    // Assert
    expect(signals).toEqual(SIGNALS);
    expect(Object.keys(signals ?? {})).not.toContain('user_id');
  });

  it.each([
    ['zéro ligne', []],
    ['deux lignes', [ROW, ROW]],
    ['une ligne nulle', [null]],
    ['une ligne textuelle', ['1,2,3,4,5,6']],
    ['une ligne nombre', [6]],
    ['une réponse non tableau', ROW],
    ['une réponse nulle', null],
  ])('renvoie null pour %s', (_label, data) => {
    expect(parseSecuritySignals(data)).toBeNull();
  });

  it.each([
    ['négatif', -1],
    ['flottant', 1.5],
    ['textuel', '3'],
    ['NaN', Number.NaN],
    ['infini', Number.POSITIVE_INFINITY],
    ['hors des entiers sûrs', Number.MAX_SAFE_INTEGER + 1],
    ['null', null],
  ])('renvoie null pour un compteur %s', (_label, value) => {
    expect(parseSecuritySignals([{ ...ROW, access_refused_count: value }])).toBeNull();
  });

  it.each([
    ['delivered_bytes_24h', 'négatif', -1],
    ['delivered_bytes_24h', 'non entier', 1_073_741_824.5],
    ['delivered_bytes_24h', 'textuel (bigint sérialisé en texte)', '4294967297'],
    ['delivered_bytes_24h', 'hors des entiers sûrs', Number.MAX_SAFE_INTEGER + 1],
    ['delivered_bytes_24h', 'null', null],
    ['max_account_delivered_bytes_24h', 'négatif', -1],
    ['max_account_delivered_bytes_24h', 'non entier', 536_870_912.25],
    ['max_account_delivered_bytes_24h', 'textuel (bigint sérialisé en texte)', '2147483648'],
    ['max_account_delivered_bytes_24h', 'hors des entiers sûrs', Number.MAX_SAFE_INTEGER + 1],
    ['max_account_delivered_bytes_24h', 'null', null],
  ])('renvoie null si %s est %s (ADR 0051)', (column, _label, value) => {
    // Pourquoi null et pas une valeur bornée : une alerte de volume calculée
    // sur un nombre faux tairait une sortie de données réelle.
    expect(parseSecuritySignals([{ ...ROW, [column]: value }])).toBeNull();
  });

  it('accepte le plus grand entier sûr comme nombre d’octets', () => {
    // Arrange
    const row = { ...ROW, delivered_bytes_24h: Number.MAX_SAFE_INTEGER };

    // Act + Assert
    expect(parseSecuritySignals([row])?.deliveredBytes24h).toBe(Number.MAX_SAFE_INTEGER);
  });

  it.each(Object.keys(ROW))('renvoie null si la colonne %s est absente', (column) => {
    // Arrange
    const row = Object.fromEntries(Object.entries(ROW).filter(([name]) => name !== column));

    // Act + Assert
    expect(parseSecuritySignals([row])).toBeNull();
  });
});

describe('createSupabaseSecuritySignalStore : readSignals', () => {
  it('appelle read_security_signals sans paramètre et rend les signaux', async () => {
    // Arrange
    const { client, rpc } = rpcClient({ data: [ROW], error: null });

    // Act
    const signals = await createSupabaseSecuritySignalStore(client).readSignals();

    // Assert
    expect(signals).toEqual(SIGNALS);
    expect(rpc).toHaveBeenCalledExactlyOnceWith('read_security_signals');
  });

  it('renvoie null pour une erreur de la base, même accompagnée de données', async () => {
    // Arrange
    const { client } = rpcClient({ data: [ROW], error: { message: 'boom', code: 'XX000' } });

    // Act + Assert
    await expect(createSupabaseSecuritySignalStore(client).readSignals()).resolves.toBeNull();
  });

  it('renvoie null pour une forme inattendue', async () => {
    // Arrange
    const { client } = rpcClient({ data: [], error: null });

    // Act + Assert
    await expect(createSupabaseSecuritySignalStore(client).readSignals()).resolves.toBeNull();
  });

  it('renvoie null, sans lever, si le client lève', async () => {
    // Arrange
    const { client } = rpcClient(new Error('réseau'));

    // Act + Assert
    await expect(createSupabaseSecuritySignalStore(client).readSignals()).resolves.toBeNull();
  });
});

describe('createSupabaseSecuritySignalStore : claimAlerts', () => {
  it('appelle claim_security_alerts avec p_categories et rend les catégories réservées', async () => {
    // Arrange
    const { client, rpc } = rpcClient({ data: ['access_refused', 'sign_in'], error: null });

    // Act
    const claimed = await createSupabaseSecuritySignalStore(client).claimAlerts([
      'sign_in',
      'access_refused',
    ]);

    // Assert
    expect(claimed).toEqual(['access_refused', 'sign_in']);
    expect(rpc).toHaveBeenCalledExactlyOnceWith('claim_security_alerts', {
      p_categories: ['sign_in', 'access_refused'],
    });
  });

  it('rend une liste vide quand la base ne réserve rien (alerte de moins de 6 h)', async () => {
    // Arrange
    const { client } = rpcClient({ data: [], error: null });

    // Act + Assert
    await expect(
      createSupabaseSecuritySignalStore(client).claimAlerts(['downloads']),
    ).resolves.toEqual([]);
  });

  it('écarte les catégories non demandées et les valeurs non textuelles', async () => {
    // Arrange
    const { client } = rpcClient({
      data: ['downloads', 'sign_in', 'inconnue', 42, null, { category: 'downloads' }],
      error: null,
    });

    // Act
    const claimed = await createSupabaseSecuritySignalStore(client).claimAlerts(['downloads']);

    // Assert
    expect(claimed).toEqual(['downloads']);
  });

  it.each([
    ['une erreur de la base', { data: ['downloads'], error: { message: 'boom', code: '22023' } }],
    ['une réponse non tableau', { data: 'downloads', error: null }],
    ['une réponse nulle', { data: null, error: null }],
  ])('renvoie null pour %s', async (_label, answer) => {
    // Arrange
    const { client } = rpcClient(answer);

    // Act + Assert
    await expect(
      createSupabaseSecuritySignalStore(client).claimAlerts(['downloads']),
    ).resolves.toBeNull();
  });

  it('renvoie null, sans lever, si le client lève', async () => {
    // Arrange
    const { client } = rpcClient(new Error('réseau'));

    // Act + Assert
    await expect(
      createSupabaseSecuritySignalStore(client).claimAlerts(['downloads']),
    ).resolves.toBeNull();
  });
});
