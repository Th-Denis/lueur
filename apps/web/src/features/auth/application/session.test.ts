/**
 * Tests des cas d'usage liés à une session (doublures, sans réseau) : retour
 * d'un lien reçu par email, fenêtre de réinitialisation, nouveau mot de passe,
 * choix du pseudo, déconnexion.
 *
 * Règles protégées :
 * - aucune redirection ouverte : `next` limité à une liste fermée ;
 * - nouveau mot de passe sans l'ancien seulement dans les 10 minutes qui
 *   suivent un lien de réinitialisation (méthode `recovery`), puis fermeture
 *   des autres sessions ;
 * - pseudo : identité tirée de la session, Zod avant tout, IP comptée AVANT
 *   `set_pseudo` (ADR 0008, « À faire en 3b »), pseudo pris et gelé
 *   indistincts ;
 * - déconnexion journalisée ;
 * - étape MFA (3b-2) : un lien reçu par email ne contourne pas le second
 *   facteur (redirection vers l'étape MFA, `next` toujours filtré) ; un lien
 *   de réinitialisation ne suffit pas à changer le mot de passe d'un compte
 *   protégé par la MFA tant que la session n'est pas `aal2`.
 */
import { beforeEach, describe, expect, it } from 'vitest';

import {
  choosePseudo,
  completeEmailCallback,
  completePasswordReset,
  DEFAULT_NEXT_PAGE,
  isRecentRecoverySession,
  MFA_PAGE,
  mfaPageFor,
  RECOVERY_WINDOW_MS,
  resolveNextPage,
  signOutCurrentSession,
} from './session';
import {
  createAuthDoubles,
  KNOWN_FACTOR_ID,
  lockKey,
  TEST_CONTEXT,
  TEST_EMAIL,
  TEST_SESSION,
  UNKNOWN_FACTOR_ID,
  type AuthDoubles,
} from './test-doubles';
import type { VerifiedSession } from './ports';

/** Nouveau mot de passe de test. */
const NEW_PASSWORD = 'une nouvelle phrase de passe';

/**
 * Session ouverte par un lien de réinitialisation à une date donnée.
 *
 * @param at - Date de la méthode `recovery`.
 * @param method - Méthode (par défaut `recovery`).
 * @returns La session.
 */
function recoverySession(at: Date, method = 'recovery'): VerifiedSession {
  return { ...TEST_SESSION, authenticationMethods: [{ method, at }] };
}

let doubles: AuthDoubles;

beforeEach(() => {
  doubles = createAuthDoubles();
});

describe('resolveNextPage', () => {
  it.each(['/espace', '/mot-de-passe/nouveau', '/bienvenue/reprise'])(
    'accepte la page autorisée %j',
    (next) => {
      expect(resolveNextPage(next)).toBe(next);
    },
  );

  it.each([
    '/bienvenue/reprise/',
    '/bienvenue/reprise?x=1',
    '/Bienvenue/Reprise',
    '/bienvenue/reprise/../../connexion',
    '%2Fbienvenue%2Freprise',
    '/bienvenue',
    '/bienvenue/cles',
  ])('ramène la variante %j de la page de reprise à la page par défaut', (next) => {
    expect(resolveNextPage(next)).toBe(DEFAULT_NEXT_PAGE);
  });

  it.each([
    null,
    '',
    'https://exemple.invalid/',
    'http://127.0.0.1:3100/espace',
    '//evil.example',
    '//evil.example/espace',
    '/\\evil.example',
    '/espace?x=1',
    '/espace#ancre',
    '/espace/',
    '/ESPACE',
    '/espace/../connexion',
    '%2Fespace',
    'javascript:alert(1)',
    '/connexion',
  ])('ramène %j à la page par défaut', (next) => {
    expect(resolveNextPage(next)).toBe(DEFAULT_NEXT_PAGE);
  });

  it('a /espace pour page par défaut', () => {
    expect(DEFAULT_NEXT_PAGE).toBe('/espace');
  });
});

