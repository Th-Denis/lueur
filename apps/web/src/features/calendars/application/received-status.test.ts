/**
 * Tests du cas d'usage « état léger des calendriers reçus » (ADR 0038, D3),
 * avec des doublures (aucun réseau, aucune base).
 *
 * Règles protégées :
 * - session puis étape MFA vérifiées AVANT toute lecture : sans session →
 *   `not_signed_in`, compte MFA resté en `aal1` → `mfa_required`, état MFA
 *   illisible → `unavailable` ; aucune lecture dans ces cas ;
 * - la lecture se fait avec la session VÉRIFIÉE (jamais un autre compte) ;
 * - aucun compteur de tentatives consommé (lecture sous le JWT, comme une
 *   page : choix de l'ADR 0038, D3) ;
 * - issues fermées : l'état tel quel (`done`), base indisponible (`null`) →
 *   `unavailable`.
 *
 * Le contenu de l'état (cases ouvertes pour ce compte seulement, délai
 * borné à l'heure) est décidé par la base (`public.received_status`, pgTAP).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createAuthDoubles,
  KNOWN_FACTOR_ID,
  TEST_SESSION,
  type AuthDoubles,
  type Mocked,
} from '../../auth/application/test-doubles';
import type { ReceivedDirectory, ReceivedStatus } from './received-ports';
import { readReceivedStatus } from './received-status';

/** État nominal renvoyé par la base. */
const STATUS: ReceivedStatus = {
  unseenCalendarIds: ['0190f0f0-0000-7000-8000-0000000000d1'],
  openItemCount: 4,
  readyItemCount: 9,
  nextRevealInSeconds: 30,
};

let auth: AuthDoubles;
let statusResult: ReceivedStatus | null;
let directory: Mocked<ReceivedDirectory>;

beforeEach(() => {
  auth = createAuthDoubles();
  statusResult = STATUS;
  const unexpected = (name: string) =>
    vi.fn(() => {
      auth.calls.push(`received.${name}`);
      return Promise.reject(new Error(`${name} ne doit pas être appelé`));
    });
  directory = {
    listReceived: unexpected('listReceived'),
    readReceived: unexpected('readReceived'),
    listUnseenCalendars: unexpected('listUnseenCalendars'),
    readStatus: vi.fn(() => {
      auth.calls.push('received.readStatus');
      return Promise.resolve(statusResult);
    }),
  };
});

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * Lance le cas d'usage avec les doublures courantes.
 *
 * @returns L'issue.
 */
function run() {
  return readReceivedStatus({ auth: auth.dependencies, received: directory });
}

describe('readReceivedStatus : contrôles de session', () => {
  it('refuse sans session (not_signed_in), sans aucune lecture', async () => {
    // Arrange
    auth.settings.currentSession = null;

    // Act
    const result = await run();

    // Assert
    expect(result).toEqual({ outcome: 'not_signed_in' });
    expect(directory.readStatus).not.toHaveBeenCalled();
  });

  it('refuse un compte MFA resté en aal1 (mfa_required), sans aucune lecture', async () => {
    // Arrange
    auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];

    // Act
    const result = await run();

    // Assert
    expect(result).toEqual({ outcome: 'mfa_required' });
    expect(directory.readStatus).not.toHaveBeenCalled();
  });

  it('refuse (unavailable) si l’état MFA est illisible, sans aucune lecture', async () => {
    // Arrange
    auth.settings.totpFactors = null;

    // Act
    const result = await run();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(directory.readStatus).not.toHaveBeenCalled();
  });

  it('accepte un compte MFA en aal2 et lit avec sa session', async () => {
    // Arrange
    const aal2 = { ...TEST_SESSION, assuranceLevel: 'aal2' as const };
    auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];
    auth.settings.currentSession = aal2;

    // Act
    const result = await run();

    // Assert
    expect(result).toEqual({ outcome: 'done', status: STATUS });
    expect(directory.readStatus).toHaveBeenCalledExactlyOnceWith(aal2);
  });
});

describe('readReceivedStatus : lecture et issues', () => {
  it('lit l’état avec la session vérifiée, après elle, et le rend tel quel', async () => {
    // Act
    const result = await run();

    // Assert
    expect(result).toEqual({ outcome: 'done', status: STATUS });
    expect(directory.readStatus).toHaveBeenCalledExactlyOnceWith(TEST_SESSION);
    expect(auth.calls[0]).toBe('auth.getVerifiedSession');
    expect(auth.calls.at(-1)).toBe('received.readStatus');
  });

  it('ne consomme aucun compteur de tentatives et ne fait aucune autre lecture', async () => {
    // Act
    await run();

    // Assert
    expect(auth.calls.filter((call) => call.startsWith('limiter.'))).toEqual([]);
    expect(auth.calls.filter((call) => call.startsWith('received.'))).toEqual([
      'received.readStatus',
    ]);
  });

  it('transforme une base indisponible (null) en unavailable, sans détail', async () => {
    // Arrange
    statusResult = null;

    // Act + Assert
    await expect(run()).resolves.toStrictEqual({ outcome: 'unavailable' });
  });

  it('laisse remonter une erreur inattendue de la lecture', async () => {
    // Arrange
    directory.readStatus.mockRejectedValue(new TypeError('bogue'));

    // Act + Assert
    await expect(run()).rejects.toBeInstanceOf(TypeError);
  });
});
