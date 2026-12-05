/**
 * Tests de l'adaptateur Supabase du marquage des cases vues (ADR 0038, D1),
 * avec un faux client `service_role` (aucune base).
 *
 * Règles protégées :
 * - une seule opération : `public.mark_items_seen`, aucune lecture ni
 *   écriture de table directe ;
 * - le compte (`p_user_id`) et la session (`p_session_id`) viennent de la
 *   session VÉRIFIÉE, jamais d'une autre source ; les identifiants sont
 *   transmis tels quels ;
 * - `42501` (session sans appareil vérifié) → `forbidden`, sans événement ;
 *   toute autre erreur → `failed` et code technique fermé ; jamais le
 *   message de la base ni un identifiant dans les journaux (règle 5).
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { VerifiedSession } from '../../auth/application/ports';
import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import { createSupabaseItemViewWriter } from './supabase-item-views';

/** Session de test (la destinataire). */
const SESSION: VerifiedSession = {
  userId: '0190f0f0-0000-7000-8000-0000000000c2',
  sessionId: '0190f0f0-0000-7000-8000-0000000000aa',
  authenticationMethods: [],
  assuranceLevel: 'aal1',
};
/** Items de test. */
const ITEM_ID = '0190f0f0-0000-7000-8000-0000000000e1';
const OTHER_ITEM_ID = '0190f0f0-0000-7000-8000-0000000000e3';

/** Erreur de base factice dont le message ne doit jamais sortir. */
const dbError = (code: string) => ({ code, message: `détail interne ${code} bea@exemple.test` });

/**
 * Faux client : enregistre les appels RPC et toute tentative de lecture de
 * table, et rend le résultat réglé.
 *
 * @param error - Erreur rendue par `mark_items_seen` (`null` : succès).
 * @returns Le client et ses journaux.
 */
function fakeServiceClient(error: { code: string; message: string } | null) {
  const rpcCalls: { name: string; args: unknown }[] = [];
  const tables: string[] = [];
  const client = {
    rpc: (name: string, args: unknown) => {
      rpcCalls.push({ name, args });
      return Promise.resolve({ data: null, error });
    },
    from: (table: string) => {
      tables.push(table);
      throw new Error('aucune table ne doit être touchée');
    },
  } as unknown as LueurSupabaseClient;
  return { client, rpcCalls, tables };
}

let output: MockInstance<typeof console.warn>[];

beforeEach(() => {
  output = [
    vi.spyOn(console, 'log').mockImplementation(() => undefined),
    vi.spyOn(console, 'warn').mockImplementation(() => undefined),
    vi.spyOn(console, 'error').mockImplementation(() => undefined),
  ];
});

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * Tout ce qui a été écrit dans les journaux.
 *
 * @returns Les lignes, concaténées.
 */
function technicalOutput(): string {
  return output.flatMap((spy) => spy.mock.calls.map((call) => String(call[0]))).join('\n');
}

/**
 * Codes techniques écrits pendant le test.
 *
 * @returns Les événements.
 */
function technicalEvents(): string[] {
  return output.flatMap((spy) =>
    spy.mock.calls.map((call) => (JSON.parse(String(call[0])) as { event: string }).event),
  );
}

describe('createSupabaseItemViewWriter.markSeen', () => {
  it('appelle mark_items_seen avec le compte et la session de la session vérifiée, et rien d’autre', async () => {
    // Arrange
    const { client, rpcCalls, tables } = fakeServiceClient(null);

    // Act
    const result = await createSupabaseItemViewWriter(client).markSeen(SESSION, [
      ITEM_ID,
      OTHER_ITEM_ID,
    ]);

    // Assert
    expect(result).toBe('done');
    expect(rpcCalls).toEqual([
      {
        name: 'mark_items_seen',
        args: {
          p_user_id: SESSION.userId,
          p_session_id: SESSION.sessionId,
          p_item_ids: [ITEM_ID, OTHER_ITEM_ID],
        },
      },
    ]);
    expect(tables).toEqual([]);
    expect(technicalOutput()).toBe('');
  });

  it('rend forbidden pour 42501 (appareil non vérifié), sans journal', async () => {
    // Arrange
    const { client } = fakeServiceClient(dbError('42501'));

    // Act + Assert
    await expect(createSupabaseItemViewWriter(client).markSeen(SESSION, [ITEM_ID])).resolves.toBe(
      'forbidden',
    );
    expect(technicalOutput()).toBe('');
  });

  it.each(['22023', 'XX000', 'PGRST301', '42883'])(
    'rend failed pour %s, avec un code technique fermé et sans message de la base',
    async (code) => {
      // Arrange
      const { client } = fakeServiceClient(dbError(code));

      // Act
      const result = await createSupabaseItemViewWriter(client).markSeen(SESSION, [ITEM_ID]);

      // Assert
      expect(result).toBe('failed');
      expect(technicalEvents()).toEqual(['calendar_store_unavailable']);
      expect(technicalOutput()).not.toContain('détail interne');
      expect(technicalOutput()).not.toContain('bea@exemple.test');
      expect(technicalOutput()).not.toContain(ITEM_ID);
      expect(technicalOutput()).not.toContain(SESSION.userId);
    },
  );
});