describe('completeEmailCallback', () => {
  /**
   * Requête de retour de lien.
   *
   * @param code - Code PKCE.
   * @param next - Page demandée.
   * @returns La requête.
   */
  function callback(code: string | null, next: string | null = null) {
    return { code, next, deviceName: 'Chrome sur Windows' };
  }

  it.each<[string | null, string]>([
    [null, 'absent'],
    ['', 'vide'],
    ['x'.repeat(513), 'plus de 512 caractères'],
  ])('refuse un code %j (%s) sans appeler le fournisseur', async (code) => {
    // Act
    const result = await completeEmailCallback(doubles.dependencies, TEST_CONTEXT, callback(code));

    // Assert
    expect(result).toEqual({ outcome: 'invalid_link' });
    expect(doubles.authProvider.exchangeCodeForSession).not.toHaveBeenCalled();
  });

  it('accepte un code de 512 caractères', async () => {
    // Act
    const result = await completeEmailCallback(
      doubles.dependencies,
      TEST_CONTEXT,
      callback('x'.repeat(512)),
    );

    // Assert
    expect(result.outcome).toBe('signed_in');
  });

  it('refuse un code que le fournisseur n’échange pas, sans créer de profil', async () => {
    // Arrange
    doubles.settings.exchangedSession = null;

    // Act
    const result = await completeEmailCallback(
      doubles.dependencies,
      TEST_CONTEXT,
      callback('code'),
    );

    // Assert
    expect(result).toEqual({ outcome: 'invalid_link' });
    expect(doubles.accounts.setUpSession).not.toHaveBeenCalled();
  });

  it.each([
    ['pacific/kiritimati', 'Pacific/Kiritimati'],
    ['Etc/GMT+12', 'Etc/GMT+12'],
    ['<script>', 'Europe/Paris'],
    [null, 'Europe/Paris'],
  ])('revalide le fuseau des métadonnées d’inscription (%j → %s)', async (stored, expected) => {
    // Arrange
    doubles.settings.signUpTimezone = stored;

    // Act
    await completeEmailCallback(doubles.dependencies, TEST_CONTEXT, callback('code'));

    // Assert
    expect(doubles.accounts.setUpSession).toHaveBeenCalledWith({
      session: TEST_SESSION,
      timezone: expected,
      deviceName: 'Chrome sur Windows',
    });
  });

  it('mène au choix du pseudo quand il manque', async () => {
    // Arrange
    doubles.settings.pseudo = null;

    // Act
    const result = await completeEmailCallback(
      doubles.dependencies,
      TEST_CONTEXT,
      callback('code', '/espace'),
    );

    // Assert
    expect(result).toEqual({ outcome: 'signed_in', redirectTo: '/bienvenue' });
  });

  it('mène à la page demandée quand le pseudo est choisi', async () => {
    // Act
    const result = await completeEmailCallback(
      doubles.dependencies,
      TEST_CONTEXT,
      callback('code', '/espace'),
    );

    // Assert
    expect(result).toEqual({ outcome: 'signed_in', redirectTo: '/espace' });
  });

  it('mène à la réinitialisation même sans pseudo', async () => {
    // Arrange
    doubles.settings.pseudo = null;

    // Act
    const result = await completeEmailCallback(
      doubles.dependencies,
      TEST_CONTEXT,
      callback('code', '/mot-de-passe/nouveau'),
    );

    // Assert
    expect(result).toEqual({ outcome: 'signed_in', redirectTo: '/mot-de-passe/nouveau' });
  });

  it('mène à la reprise d’une inscription abandonnée même sans pseudo', async () => {
    // Arrange : le compte qui reprend son inscription n'a souvent pas de pseudo.
    doubles.settings.pseudo = null;

    // Act
    const result = await completeEmailCallback(
      doubles.dependencies,
      TEST_CONTEXT,
      callback('code', '/bienvenue/reprise'),
    );

    // Assert
    expect(result).toEqual({ outcome: 'signed_in', redirectTo: '/bienvenue/reprise' });
  });

  it('ne redirige jamais vers un site tiers', async () => {
    // Act
    const result = await completeEmailCallback(
      doubles.dependencies,
      TEST_CONTEXT,
      callback('code', '//evil.example/espace'),
    );

    // Assert
    expect(result).toEqual({ outcome: 'signed_in', redirectTo: '/espace' });
  });

  it.each([
    ['device_limit_reached', 'device_limit_reached'],
    ['failed', 'unavailable'],
  ] as const)('referme la session locale si la mise en place donne %s', async (setup, outcome) => {
    // Arrange
    doubles.settings.setupResult = setup;

    // Act
    const result = await completeEmailCallback(
      doubles.dependencies,
      TEST_CONTEXT,
      callback('code'),
    );

    // Assert
    expect(result).toEqual({ outcome });
    expect(doubles.authProvider.signOut).toHaveBeenCalledWith('local');
  });
});

