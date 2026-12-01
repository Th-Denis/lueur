/**
 * Tests de la garde complète des pages de l'app, `requireReadyPage` (ADR
 * 0034), avec la VRAIE garde d'authentification (`requireSignedInPage`) et
 * ses ports remplacés (aucune base, aucun cookie).
 *
 * Règles protégées :
 * - ordre des redirections inchangé malgré les lectures lancées en
 *   parallèle : connexion, puis étape MFA, puis « /bienvenue » (pseudo),
 *   puis « /bienvenue/cles » (jeu de clés publié et appareil vérifié) ;
 * - `requirePseudo: false` n'assouplit que le pseudo, jamais les clés ;
 * - refus fermé : un état des clés ou de la MFA illisible fait échouer la
 *   page, il ne l'ouvre jamais ;
 * - aucun rejet orphelin : l'état des clés, lancé avant la garde MFA, peut
 *   échouer pendant que la garde redirige ; ce rejet ne doit jamais devenir
 *   un « rejet non géré » (journaux pollués, voire processus arrêté).
 *
 * Le parcours réel des redirections est aussi vérifié de bout en bout
 * (e2e/calendars.spec.ts « gardes des pages », e2e/keys.spec.ts, e2e/mfa.spec.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MfaState } from '../../auth/application/mfa';
import type { VerifiedSession } from '../../auth/application/ports';
import type { KeyStatus } from '../application/ports';

/** Signal levé par la fausse `redirect` (Next.js lève aussi une erreur). */
class RedirectSignal extends Error {
  public constructor(public readonly destination: string) {
    super(`redirect:${destination}`);
  }
}

const mocks = vi.hoisted(() => ({
  getVerifiedSession: vi.fn(),
  readMfaState: vi.fn(),
  getPseudo: vi.fn(),
  getStatus: vi.fn(),
  sessionWasRevoked: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  redirect: (destination: string): never => {
    throw new RedirectSignal(destination);
  },
}));
vi.mock('../../../server/supabase/clients', () => ({
  createUserSupabaseClient: () => Promise.resolve({}),
}));
vi.mock('../../auth/interface/composition', () => ({
  createAuthDependencies: () =>
    Promise.resolve({ authProvider: { getVerifiedSession: mocks.getVerifiedSession } }),
}));
vi.mock('../../auth/application/mfa', () => ({ readMfaState: mocks.readMfaState }));
vi.mock('../../auth/infrastructure/supabase-accounts', () => ({
  createSupabaseAccountRepository: () => ({ getPseudo: mocks.getPseudo }),
}));
vi.mock('../../auth/infrastructure/supabase-auth-provider', () => ({
  sessionWasRevoked: mocks.sessionWasRevoked,
}));
vi.mock('../infrastructure/supabase-keys', () => ({
  createSupabaseKeyRepository: () => ({ getStatus: mocks.getStatus }),
}));

const { KeyStatusUnavailableError, requireReadyPage, requireVerifiedDevicePage } =
  await import('./page-guards');
const { MfaStateUnavailableError } = await import('../../auth/interface/page-guards');

/** Session `aal1` de test. */
const SESSION_AAL1: VerifiedSession = {
  userId: '0190a000-0000-7000-8000-000000000001',
  sessionId: '0190a000-0000-7000-8000-0000000000aa',
  authenticationMethods: [],
  assuranceLevel: 'aal1',
};

/** Même session après l'étape MFA. */
const SESSION_AAL2: VerifiedSession = { ...SESSION_AAL1, assuranceLevel: 'aal2' };

/** Compte sans second facteur. */
const MFA_OFF: MfaState = { knownFactorId: null, unknownFactorIds: [], unverifiedFactorIds: [] };

/** Compte avec un facteur TOTP enrôlé par notre parcours. */
const MFA_ON: MfaState = {
  knownFactorId: 'facteur-1',
  unknownFactorIds: [],
  unverifiedFactorIds: [],
};

/** Jeu de clés publié, appareil vérifié. */
const READY_KEYS: KeyStatus = {
  activeSigningPublicKey: new Uint8Array(32).fill(1),
  activeEncryptionPublicKey: new Uint8Array(32).fill(2),
  backupStored: true,
  deviceVerified: true,
};

/** Aucun jeu de clés publié. */
const NO_KEYS: KeyStatus = {
  activeSigningPublicKey: null,
  activeEncryptionPublicKey: null,
  backupStored: false,
  deviceVerified: false,
};

/** Jeu publié, mais appareil de la session non vérifié. */
const UNVERIFIED_DEVICE: KeyStatus = { ...READY_KEYS, deviceVerified: false };

/** Rejets non gérés observés pendant le test. */
let unhandled: unknown[] = [];

/** Écouteur `unhandledRejection` installé pour chaque test. */
const onUnhandled = (reason: unknown): void => {
  unhandled.push(reason);
};

