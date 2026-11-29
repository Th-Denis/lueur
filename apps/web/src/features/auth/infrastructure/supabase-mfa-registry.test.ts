/**
 * Tests de l'adaptateur du registre MFA (enveloppes RPC service_role) avec un
 * faux client : aucune base.
 *
 * Règles protégées :
 * - seules des empreintes traversent l'adaptateur, au format bytea de
 *   PostgREST (`\x` suivi de l'hexadécimal) ;
 * - `consume_mfa_recovery_code` : NULL = code inconnu ou déjà servi
 *   (`not_found`), et non une panne ;
 * - toute valeur inattendue de la base (non UUID, non tableau, non nombre)
 *   est traitée comme une panne : refus fermé ;
 * - aucune erreur de la base relayée ni journalisée (règle 5) : seul le code
 *   `mfa_registry_unavailable` est émis.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import { createSupabaseMfaRegistry } from './supabase-mfa-registry';

/** Compte et facteur de test. */
const USER_ID = '0190f0f0-0000-7000-8000-000000000001';
const FACTOR_ID = '0190f0f0-0000-7000-8000-0000000000f1';

/** Erreur de base dont le message ne doit jamais sortir. */
const DB_ERROR = { code: 'P0001', message: 'détail interne de la base' };

/** Réponse simulée d'un appel RPC. */
interface RpcResult {
  readonly data: unknown;
  readonly error: { code: string; message: string } | null;
}

/**
 * Faux client service_role : `rpc` renvoie le résultat réglé.
 *
 * @param result - Réponse de la base.
 * @returns Le registre et l'espion de `rpc`.
 */
function fakeRegistry(result: RpcResult) {
  const rpc = vi.fn<(name: string, args: Record<string, unknown>) => Promise<RpcResult>>(() =>
    Promise.resolve(result),
  );
  const registry = createSupabaseMfaRegistry({ rpc } as unknown as LueurSupabaseClient);
  return { registry, rpc };
}

let errorOutput: MockInstance<typeof console.error>;

/**
 * Événements techniques émis, relus.
 *
 * @returns Les codes d'événement.
 */
function technicalEvents(): string[] {
  return errorOutput.mock.calls.map((call) => {
    const line = String(call[0]);
    expect(line).not.toContain('détail interne');
    return (JSON.parse(line) as { event: string }).event;
  });
}