describe('isRecentRecoverySession', () => {
  const now = new Date('2026-12-01T09:00:00Z');

  it('accepte une réinitialisation d’exactement 10 minutes', () => {
    expect(
      isRecentRecoverySession(recoverySession(new Date(now.getTime() - RECOVERY_WINDOW_MS)), now),
    ).toBe(true);
  });

  it('refuse une réinitialisation de 10 minutes et 1 milliseconde', () => {
    expect(
      isRecentRecoverySession(
        recoverySession(new Date(now.getTime() - RECOVERY_WINDOW_MS - 1)),
        now,
      ),
    ).toBe(false);
  });

  it('fixe la fenêtre à 10 minutes', () => {
    expect(RECOVERY_WINDOW_MS).toBe(600_000);
  });

  it.each(['password', 'otp', 'magiclink', 'totp', 'Recovery'])(
    'refuse une session récente ouverte par %j (méthode recovery seulement)',
    (method) => {
      expect(isRecentRecoverySession(recoverySession(now, method), now)).toBe(false);
    },
  );

  it('refuse une session sans méthode', () => {
    expect(isRecentRecoverySession({ ...TEST_SESSION, authenticationMethods: [] }, now)).toBe(
      false,
    );
  });

  it('accepte si l’une des méthodes est une réinitialisation récente', () => {
    // Arrange
    const session: VerifiedSession = {
      ...TEST_SESSION,
      authenticationMethods: [
        { method: 'password', at: new Date('2026-11-01T00:00:00Z') },
        { method: 'recovery', at: new Date(now.getTime() - 60_000) },
      ],
    };

    // Assert
    expect(isRecentRecoverySession(session, now)).toBe(true);
  });
});

