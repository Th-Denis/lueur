/**
 * Tests du compteur par IP des téléchargements de fichiers chiffrés (étape 6,
 * ADR 0018, D6 ; règle 13 « téléchargements »), avec les doublures de
 * l'authentification (aucune base).
 *
 * Règles protégées :
 * - une tentative comptée par appel, sur l'opération `item_download`, sujet
 *   `ip`, avec l'empreinte de l'IP (jamais l'IP en clair) ;
 * - IP verrouillée → `throttled` ;
 * - compteur en panne (`AttemptLimiterError`) → `unavailable`, refus fermé,
 *   signalé par un code technique anonyme ;
 * - toute autre exception n'est pas masquée (bug, pas une panne attendue).
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import {
  createAuthDoubles,
  lockKey,
  TEST_CONTEXT,
  type AuthDoubles,
} from '../../auth/application/test-doubles';
import { consumeIpAttempt } from './download-limit';

/** Sujet IP décodé du contexte de test. */
const IP_SUBJECT = `ip:${TEST_CONTEXT.clientIp}`;

let auth: AuthDoubles;
let consoleError: MockInstance<typeof console.error>;

beforeEach(() => {
  auth = createAuthDoubles();
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('consumeIpAttempt', () => {
  it('compte une tentative item_download sur l’empreinte de l’IP et autorise', async () => {
    const result = await consumeIpAttempt(
      { auth: auth.dependencies },
      TEST_CONTEXT,
      'item_download',
    );

    expect(result).toBe('allowed');
    expect(auth.calls).toEqual([`limiter.consume item_download/ip/${IP_SUBJECT}`]);
  });

  it('refuse une IP verrouillée (throttled)', async () => {
    auth.settings.locked.add(lockKey('item_download', 'ip', IP_SUBJECT));

    await expect(
      consumeIpAttempt({ auth: auth.dependencies }, TEST_CONTEXT, 'item_download'),
    ).resolves.toBe('throttled');
  });

  it('refuse si le compteur est en panne (unavailable), signalé sans détail', async () => {
    auth.settings.limiterFailsOn = 'consume';

    const result = await consumeIpAttempt(
      { auth: auth.dependencies },
      TEST_CONTEXT,
      'item_download',
    );

    expect(result).toBe('unavailable');
    expect(consoleError).toHaveBeenCalledTimes(1);
    const line = String(consoleError.mock.calls[0]?.[0]);
    expect((JSON.parse(line) as { event: string }).event).toBe('attempt_limiter_unavailable');
    // Ni l'IP ni son empreinte dans le journal (règle 5).
    expect(line).not.toContain(TEST_CONTEXT.clientIp);
  });

  it('laisse passer une exception inattendue (bug, pas une panne du compteur)', async () => {
    const bug = new TypeError('bug');
    vi.spyOn(auth.dependencies.limiter, 'consume').mockRejectedValue(bug);

    await expect(
      consumeIpAttempt({ auth: auth.dependencies }, TEST_CONTEXT, 'item_download'),
    ).rejects.toBe(bug);
  });
});