beforeEach(() => {
  errorOutput = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('registerEnrollment', () => {
  it('transmet le compte, le facteur et les empreintes au format bytea \\x', async () => {
    // Arrange
    const { registry, rpc } = fakeRegistry({ data: null, error: null });

    // Act
    const registered = await registry.registerEnrollment(USER_ID, FACTOR_ID, [
      new Uint8Array([0x00, 0x0f, 0xff]),
      new Uint8Array([0xab]),
    ]);

    // Assert
    expect(registered).toBe(true);
    expect(rpc).toHaveBeenCalledExactlyOnceWith('register_mfa_enrollment', {
      p_user_id: USER_ID,
      p_factor_id: FACTOR_ID,
      p_code_hashes: ['\\x000fff', '\\xab'],
    });
    expect(technicalEvents()).toEqual([]);
  });

  it('renvoie false et signale une panne sans détail quand la base refuse', async () => {
    // Arrange
    const { registry } = fakeRegistry({ data: null, error: DB_ERROR });

    // Act
    const registered = await registry.registerEnrollment(USER_ID, FACTOR_ID, []);

    // Assert
    expect(registered).toBe(false);
    expect(technicalEvents()).toEqual(['mfa_registry_unavailable']);
  });
});

describe('consumeRecoveryCode', () => {
  it('transmet l’empreinte au format bytea et renvoie le facteur protégé, en minuscules', async () => {
    // Arrange
    const { registry, rpc } = fakeRegistry({ data: FACTOR_ID.toUpperCase(), error: null });

    // Act
    const result = await registry.consumeRecoveryCode(USER_ID, new Uint8Array([0x01, 0x02]));

    // Assert
    expect(result).toEqual({ outcome: 'consumed', factorId: FACTOR_ID });
    expect(rpc).toHaveBeenCalledExactlyOnceWith('consume_mfa_recovery_code', {
      p_user_id: USER_ID,
      p_code_hash: '\\x0102',
    });
  });

  it('traduit NULL (code inconnu ou déjà servi) en not_found, sans signaler de panne', async () => {
    // Arrange
    const { registry } = fakeRegistry({ data: null, error: null });

    // Act + Assert
    expect(await registry.consumeRecoveryCode(USER_ID, new Uint8Array([1]))).toEqual({
      outcome: 'not_found',
    });
    expect(technicalEvents()).toEqual([]);
  });

  it.each<[unknown, string]>([
    ['pas-un-uuid', 'texte non UUID'],
    [42, 'nombre'],
    [[FACTOR_ID], 'tableau'],
    [{ factor_id: FACTOR_ID }, 'objet'],
    ['', 'texte vide'],
    [undefined, 'absent'],
  ])('traite une valeur inattendue (%o : %s) comme une panne', async (data) => {
    // Arrange
    const { registry } = fakeRegistry({ data, error: null });

    // Act + Assert : jamais « consommé » sur une réponse douteuse.
    expect(await registry.consumeRecoveryCode(USER_ID, new Uint8Array([1]))).toEqual({
      outcome: 'failed',
    });
    expect(technicalEvents()).toEqual(['mfa_registry_unavailable']);
  });

  it('traduit une erreur de la base en failed, signalée sans détail', async () => {
    // Arrange
    const { registry } = fakeRegistry({ data: FACTOR_ID, error: DB_ERROR });

    // Act + Assert : l'erreur l'emporte sur une donnée éventuelle.
    expect(await registry.consumeRecoveryCode(USER_ID, new Uint8Array([1]))).toEqual({
      outcome: 'failed',
    });
    expect(technicalEvents()).toEqual(['mfa_registry_unavailable']);
  });
});

describe('unknownVerifiedFactors', () => {
  it('renvoie les facteurs inconnus, en minuscules, pour le compte demandé', async () => {
    // Arrange
    const other = '0190F0F0-0000-7000-8000-0000000000F2';
    const { registry, rpc } = fakeRegistry({ data: [FACTOR_ID, other], error: null });

    // Act
    const ids = await registry.unknownVerifiedFactors(USER_ID);

    // Assert
    expect(ids).toEqual([FACTOR_ID, other.toLowerCase()]);
    expect(rpc).toHaveBeenCalledExactlyOnceWith('unknown_verified_mfa_factors', {
      p_user_id: USER_ID,
    });
  });

  it('renvoie une liste vide quand tous les facteurs sont connus', async () => {
    // Arrange
    const { registry } = fakeRegistry({ data: [], error: null });

    // Act + Assert
    expect(await registry.unknownVerifiedFactors(USER_ID)).toEqual([]);
  });

  it.each<[RpcResult, string]>([
    [{ data: null, error: DB_ERROR }, 'erreur de la base'],
    [{ data: null, error: null }, 'NULL'],
    [{ data: FACTOR_ID, error: null }, 'texte au lieu d’un tableau'],
    [{ data: [FACTOR_ID, 'pas-un-uuid'], error: null }, 'élément non UUID'],
    [{ data: [42], error: null }, 'élément non textuel'],
  ])('renvoie null (refus fermé) pour %o (%s)', async (result) => {
    // Arrange
    const { registry } = fakeRegistry(result);

    // Act + Assert : jamais une liste partielle qui laisserait un facteur inconnu en place.
    expect(await registry.unknownVerifiedFactors(USER_ID)).toBeNull();
    expect(technicalEvents()).toEqual(['mfa_registry_unavailable']);
  });
});

describe('claimTotpCode (anti-rejeu)', () => {
  it('transmet le compte et l’empreinte au format bytea, et renvoie claimed pour true', async () => {
    // Arrange
    const { registry, rpc } = fakeRegistry({ data: true, error: null });

    // Act
    const claim = await registry.claimTotpCode(USER_ID, new Uint8Array([0xde, 0xad, 0x01]));

    // Assert
    expect(claim).toBe('claimed');
    expect(rpc).toHaveBeenCalledExactlyOnceWith('claim_totp_code', {
      p_user_id: USER_ID,
      p_code_hash: '\\xdead01',
    });
    expect(technicalEvents()).toEqual([]);
  });

  it('renvoie replayed pour false (code déjà présenté), sans signaler de panne', async () => {
    // Arrange
    const { registry } = fakeRegistry({ data: false, error: null });

    // Act + Assert
    expect(await registry.claimTotpCode(USER_ID, new Uint8Array([1]))).toBe('replayed');
    expect(technicalEvents()).toEqual([]);
  });

  it.each<[RpcResult, string]>([
    [{ data: null, error: DB_ERROR }, 'erreur de la base'],
    [{ data: true, error: DB_ERROR }, 'true accompagné d’une erreur'],
    [{ data: null, error: null }, 'NULL'],
    [{ data: 'true', error: null }, 'texte'],
    [{ data: 1, error: null }, 'nombre'],
    [{ data: [true], error: null }, 'tableau'],
  ])('renvoie failed, signalé sans détail, pour %o (%s)', async (result) => {
    // Arrange
    const { registry } = fakeRegistry(result);

    // Act + Assert : jamais « claimed » sur une réponse douteuse.
    expect(await registry.claimTotpCode(USER_ID, new Uint8Array([1]))).toBe('failed');
    expect(technicalEvents()).toEqual(['mfa_registry_unavailable']);
  });
});

describe('remainingRecoveryCodes', () => {
  it('renvoie le nombre de codes restants du compte demandé', async () => {
    // Arrange
    const { registry, rpc } = fakeRegistry({ data: 7, error: null });

    // Act + Assert
    expect(await registry.remainingRecoveryCodes(USER_ID)).toBe(7);
    expect(rpc).toHaveBeenCalledExactlyOnceWith('remaining_mfa_recovery_codes', {
      p_user_id: USER_ID,
    });
  });

  it.each<[RpcResult, string]>([
    [{ data: null, error: DB_ERROR }, 'erreur de la base'],
    [{ data: '7', error: null }, 'texte'],
    [{ data: null, error: null }, 'NULL'],
  ])('renvoie null pour %o (%s)', async (result) => {
    // Arrange
    const { registry } = fakeRegistry(result);

    // Act + Assert
    expect(await registry.remainingRecoveryCodes(USER_ID)).toBeNull();
    expect(technicalEvents()).toEqual(['mfa_registry_unavailable']);
  });
});