describe('completePasswordReset', () => {
  beforeEach(() => {
    doubles.settings.currentSession = recoverySession(
      new Date(TEST_CONTEXT.now.getTime() - 5 * 60_000),
    );
  });

  it('refuse sans session, sans valider ni changer quoi que ce soit', async () => {
    // Arrange
    doubles.settings.currentSession = null;

    // Act
    const result = await completePasswordReset(doubles.dependencies, TEST_CONTEXT, {
      password: NEW_PASSWORD,
      confirmation: NEW_PASSWORD,
    });

    // Assert
    expect(result).toEqual({ outcome: 'not_allowed' });
    expect(doubles.authProvider.updatePassword).not.toHaveBeenCalled();
    expect(doubles.pwnedPasswords.check).not.toHaveBeenCalled();
  });

  it('refuse une session ordinaire (mot de passe) même récente', async () => {
    // Arrange
    doubles.settings.currentSession = recoverySession(TEST_CONTEXT.now, 'password');

    // Act
    const result = await completePasswordReset(doubles.dependencies, TEST_CONTEXT, {
      password: NEW_PASSWORD,
      confirmation: NEW_PASSWORD,
    });

    // Assert
    expect(result).toEqual({ outcome: 'not_allowed' });
    expect(doubles.authProvider.updatePassword).not.toHaveBeenCalled();
  });

  it('refuse une réinitialisation de plus de 10 minutes', async () => {
    // Arrange
    doubles.settings.currentSession = recoverySession(
      new Date(TEST_CONTEXT.now.getTime() - RECOVERY_WINDOW_MS - 1000),
    );

    // Act
    const result = await completePasswordReset(doubles.dependencies, TEST_CONTEXT, {
      password: NEW_PASSWORD,
      confirmation: NEW_PASSWORD,
    });

    // Assert
    expect(result).toEqual({ outcome: 'not_allowed' });
  });

  it('change le mot de passe, journalise, puis ferme les AUTRES sessions', async () => {
    // Act
    const result = await completePasswordReset(doubles.dependencies, TEST_CONTEXT, {
      password: NEW_PASSWORD,
      confirmation: NEW_PASSWORD,
    });

    // Assert
    expect(result).toEqual({ outcome: 'updated', othersSignedOut: true });
    expect(doubles.authProvider.updatePassword).toHaveBeenCalledWith(NEW_PASSWORD);
    expect(doubles.authProvider.signOut).toHaveBeenCalledExactlyOnceWith('others');
    expect(doubles.calls.indexOf('auth.updatePassword')).toBeLessThan(
      doubles.calls.indexOf('auth.signOut'),
    );
    expect(doubles.auditEntries).toEqual([
      expect.objectContaining({
        event: 'password_changed',
        actorId: TEST_SESSION.userId,
        targetId: TEST_SESSION.userId,
      }),
    ]);
  });

  it('refuse deux mots de passe différents, sans les citer', async () => {
    // Act
    const result = await completePasswordReset(doubles.dependencies, TEST_CONTEXT, {
      password: NEW_PASSWORD,
      confirmation: 'une autre phrase de passe',
    });

    // Assert
    expect(result).toEqual({
      outcome: 'invalid_input',
      message: 'Les deux mots de passe ne correspondent pas.',
    });
    expect(doubles.authProvider.updatePassword).not.toHaveBeenCalled();
  });

  it('refuse un mot de passe fuité, sans le changer ni fermer de session', async () => {
    // Arrange
    doubles.settings.pwnedVerdict = 'pwned';

    // Act
    const result = await completePasswordReset(doubles.dependencies, TEST_CONTEXT, {
      password: NEW_PASSWORD,
      confirmation: NEW_PASSWORD,
    });

    // Assert
    expect(result).toEqual({ outcome: 'pwned_password' });
    expect(doubles.authProvider.updatePassword).not.toHaveBeenCalled();
    expect(doubles.authProvider.signOut).not.toHaveBeenCalled();
  });

  it('accepte le mot de passe quand Have I Been Pwned est injoignable (refus ouvert)', async () => {
    // Arrange
    doubles.settings.pwnedVerdict = 'unavailable';

    // Act
    const result = await completePasswordReset(doubles.dependencies, TEST_CONTEXT, {
      password: NEW_PASSWORD,
      confirmation: NEW_PASSWORD,
    });

    // Assert
    expect(result).toEqual({ outcome: 'updated', othersSignedOut: true });
  });

  it('signale que les autres sessions n’ont pas pu être fermées', async () => {
    // Arrange : GoTrue ne confirme pas la déconnexion des autres sessions.
    doubles.settings.signOutResult = false;

    // Act
    const result = await completePasswordReset(doubles.dependencies, TEST_CONTEXT, {
      password: NEW_PASSWORD,
      confirmation: NEW_PASSWORD,
    });

    // Assert : l'utilisateur ne doit pas croire un tiers exclu.
    expect(result).toEqual({ outcome: 'updated', othersSignedOut: false });
  });

  it('refuse une confirmation de plus de 256 caractères', async () => {
    // Act
    const result = await completePasswordReset(doubles.dependencies, TEST_CONTEXT, {
      password: NEW_PASSWORD,
      confirmation: 'x'.repeat(257),
    });

    // Assert
    expect(result.outcome).toBe('invalid_input');
    expect(doubles.authProvider.updatePassword).not.toHaveBeenCalled();
  });

  it.each([
    ['rejected', 'not_allowed'],
    ['unavailable', 'unavailable'],
  ] as const)(
    'traduit un refus du fournisseur (%s → %s), sans journal ni déconnexion',
    async (update, outcome) => {
      // Arrange
      doubles.settings.updatePasswordResult = update;

      // Act
      const result = await completePasswordReset(doubles.dependencies, TEST_CONTEXT, {
        password: NEW_PASSWORD,
        confirmation: NEW_PASSWORD,
      });

      // Assert
      expect(result).toEqual({ outcome });
      expect(doubles.auditEntries).toEqual([]);
      expect(doubles.authProvider.signOut).not.toHaveBeenCalled();
    },
  );
});

