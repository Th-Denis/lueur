/**
 * Tests de l'adaptateur des compteurs de tentatives (enveloppes RPC
 * service_role), avec un faux client Supabase.
 *
 * Règles protégées :
 * - les empreintes partent au format `bytea` hexadécimal (`\x` + 64 chiffres) ;
 * - toute erreur de la base, ou toute réponse mal formée, devient une
 *   `AttemptLimiterError` SANS détail (règle 5), que les cas d'usage traitent
 *   en refus fermé ;
 * - l'effacement ne vise que le compteur de l'identifiant, jamais l'IP.
 */
import { describe, expect, it, vi } from 'vitest';

import type { LueurSupabaseClient } from '../supabase/clients';
import { AttemptLimiterError, createAttemptLimiter, toPostgresBytea } from './attempt-limiter';

/** Empreinte de test de 32 octets (0x00, 0x01, … 0x1f). */
const SUBJECT = Uint8Array.from({ length: 32 }, (_, index) => index);
/** Son encodage attendu. */
const SUBJECT_HEX = `\\x${Array.from({ length: 32 }, (_, index) => index.toString(16).padStart(2, '0')).join('')}`;

/** Message interne de la base, qui ne doit jamais sortir. */
const INTERNAL = 'détail interne : subject_hash=\\x00…';

/**
 * Faux client service_role.
 *
 * @param response - Réponse du RPC.
 * @returns Le client et l'espion de `rpc`.
 */
function fakeServiceClient(response: { data: unknown; error: { message: string } | null }) {
  const rpc = vi.fn<(name: string, args: Record<string, unknown>) => Promise<unknown>>(() =>
    Promise.resolve(response),
  );
  return { limiter: createAttemptLimiter({ rpc } as unknown as LueurSupabaseClient), rpc };
}

/**
 * Vérifie qu'une promesse échoue par une `AttemptLimiterError` sans détail.
 *
 * @param promise - Appel au compteur.
 */
async function expectOpaqueFailure(promise: Promise<unknown>): Promise<void> {
  const error: unknown = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(AttemptLimiterError);
  expect((error as Error).message).toBe('Compteur de tentatives indisponible.');
  expect((error as Error).message).not.toContain('subject_hash');
  expect((error as Error & { cause?: unknown }).cause).toBeUndefined();
}

describe('toPostgresBytea', () => {
  it('encode 32 octets en « \\x » suivi de 64 chiffres hexadécimaux minuscules', () => {
    // Act
    const encoded = toPostgresBytea(SUBJECT);

    // Assert
    expect(encoded).toBe(SUBJECT_HEX);
    expect(encoded).toMatch(/^\\x[0-9a-f]{64}$/);
  });

  it('garde les zéros de tête de chaque octet', () => {
    expect(toPostgresBytea(Uint8Array.of(0, 1, 0xff))).toBe('\\x0001ff');
  });
});

describe('consume', () => {
  it('appelle consume_auth_attempt avec l’empreinte hexadécimale', async () => {
    // Arrange
    const { limiter, rpc } = fakeServiceClient({
      data: [{ allowed: true, locked_until: null }],
      error: null,
    });

    // Act
    const result = await limiter.consume('sign_in', 'ip', SUBJECT);

    // Assert
    expect(result).toEqual({ allowed: true, lockedUntil: null });
    expect(rpc).toHaveBeenCalledExactlyOnceWith('consume_auth_attempt', {
      p_action: 'sign_in',
      p_subject_kind: 'ip',
      p_subject_hash: SUBJECT_HEX,
    });
  });

  it('lit un refus et la fin du verrouillage (ligne seule ou tableau)', async () => {
    // Arrange
    const lockedUntil = '2026-12-01T09:15:00+00:00';

    // Act
    const fromArray = await fakeServiceClient({
      data: [{ allowed: false, locked_until: lockedUntil }],
      error: null,
    }).limiter.consume('sign_in', 'identifier', SUBJECT);
    const fromRow = await fakeServiceClient({
      data: { allowed: false, locked_until: lockedUntil },
      error: null,
    }).limiter.consume('sign_in', 'identifier', SUBJECT);

    // Assert
    expect(fromArray).toEqual({ allowed: false, lockedUntil: new Date(lockedUntil) });
    expect(fromRow).toEqual(fromArray);
  });

  it.each<[{ data: unknown; error: { message: string } | null }, string]>([
    [{ data: null, error: { message: INTERNAL } }, 'erreur de la base'],
    [{ data: null, error: null }, 'aucune ligne'],
    [{ data: [], error: null }, 'tableau vide'],
    [{ data: [{ allowed: 'true' }], error: null }, 'allowed non booléen'],
    [{ data: [{ locked_until: null }], error: null }, 'allowed absent'],
  ])('lève une erreur opaque (%o : %s), jamais une autorisation par défaut', async (response) => {
    await expectOpaqueFailure(
      fakeServiceClient(response).limiter.consume('sign_in', 'ip', SUBJECT),
    );
  });
});

describe('clear', () => {
  it('n’efface que le compteur de l’identifiant', async () => {
    // Arrange
    const { limiter, rpc } = fakeServiceClient({ data: null, error: null });

    // Act
    await limiter.clear('sign_in', SUBJECT);

    // Assert
    expect(rpc).toHaveBeenCalledExactlyOnceWith('clear_auth_attempts', {
      p_action: 'sign_in',
      p_subject_kind: 'identifier',
      p_subject_hash: SUBJECT_HEX,
    });
  });

  it('lève une erreur opaque si la base refuse', async () => {
    await expectOpaqueFailure(
      fakeServiceClient({ data: null, error: { message: INTERNAL } }).limiter.clear(
        'sign_in',
        SUBJECT,
      ),
    );
  });
});

describe('AttemptLimiterError', () => {
  it('porte un nom et un message fixes', () => {
    // Act
    const error = new AttemptLimiterError();

    // Assert
    expect(error.name).toBe('AttemptLimiterError');
    expect(error.message).toBe('Compteur de tentatives indisponible.');
  });
});