/** Laisse à Node le temps de signaler un rejet non géré. */
async function flushRejectionTracking(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

/**
 * Configure l'état lu par la garde.
 *
 * @param state - Session, MFA, pseudo et clés (valeurs, ou erreurs).
 */
function givenAccount(state: {
  session: VerifiedSession | null;
  mfa?: MfaState | null;
  pseudo?: string | null;
  keys?: KeyStatus | null | Error;
}): void {
  mocks.getVerifiedSession.mockResolvedValue(state.session);
  mocks.readMfaState.mockResolvedValue(state.mfa === undefined ? MFA_OFF : state.mfa);
  mocks.getPseudo.mockResolvedValue(state.pseudo === undefined ? 'alice' : state.pseudo);
  if (state.keys instanceof Error) {
    mocks.getStatus.mockRejectedValue(state.keys);
  } else {
    mocks.getStatus.mockResolvedValue(state.keys === undefined ? READY_KEYS : state.keys);
  }
}

/** Destination de la redirection levée par `run`, ou échec du test. */
async function redirectionOf(run: () => Promise<unknown>): Promise<string> {
  const error: unknown = await run().then(
    () => new Error('aucune redirection'),
    (reason: unknown) => reason,
  );
  if (!(error instanceof RedirectSignal)) {
    throw new Error(`redirection attendue, obtenu : ${String(error)}`);
  }
  return error.destination;
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.sessionWasRevoked.mockResolvedValue(false);
  unhandled = [];
  process.on('unhandledRejection', onUnhandled);
});

afterEach(() => {
  process.off('unhandledRejection', onUnhandled);
});

describe('requireReadyPage : ordre des redirections', () => {
  it('renvoie vers la connexion sans session, sans lire l’état des clés', async () => {
    // Arrange
    givenAccount({ session: null });

    // Act
    const destination = await redirectionOf(() => requireReadyPage());

    // Assert
    expect(destination).toBe('/connexion');
    expect(mocks.getStatus).not.toHaveBeenCalled();
  });

  it('renvoie vers l’étape MFA avant le pseudo et les clés, même si les deux manquent', async () => {
    // Arrange : aal1, facteur enrôlé, pas de pseudo, pas de clés.
    givenAccount({ session: SESSION_AAL1, mfa: MFA_ON, pseudo: null, keys: NO_KEYS });

    // Act et Assert
    await expect(redirectionOf(() => requireReadyPage())).resolves.toBe('/connexion/verification');
  });

  it('renvoie vers « /bienvenue » avant les clés quand le pseudo manque (MFA passée)', async () => {
    // Arrange
    givenAccount({ session: SESSION_AAL2, mfa: MFA_ON, pseudo: null, keys: NO_KEYS });

    // Act et Assert
    await expect(redirectionOf(() => requireReadyPage())).resolves.toBe('/bienvenue');
  });

  it('renvoie vers « /bienvenue/cles » sans jeu de clés publié', async () => {
    // Arrange
    givenAccount({ session: SESSION_AAL1, keys: NO_KEYS });

    // Act et Assert
    await expect(redirectionOf(() => requireReadyPage())).resolves.toBe('/bienvenue/cles');
  });

  it('renvoie vers « /bienvenue/cles » quand l’appareil n’est pas vérifié', async () => {
    // Arrange
    givenAccount({ session: SESSION_AAL1, keys: UNVERIFIED_DEVICE });

    // Act et Assert
    await expect(redirectionOf(() => requireReadyPage())).resolves.toBe('/bienvenue/cles');
  });

  it('ouvre la page quand tout est prêt, avec la session, le pseudo et l’état des clés', async () => {
    // Arrange
    givenAccount({ session: SESSION_AAL2, mfa: MFA_ON });

    // Act
    const context = await requireReadyPage();

    // Assert
    expect(context.session).toBe(SESSION_AAL2);
    expect(context.pseudo).toBe('alice');
    expect(context.keyStatus).toBe(READY_KEYS);
  });

  it('lit l’état des clés de la session vérifiée (compte et session)', async () => {
    // Arrange
    givenAccount({ session: SESSION_AAL1 });

    // Act
    await requireReadyPage();

    // Assert
    expect(mocks.getStatus).toHaveBeenCalledWith(SESSION_AAL1);
  });
});

describe('requireReadyPage : requirePseudo à faux', () => {
  it('ouvre la page sans pseudo, et le signale par `pseudo: null`', async () => {
    // Arrange
    givenAccount({ session: SESSION_AAL1, pseudo: null });

    // Act
    const context = await requireReadyPage({ requirePseudo: false });

    // Assert
    expect(context.pseudo).toBeNull();
    expect(context.keyStatus).toBe(READY_KEYS);
  });

  it('exige toujours l’étape MFA', async () => {
    // Arrange
    givenAccount({ session: SESSION_AAL1, mfa: MFA_ON, pseudo: null });

    // Act et Assert
    await expect(redirectionOf(() => requireReadyPage({ requirePseudo: false }))).resolves.toBe(
      '/connexion/verification',
    );
  });

  it('exige toujours un appareil vérifié', async () => {
    // Arrange
    givenAccount({ session: SESSION_AAL1, pseudo: null, keys: UNVERIFIED_DEVICE });

    // Act et Assert
    await expect(redirectionOf(() => requireReadyPage({ requirePseudo: false }))).resolves.toBe(
      '/bienvenue/cles',
    );
  });
});