describe('choosePseudo', () => {
  /** Sujet IP du contexte de test. */
  const IP_SUBJECT = `ip:${TEST_CONTEXT.clientIp}`;

  it('refuse sans session, sans rien compter', async () => {
    // Arrange
    doubles.settings.currentSession = null;

    // Act
    const result = await choosePseudo(doubles.dependencies, TEST_CONTEXT, { pseudo: 'alice' });

    // Assert
    expect(result).toEqual({ outcome: 'not_signed_in' });
    expect(doubles.calls).toEqual(['auth.getVerifiedSession']);
  });

  it.each(['Alice', 'élodie', 'ab', 'a'.repeat(31), '-abc'])(
    'refuse %j par Zod, sans compter ni appeler set_pseudo',
    async (pseudo) => {
      // Act
      const result = await choosePseudo(doubles.dependencies, TEST_CONTEXT, { pseudo });

      // Assert
      expect(result.outcome).toBe('invalid_input');
      expect(JSON.stringify(result)).not.toContain(pseudo);
      expect(doubles.calls.some((call) => call.startsWith('limiter'))).toBe(false);
      expect(doubles.pseudos.setPseudo).not.toHaveBeenCalled();
    },
  );

  it('compte la tentative pour l’IP AVANT d’appeler set_pseudo', async () => {
    // Act
    await choosePseudo(doubles.dependencies, TEST_CONTEXT, { pseudo: 'alice' });

    // Assert
    const recordIndex = doubles.calls.indexOf(`limiter.consume pseudo_change/ip/${IP_SUBJECT}`);
    expect(recordIndex).toBeGreaterThanOrEqual(0);
    expect(recordIndex).toBeLessThan(doubles.calls.indexOf('pseudos.setPseudo'));
  });

  it('compte aussi une tentative sur un pseudo pris (contre l’exploration des pseudos)', async () => {
    // Arrange
    doubles.settings.setPseudoResult = 'unavailable';

    // Act
    await choosePseudo(doubles.dependencies, TEST_CONTEXT, { pseudo: 'pris' });

    // Assert
    expect(doubles.calls).toContain(`limiter.consume pseudo_change/ip/${IP_SUBJECT}`);
  });

  it('ne réserve qu’une tentative par IP (le compteur par compte est tenu par set_pseudo)', async () => {
    // Act
    await choosePseudo(doubles.dependencies, TEST_CONTEXT, { pseudo: 'alice' });

    // Assert
    expect(doubles.calls.filter((call) => call.startsWith('limiter.'))).toEqual([
      `limiter.consume pseudo_change/ip/${IP_SUBJECT}`,
    ]);
  });

  it('refuse une IP verrouillée sans appeler set_pseudo', async () => {
    // Arrange
    doubles.settings.locked.add(lockKey('pseudo_change', 'ip', IP_SUBJECT));

    // Act
    const result = await choosePseudo(doubles.dependencies, TEST_CONTEXT, { pseudo: 'alice' });

    // Assert
    expect(result).toEqual({ outcome: 'throttled' });
    expect(doubles.pseudos.setPseudo).not.toHaveBeenCalled();
  });

  it('transmet la session vérifiée et le pseudo normalisé, jamais une identité du formulaire', async () => {
    // Arrange : un champ d'identité glissé dans le formulaire doit être ignoré.
    const forged = { pseudo: '  alice ', userId: '0190f0f0-0000-7000-8000-00000000dead' };

    // Act
    await choosePseudo(doubles.dependencies, TEST_CONTEXT, forged);

    // Assert
    expect(doubles.pseudos.setPseudo).toHaveBeenCalledExactlyOnceWith(TEST_SESSION, 'alice');
  });

  it.each([
    ['set', 'set'],
    ['unavailable', 'unavailable_pseudo'],
    ['rejected', 'rejected'],
    ['failed', 'unavailable'],
  ] as const)('traduit le résultat %s de set_pseudo en %s', async (registry, outcome) => {
    // Arrange
    doubles.settings.setPseudoResult = registry;

    // Act
    const result = await choosePseudo(doubles.dependencies, TEST_CONTEXT, { pseudo: 'alice' });

    // Assert
    expect(result).toEqual({ outcome });
  });

  it.each(['consume'] as const)(
    'refuse (refus fermé) quand le compteur échoue sur %s',
    async (operation) => {
      // Arrange
      doubles.settings.limiterFailsOn = operation;

      // Act
      const result = await choosePseudo(doubles.dependencies, TEST_CONTEXT, { pseudo: 'alice' });

      // Assert
      expect(result).toEqual({ outcome: 'unavailable' });
      expect(doubles.pseudos.setPseudo).not.toHaveBeenCalled();
    },
  );

  it('laisse remonter une erreur qui ne vient pas du compteur', async () => {
    // Arrange
    doubles.dependencies.limiter.consume = () => Promise.reject(new EvalError('inattendu'));

    // Act + Assert
    await expect(
      choosePseudo(doubles.dependencies, TEST_CONTEXT, { pseudo: 'alice' }),
    ).rejects.toThrow(EvalError);
  });
});

