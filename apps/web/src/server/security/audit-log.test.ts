/**
 * Tests du journal de sécurité (adaptateur vers `public.record_auth_event`),
 * avec un faux client Supabase.
 *
 * Règles protégées :
 * - le journal ne lève JAMAIS d'exception (un journal indisponible ne doit pas
 *   offrir un déni de service sur la connexion) ;
 * - un échec est signalé par un événement technique anonyme, sans le message
 *   de la base (règle 5) ;
 * - acteur et cible `null` sont transmis tels quels (échec de connexion
 *   anonyme) ; l'empreinte d'IP part au format `bytea` hexadécimal.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { LueurSupabaseClient } from '../supabase/clients';
import { createAuditLog } from './audit-log';

/** Réponse simulée du RPC. */
type RpcResponse = { error: { code: string; message: string } | null } | Error;

/**
 * Faux client service_role qui ne connaît que `rpc`.
 *
 * @param response - Réponse ou exception à produire.
 * @returns Le client et l'espion de `rpc`.
 */
function fakeServiceClient(response: RpcResponse) {
  const rpc = vi.fn<(name: string, args: Record<string, unknown>) => Promise<unknown>>(() =>
    response instanceof Error ? Promise.reject(response) : Promise.resolve(response),
  );
  return { client: { rpc } as unknown as LueurSupabaseClient, rpc };
}

let errorOutput: MockInstance<typeof console.error>;

beforeEach(() => {
  errorOutput = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('createAuditLog', () => {
  it('transmet l’événement, l’acteur, la cible et l’empreinte d’IP en hexadécimal', async () => {
    // Arrange
    const { client, rpc } = fakeServiceClient({ error: null });

    // Act
    await createAuditLog(client).record({
      event: 'sign_in_succeeded',
      actorId: 'acteur',
      targetId: 'cible',
      ipHash: new Uint8Array(32).fill(0xab),
    });

    // Assert
    expect(rpc).toHaveBeenCalledExactlyOnceWith('record_auth_event', {
      p_action: 'sign_in_succeeded',
      p_actor_id: 'acteur',
      p_target_id: 'cible',
      p_ip_hash: `\\x${'ab'.repeat(32)}`,
    });
    expect(errorOutput).not.toHaveBeenCalled();
  });

  it('transmet null pour l’acteur et la cible d’un échec anonyme, et omet une IP absente', async () => {
    // Arrange
    const { client, rpc } = fakeServiceClient({ error: null });

    // Act
    await createAuditLog(client).record({
      event: 'sign_in_failed',
      actorId: null,
      targetId: null,
      ipHash: null,
    });

    // Assert
    expect(rpc).toHaveBeenCalledExactlyOnceWith('record_auth_event', {
      p_action: 'sign_in_failed',
      p_actor_id: null,
      p_target_id: null,
    });
  });

  it('ne lève pas quand la base renvoie une erreur, et la signale sans son message', async () => {
    // Arrange
    const { client } = fakeServiceClient({
      error: { code: '22023', message: 'détail secret de la base' },
    });

    // Act
    const recording = createAuditLog(client).record({
      event: 'sign_out',
      actorId: 'a',
      targetId: 'a',
      ipHash: null,
    });

    // Assert
    await expect(recording).resolves.toBeUndefined();
    expect(errorOutput).toHaveBeenCalledTimes(1);
    const line = String(errorOutput.mock.calls[0]?.[0]);
    expect(JSON.parse(line)).toMatchObject({ event: 'audit_log_unavailable' });
    expect(line).not.toContain('secret');
  });

  it('ne lève pas quand le client lui-même lève (réseau), et le signale sans détail', async () => {
    // Arrange
    const { client } = fakeServiceClient(new Error('connexion refusée vers 10.0.0.1'));

    // Act
    const recording = createAuditLog(client).record({
      event: 'sign_up',
      actorId: null,
      targetId: null,
      ipHash: null,
    });

    // Assert
    await expect(recording).resolves.toBeUndefined();
    const line = String(errorOutput.mock.calls[0]?.[0]);
    expect(JSON.parse(line)).toMatchObject({ event: 'audit_log_unavailable' });
    expect(line).not.toContain('10.0.0.1');
  });
});