describe('requireReadyPage : refus fermé', () => {
  it('échoue si l’état des clés est illisible (`null`), au lieu d’ouvrir la page', async () => {
    // Arrange
    givenAccount({ session: SESSION_AAL1, keys: null });

    // Act et Assert
    await expect(requireReadyPage()).rejects.toBeInstanceOf(KeyStatusUnavailableError);
  });

  it('échoue si l’état des clés est illisible, même sans exiger de pseudo', async () => {
    // Arrange
    givenAccount({ session: SESSION_AAL1, pseudo: null, keys: null });

    // Act et Assert
    await expect(requireReadyPage({ requirePseudo: false })).rejects.toBeInstanceOf(
      KeyStatusUnavailableError,
    );
  });

  it('échoue si la lecture de l’état des clés lève une erreur', async () => {
    // Arrange
    givenAccount({ session: SESSION_AAL1, keys: new Error('base injoignable') });

    // Act et Assert
    await expect(requireReadyPage()).rejects.toThrow('base injoignable');
  });

  it('échoue si l’état de la MFA est illisible, même quand les clés sont prêtes', async () => {
    // Arrange
    givenAccount({ session: SESSION_AAL1, mfa: null });

    // Act et Assert
    await expect(requireReadyPage()).rejects.toBeInstanceOf(MfaStateUnavailableError);
  });

  it('renvoie vers la connexion si la session a été supprimée à distance', async () => {
    // Arrange
    givenAccount({ session: SESSION_AAL1, mfa: null });
    mocks.sessionWasRevoked.mockResolvedValue(true);

    // Act et Assert
    await expect(redirectionOf(() => requireReadyPage())).resolves.toBe('/connexion');
  });
});

describe('requireReadyPage : aucun rejet orphelin', () => {
  it('redirige vers l’étape MFA sans rejet non géré quand l’état des clés échoue', async () => {
    // Arrange
    givenAccount({ session: SESSION_AAL1, mfa: MFA_ON, keys: new Error('base injoignable') });

    // Act
    const destination = await redirectionOf(() => requireReadyPage());
    await flushRejectionTracking();

    // Assert
    expect(destination).toBe('/connexion/verification');
    expect(unhandled).toEqual([]);
  });

  it('redirige vers « /bienvenue » sans rejet non géré quand l’état des clés est illisible', async () => {
    // Arrange
    givenAccount({ session: SESSION_AAL1, pseudo: null, keys: null });

    // Act
    const destination = await redirectionOf(() => requireReadyPage());
    await flushRejectionTracking();

    // Assert
    expect(destination).toBe('/bienvenue');
    expect(unhandled).toEqual([]);
  });

  it('échoue sur la MFA illisible sans rejet non géré quand l’état des clés échoue aussi', async () => {
    // Arrange
    givenAccount({ session: SESSION_AAL1, mfa: null, keys: new Error('base injoignable') });

    // Act
    await expect(requireReadyPage()).rejects.toBeInstanceOf(MfaStateUnavailableError);
    await flushRejectionTracking();

    // Assert
    expect(unhandled).toEqual([]);
  });

  it('échoue (refus fermé) sans rejet non géré quand le pseudo est illisible et les clés aussi', async () => {
    // Arrange : la MFA répond (étape due), le pseudo échoue ensuite, et
    // l'état des clés, lancé avant la garde, échoue aussi. `Promise.all`
    // attend les deux lectures : la page échoue plutôt que de rediriger.
    givenAccount({ session: SESSION_AAL1, mfa: MFA_ON, keys: new Error('base injoignable') });
    mocks.getPseudo.mockImplementation(async () => {
      await flushRejectionTracking();
      throw new Error('pseudo illisible');
    });

    // Act
    await expect(requireReadyPage()).rejects.toThrow('pseudo illisible');
    await flushRejectionTracking();

    // Assert
    expect(unhandled).toEqual([]);
  });
});

describe('requireVerifiedDevicePage', () => {
  it('renvoie vers « /bienvenue/cles » quand l’appareil n’est pas vérifié', async () => {
    // Arrange
    givenAccount({ session: SESSION_AAL1, keys: UNVERIFIED_DEVICE });

    // Act et Assert
    await expect(redirectionOf(() => requireVerifiedDevicePage(SESSION_AAL1))).resolves.toBe(
      '/bienvenue/cles',
    );
  });

  it('échoue si l’état des clés est illisible (refus fermé)', async () => {
    // Arrange
    givenAccount({ session: SESSION_AAL1, keys: null });

    // Act et Assert
    await expect(requireVerifiedDevicePage(SESSION_AAL1)).rejects.toBeInstanceOf(
      KeyStatusUnavailableError,
    );
  });
});