describe('signOutCurrentSession', () => {
  it('ferme la session locale et journalise la déconnexion', async () => {
    // Act
    await signOutCurrentSession(doubles.dependencies, TEST_CONTEXT);

    // Assert
    expect(doubles.authProvider.signOut).toHaveBeenCalledExactlyOnceWith('local');
    expect(doubles.auditEntries).toEqual([
      expect.objectContaining({
        event: 'sign_out',
        actorId: TEST_SESSION.userId,
        targetId: TEST_SESSION.userId,
      }),
    ]);
  });

  it('ferme la session locale sans journal quand aucune session n’est vérifiée', async () => {
    // Arrange
    doubles.settings.currentSession = null;

    // Act
    await signOutCurrentSession(doubles.dependencies, TEST_CONTEXT);

    // Assert
    expect(doubles.authProvider.signOut).toHaveBeenCalledWith('local');
    expect(doubles.auditEntries).toEqual([]);
  });
});

describe('mfaPageFor', () => {
  it('mène à l’étape MFA sans paramètre pour la page par défaut', () => {
    expect(mfaPageFor('/espace')).toBe('/connexion/verification');
    expect(MFA_PAGE).toBe('/connexion/verification');
  });

  it('garde la page de réinitialisation, encodée, dans next', () => {
    expect(mfaPageFor('/mot-de-passe/nouveau')).toBe(
      '/connexion/verification?next=%2Fmot-de-passe%2Fnouveau',
    );
  });

  it('garde la page de reprise d’une inscription abandonnée, encodée, dans next', () => {
    expect(mfaPageFor('/bienvenue/reprise')).toBe(
      '/connexion/verification?next=%2Fbienvenue%2Freprise',
    );
  });

  it.each(['//evil.example', 'https://evil.example/', '/connexion', ''])(
    'ramène %j à l’étape MFA sans next (aucune redirection ouverte)',
    (next) => {
      expect(mfaPageFor(next)).toBe(MFA_PAGE);
    },
  );
});

