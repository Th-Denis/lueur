/**
 * Tests de `deleteAccountAction` (ADR 0049, D2) : le cas d'usage et la
 * composition sont remplacés par des doublures ; seul le travail propre à
 * l'action est vérifié.
 *
 * Cas couverts :
 * - après `deleted` : tous les cookies de session `__Host-lueur-session*`
 *   (morceaux compris) ET le cookie d'appareil `__Host-lueur-device` sont
 *   expirés, avec les attributs du préfixe `__Host-` ; les autres cookies ne
 *   sont pas touchés ; le cookie d'appareil est expiré même s'il n'est pas
 *   présent dans la requête ;
 * - pour chaque refus (entrée invalide, sans session, MFA, code exigé,
 *   rejet, verrou, appareil non vérifié, panne) : AUCUN cookie touché, et la
 *   raison est renvoyée telle quelle (rien d'autre) ;
 * - l'entrée et le contexte de la requête sont passés au cas d'usage sans
 *   transformation ;
 * - une erreur inattendue du cas d'usage est propagée, sans cookie touché.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as AuthComposition from '../../auth/interface/composition';
import type { AccountDeletionOutcome } from '../application/account-deletion';
import type { AccountDeletionActionResult } from './actions';

const cookieStore = vi.hoisted(() => ({
  current: [] as { name: string; value: string }[],
  set: vi.fn(),
}));

const useCase = vi.hoisted(() => ({
  deleteOwnAccount: vi.fn(),
}));

/** Contexte de requête factice (heure du serveur fixe). */
const CONTEXT = vi.hoisted(() => ({
  clientIp: '203.0.113.7',
  siteUrl: 'https://lueur.example',
  now: new Date('2026-12-21T09:00:00Z'),
}));

/** Dépendances factices (jamais utilisées : le cas d'usage est simulé). */
const DEPENDENCIES = vi.hoisted(() => ({ marker: 'dépendances' }));

vi.mock('next/headers', () => ({
  cookies: () =>
    Promise.resolve({
      getAll: () => cookieStore.current,
      set: cookieStore.set,
    }),
  headers: () => Promise.resolve(new Headers()),
}));

vi.mock('../application/account-deletion', () => ({
  deleteOwnAccount: useCase.deleteOwnAccount,
}));

vi.mock('./composition', () => ({
  createAccountDeletionDependencies: () => Promise.resolve(DEPENDENCIES),
}));

// Le vrai nom du cookie d'appareil est gardé : le test échoue si l'action en
// expire un autre.
vi.mock('../../auth/interface/composition', async (importOriginal) => ({
  ...(await importOriginal<typeof AuthComposition>()),
  readRequestContext: () => Promise.resolve(CONTEXT),
}));

/** Action testée, importée une fois (module lourd : câblage d'auth). */
let deleteAccountAction: (input: unknown) => Promise<AccountDeletionActionResult>;

/** Cookies présents dans la requête : session en morceaux, appareil, autre. */
const REQUEST_COOKIES = [
  { name: '__Host-lueur-session.0', value: 'a' },
  { name: '__Host-lueur-session.1', value: 'b' },
  { name: '__Host-lueur-device', value: 'jeton' },
  { name: 'autre', value: 'x' },
];

/** Demande valide. */
const INPUT = { confirmation: 'SUPPRIMER', currentPassword: 'une phrase de passe de test' };

describe('deleteAccountAction', () => {
  // Import hors du délai des tests : sous charge, le premier chargement du
  // module peut dépasser 5 s sans que l'action soit en cause.
  beforeAll(async () => {
    ({ deleteAccountAction } = await import('./actions'));
  }, 60_000);

  beforeEach(() => {
    cookieStore.set.mockClear();
    useCase.deleteOwnAccount.mockReset();
    cookieStore.current = [...REQUEST_COOKIES];
  });

  it('après deleted, expire les cookies de session et d’appareil, et eux seuls', async () => {
    // Arrange
    useCase.deleteOwnAccount.mockResolvedValue({ outcome: 'deleted' });

    // Act
    const result = await deleteAccountAction(INPUT);

    // Assert : résultat, puis cookies expirés avec les attributs __Host-.
    expect(result).toEqual({ status: 'ok' });
    expect(cookieStore.set.mock.calls.map(([name]) => name as string)).toEqual([
      '__Host-lueur-session.0',
      '__Host-lueur-session.1',
      '__Host-lueur-device',
    ]);
    for (const [, value, options] of cookieStore.set.mock.calls) {
      expect(value).toBe('');
      expect(options).toMatchObject({ maxAge: 0, path: '/', secure: true, httpOnly: true });
    }
  });

  it('expire le cookie d’appareil même s’il n’est pas dans la requête', async () => {
    // Arrange
    cookieStore.current = [{ name: '__Host-lueur-session', value: 'a' }];
    useCase.deleteOwnAccount.mockResolvedValue({ outcome: 'deleted' });

    // Act
    await deleteAccountAction(INPUT);

    // Assert
    expect(cookieStore.set.mock.calls.map(([name]) => name as string)).toEqual([
      '__Host-lueur-session',
      '__Host-lueur-device',
    ]);
  });

  it('passe l’entrée et le contexte de la requête au cas d’usage, sans transformation', async () => {
    // Arrange
    useCase.deleteOwnAccount.mockResolvedValue({ outcome: 'deleted' });

    // Act
    await deleteAccountAction(INPUT);

    // Assert
    expect(useCase.deleteOwnAccount).toHaveBeenCalledExactlyOnceWith(DEPENDENCIES, CONTEXT, INPUT);
  });

  it.each([
    'invalid_input',
    'not_signed_in',
    'mfa_required',
    'code_required',
    'rejected',
    'throttled',
    'device_not_verified',
    'unavailable',
  ] as const satisfies readonly Exclude<AccountDeletionOutcome['outcome'], 'deleted'>[])(
    'refus %s : aucun cookie touché, raison renvoyée telle quelle',
    async (outcome) => {
      // Arrange
      useCase.deleteOwnAccount.mockResolvedValue({ outcome });

      // Act
      const result = await deleteAccountAction(INPUT);

      // Assert
      expect(result).toEqual({ status: 'error', reason: outcome });
      expect(cookieStore.set).not.toHaveBeenCalled();
    },
  );

  it('propage une erreur inattendue du cas d’usage, sans toucher aux cookies', async () => {
    // Arrange
    useCase.deleteOwnAccount.mockRejectedValue(new Error('inattendue'));

    // Act + Assert
    await expect(deleteAccountAction(INPUT)).rejects.toThrow('inattendue');
    expect(cookieStore.set).not.toHaveBeenCalled();
  });
});