describe('completeEmailCallback : étape MFA (3b-2)', () => {
  beforeEach(() => {
    doubles.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];
  });

  /**
   * Requête de retour de lien valide.
   *
   * @param next - Page demandée.
   * @returns La requête.
   */
  function callback(next: string | null) {
    return { code: 'code', next, deviceName: 'Chrome sur Windows' };
  }

  it.each([
    [null, '/connexion/verification'],
    ['/espace', '/connexion/verification'],
    ['/mot-de-passe/nouveau', '/connexion/verification?next=%2Fmot-de-passe%2Fnouveau'],
    ['/bienvenue/reprise', '/connexion/verification?next=%2Fbienvenue%2Freprise'],
    ['//evil.example/espace', '/connexion/verification'],
  ])('redirige une session aal1 vers l’étape MFA (next %j → %s)', async (next, expected) => {
    // Act
    const result = await completeEmailCallback(doubles.dependencies, TEST_CONTEXT, callback(next));

    // Assert
    expect(result).toEqual({ outcome: 'signed_in', redirectTo: expected });
  });

  it('passe l’étape MFA avant le choix du pseudo', async () => {
    // Arrange
    doubles.settings.pseudo = null;

    // Act
    const result = await completeEmailCallback(doubles.dependencies, TEST_CONTEXT, callback(null));

    // Assert
    expect(result).toEqual({ outcome: 'signed_in', redirectTo: MFA_PAGE });
    expect(doubles.accounts.getPseudo).not.toHaveBeenCalled();
  });

  it('évalue l’étape MFA après la mise en place de l’appareil', async () => {
    // Act
    await completeEmailCallback(doubles.dependencies, TEST_CONTEXT, callback(null));

    // Assert
    expect(doubles.calls.indexOf('accounts.setUpSession')).toBeLessThan(
      doubles.calls.indexOf('auth.listTotpFactors'),
    );
  });

  it('retire un facteur inconnu et prévient le titulaire', async () => {
    // Arrange
    doubles.settings.totpFactors = [{ id: UNKNOWN_FACTOR_ID, verified: true }];
    doubles.settings.unknownFactors = [UNKNOWN_FACTOR_ID];

    // Act
    const result = await completeEmailCallback(
      doubles.dependencies,
      TEST_CONTEXT,
      callback('/espace'),
    );

    // Assert : plus de facteur connu, donc pas d'étape MFA.
    expect(result).toEqual({ outcome: 'signed_in', redirectTo: '/espace' });
    expect(doubles.sentMails).toEqual([{ to: TEST_EMAIL, notice: 'unknown_mfa_factor_removed' }]);
  });

  it('referme la session locale (refus fermé) quand l’état de la MFA est illisible', async () => {
    // Arrange
    doubles.settings.totpFactors = null;

    // Act
    const result = await completeEmailCallback(doubles.dependencies, TEST_CONTEXT, callback(null));

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.authProvider.signOut).toHaveBeenCalledExactlyOnceWith('local');
  });
});

describe('completePasswordReset : étape MFA (3b-2)', () => {
  /** Session ouverte par un lien de réinitialisation il y a 5 minutes. */
  const RECOVERY = recoverySession(new Date(TEST_CONTEXT.now.getTime() - 5 * 60_000));

  beforeEach(() => {
    doubles.settings.currentSession = RECOVERY;
  });

  /**
   * Choisit un nouveau mot de passe valide.
   *
   * @returns Le résultat.
   */
  function reset() {
    return completePasswordReset(doubles.dependencies, TEST_CONTEXT, {
      password: NEW_PASSWORD,
      confirmation: NEW_PASSWORD,
    });
  }

  it('exige l’étape MFA d’une session aal1 dont le compte a un facteur connu, sans rien changer', async () => {
    // Arrange
    doubles.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];

    // Act
    const result = await reset();

    // Assert
    expect(result).toEqual({ outcome: 'mfa_required' });
    expect(doubles.pwnedPasswords.check).not.toHaveBeenCalled();
    expect(doubles.authProvider.updatePassword).not.toHaveBeenCalled();
    expect(doubles.authProvider.signOut).not.toHaveBeenCalled();
  });

  it('accepte une session aal2 sans relire l’état de la MFA', async () => {
    // Arrange
    doubles.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];
    doubles.settings.currentSession = { ...RECOVERY, assuranceLevel: 'aal2' };

    // Act
    const result = await reset();

    // Assert
    expect(result).toEqual({ outcome: 'updated', othersSignedOut: true });
    expect(doubles.authProvider.listTotpFactors).not.toHaveBeenCalled();
  });

  it('accepte une session aal1 dont le compte n’a qu’un facteur inconnu du registre', async () => {
    // Arrange
    doubles.settings.totpFactors = [{ id: UNKNOWN_FACTOR_ID, verified: true }];
    doubles.settings.unknownFactors = [UNKNOWN_FACTOR_ID];

    // Act + Assert
    expect((await reset()).outcome).toBe('updated');
  });

  it('répond indisponible, sans rien changer, quand l’état de la MFA est illisible', async () => {
    // Arrange
    doubles.settings.totpFactors = null;

    // Act
    const result = await reset();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.authProvider.updatePassword).not.toHaveBeenCalled();
  });

  it('ne lit pas l’état de la MFA sans session de réinitialisation récente', async () => {
    // Arrange
    doubles.settings.currentSession = recoverySession(TEST_CONTEXT.now, 'password');

    // Act
    const result = await reset();

    // Assert
    expect(result).toEqual({ outcome: 'not_allowed' });
    expect(doubles.authProvider.listTotpFactors).not.toHaveBeenCalled();
  });
});

describe('choosePseudo : second facteur exigé (N1)', () => {
  beforeEach(() => {
    // Compte protégé par la MFA, session aal1 (premier facteur seul).
    doubles.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];
  });

  it('refuse une session aal1 sans réserver de tentative ni appeler set_pseudo', async () => {
    // Act
    const result = await choosePseudo(doubles.dependencies, TEST_CONTEXT, { pseudo: 'alice' });

    // Assert : une action serveur appelée sans sa page ne contourne pas la MFA.
    expect(result).toEqual({ outcome: 'mfa_required' });
    expect(doubles.calls.some((call) => call.startsWith('limiter.'))).toBe(false);
    expect(doubles.pseudos.setPseudo).not.toHaveBeenCalled();
  });

  it('répond indisponible, sans réserver ni appeler set_pseudo, quand l’état de la MFA est illisible', async () => {
    // Arrange
    doubles.settings.totpFactors = null;

    // Act
    const result = await choosePseudo(doubles.dependencies, TEST_CONTEXT, { pseudo: 'alice' });

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.calls.some((call) => call.startsWith('limiter.'))).toBe(false);
    expect(doubles.pseudos.setPseudo).not.toHaveBeenCalled();
  });

  it('accepte une session aal2 sans relire l’état de la MFA', async () => {
    // Arrange
    doubles.settings.currentSession = { ...TEST_SESSION, assuranceLevel: 'aal2' };

    // Act
    const result = await choosePseudo(doubles.dependencies, TEST_CONTEXT, { pseudo: 'alice' });

    // Assert
    expect(result).toEqual({ outcome: 'set' });
    expect(doubles.authProvider.listTotpFactors).not.toHaveBeenCalled();
    expect(doubles.calls).toContain(`limiter.consume pseudo_change/ip/ip:${TEST_CONTEXT.clientIp}`);
  });

  it('accepte une session aal1 dont le compte n’a qu’un facteur inconnu du registre', async () => {
    // Arrange
    doubles.settings.totpFactors = [{ id: UNKNOWN_FACTOR_ID, verified: true }];
    doubles.settings.unknownFactors = [UNKNOWN_FACTOR_ID];

    // Act + Assert
    expect(await choosePseudo(doubles.dependencies, TEST_CONTEXT, { pseudo: 'alice' })).toEqual({
      outcome: 'set',
    });
  });
});
