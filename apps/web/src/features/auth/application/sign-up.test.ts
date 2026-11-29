/**
 * Tests du cas d'usage d'inscription (doublures, sans réseau).
 *
 * Règles protégées :
 * - limites par IP et par email, chaque demande comptée pour les deux ;
 * - mot de passe présent dans une fuite connue : refusé ;
 * - Have I Been Pwned injoignable : demande acceptée (refus OUVERT, ADR 0009) ;
 * - réponse identique que le compte existe ou non (règle 12) : le cas d'usage
 *   ne dépend que de la réponse muette du fournisseur ;
 * - messages d'erreur sans la valeur saisie (règle 5).
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { signUp, type SignUpRequest } from './sign-up';
import { EMAIL_REQUEST_MINIMUM_MS } from './timing';
import { createAuthDoubles, lockKey, TEST_CONTEXT, type AuthDoubles } from './test-doubles';

/** Email de test (déjà normalisé). */
const EMAIL = 'nouveau@exemple.test';
/** Mot de passe de test. */
const PASSWORD = 'une phrase de passe assez longue';

/**
 * Requête d'inscription valide, modifiable.
 *
 * @param overrides - Champs à remplacer.
 * @returns La requête.
 */
function request(overrides: Partial<SignUpRequest> = {}): SignUpRequest {
  return { email: EMAIL, password: PASSWORD, timezone: 'Europe/Paris', ...overrides };
}

let doubles: AuthDoubles;

beforeEach(() => {
  doubles = createAuthDoubles();
});

describe('signUp', () => {
  it('compte la demande pour l’IP et pour l’email, puis demande la création avec le lien de retour', async () => {
    // Act
    const result = await signUp(doubles.dependencies, TEST_CONTEXT, request());

    // Assert
    expect(result).toEqual({ outcome: 'requested' });
    expect(doubles.calls).toContain(`limiter.consume sign_up/ip/ip:${TEST_CONTEXT.clientIp}`);
    expect(doubles.calls).toContain(`limiter.consume sign_up/identifier/email:${EMAIL}`);
    expect(doubles.authProvider.signUp).toHaveBeenCalledWith({
      email: EMAIL,
      password: PASSWORD,
      timezone: 'Europe/Paris',
      redirectTo: 'https://lueur.example/auth/callback',
    });
    expect(doubles.calls.indexOf('limiter.consume sign_up/identifier/email:' + EMAIL)).toBeLessThan(
      doubles.calls.indexOf('auth.signUp'),
    );
  });

  it('journalise l’inscription sans acteur (le compte n’est pas révélé)', async () => {
    // Act
    await signUp(doubles.dependencies, TEST_CONTEXT, request());

    // Assert
    expect(doubles.auditEntries).toEqual([
      expect.objectContaining({ event: 'sign_up', actorId: null, targetId: null }),
    ]);
  });

  it.each([
    ['ip', `ip:${TEST_CONTEXT.clientIp}`],
    ['identifier', `email:${EMAIL}`],
  ] as const)(
    'refuse quand le sujet %s est verrouillé, sans contacter le fournisseur ni Have I Been Pwned',
    async (kind, subject) => {
      // Arrange
      doubles.settings.locked.add(lockKey('sign_up', kind, subject));

      // Act
      const result = await signUp(doubles.dependencies, TEST_CONTEXT, request());

      // Assert
      expect(result).toEqual({ outcome: 'throttled' });
      // Une IP verrouillée n'entame pas le compteur de l'email.
      expect(doubles.calls.includes(`limiter.consume sign_up/identifier/email:${EMAIL}`)).toBe(
        kind === 'identifier',
      );
      expect(doubles.authProvider.signUp).not.toHaveBeenCalled();
      expect(doubles.pwnedPasswords.check).not.toHaveBeenCalled();
    },
  );

  it('refuse un mot de passe présent dans une fuite connue, sans créer de compte', async () => {
    // Arrange
    doubles.settings.pwnedVerdict = 'pwned';

    // Act
    const result = await signUp(doubles.dependencies, TEST_CONTEXT, request());

    // Assert
    expect(result).toEqual({ outcome: 'pwned_password' });
    expect(doubles.authProvider.signUp).not.toHaveBeenCalled();
  });

  it('accepte la demande quand Have I Been Pwned est injoignable (refus ouvert)', async () => {
    // Arrange
    doubles.settings.pwnedVerdict = 'unavailable';

    // Act
    const result = await signUp(doubles.dependencies, TEST_CONTEXT, request());

    // Assert
    expect(result).toEqual({ outcome: 'requested' });
    expect(doubles.authProvider.signUp).toHaveBeenCalledTimes(1);
  });

  it('donne la même réponse et les mêmes appels pour une adresse déjà inscrite (réponse muette du fournisseur)', async () => {
    // Arrange : le fournisseur répond « demandé » dans les deux cas (confirmation par email).
    const other = createAuthDoubles();

    // Act
    const fresh = await signUp(doubles.dependencies, TEST_CONTEXT, request());
    const existing = await signUp(
      other.dependencies,
      TEST_CONTEXT,
      request({ email: 'deja-inscrit@exemple.test' }),
    );

    // Assert
    expect(existing).toEqual(fresh);
    expect(other.calls.map((call) => call.replace('deja-inscrit', 'nouveau'))).toEqual(
      doubles.calls,
    );
  });

  it('signale une panne du fournisseur, sans journaliser d’inscription', async () => {
    // Arrange
    doubles.settings.emailResult = 'unavailable';

    // Act
    const result = await signUp(doubles.dependencies, TEST_CONTEXT, request());

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.auditEntries).toEqual([]);
  });

  it.each(['consume'] as const)(
    'refuse (refus fermé) quand le compteur échoue sur %s',
    async (operation) => {
      // Arrange
      doubles.settings.limiterFailsOn = operation;

      // Act
      const result = await signUp(doubles.dependencies, TEST_CONTEXT, request());

      // Assert
      expect(result).toEqual({ outcome: 'unavailable' });
      expect(doubles.authProvider.signUp).not.toHaveBeenCalled();
    },
  );

  it('laisse remonter une erreur qui ne vient pas du compteur', async () => {
    // Arrange
    doubles.dependencies.limiter.consume = () => Promise.reject(new RangeError('inattendu'));

    // Act + Assert
    await expect(signUp(doubles.dependencies, TEST_CONTEXT, request())).rejects.toThrow(RangeError);
    // Le plancher s'applique aussi à une exception.
    expect(doubles.sleeps).toEqual([EMAIL_REQUEST_MINIMUM_MS]);
  });

  it('refuse un mot de passe trop court sur le champ password, sans le citer ni rien compter', async () => {
    // Act
    const result = await signUp(
      doubles.dependencies,
      TEST_CONTEXT,
      request({ password: 'secret-123' }),
    );

    // Assert
    expect(result).toMatchObject({ outcome: 'invalid_input', field: 'password' });
    expect(JSON.stringify(result)).not.toContain('secret-123');
    expect(doubles.calls.filter((call) => !call.startsWith('timing'))).toEqual([]);
  });

  it('refuse un email invalide sur le champ email, sans le citer', async () => {
    // Act
    const result = await signUp(
      doubles.dependencies,
      TEST_CONTEXT,
      request({ email: 'adresse-secrete' }),
    );

    // Assert
    expect(result).toEqual({
      outcome: 'invalid_input',
      field: 'email',
      message: 'Adresse email invalide.',
    });
  });

  it('enregistre le fuseau canonique du navigateur, Europe/Paris s’il est inconnu', async () => {
    // Act
    await signUp(doubles.dependencies, TEST_CONTEXT, request({ timezone: 'etc/gmt+12' }));
    await signUp(
      doubles.dependencies,
      TEST_CONTEXT,
      request({ email: 'b@exemple.test', timezone: 'Nulle/Part' }),
    );

    // Assert
    expect(doubles.authProvider.signUp.mock.calls.map(([input]) => input.timezone)).toEqual([
      'Etc/GMT+12',
      'Europe/Paris',
    ]);
  });
});

describe('signUp : durée plancher', () => {
  it.each<[string, () => void, Partial<SignUpRequest>]>([
    ['requested', () => undefined, {}],
    ['invalid_input', () => undefined, { email: 'x' }],
    [
      'pwned_password',
      () => {
        doubles.settings.pwnedVerdict = 'pwned';
      },
      {},
    ],
    [
      'throttled',
      () => {
        doubles.settings.locked.add(lockKey('sign_up', 'ip', `ip:${TEST_CONTEXT.clientIp}`));
      },
      {},
    ],
    [
      'unavailable',
      () => {
        doubles.settings.emailResult = 'unavailable';
      },
      {},
    ],
  ])('dure au moins 2,5 s pour l’issue « %s »', async (expected, arrange, overrides) => {
    // Arrange
    arrange();

    // Act
    const result = await signUp(doubles.dependencies, TEST_CONTEXT, request(overrides));

    // Assert
    expect(result.outcome).toBe(expected);
    expect(doubles.sleeps).toEqual([EMAIL_REQUEST_MINIMUM_MS]);
  });

  it('compte le plancher après Have I Been Pwned : sa latence ne consomme pas le budget', async () => {
    // Arrange : HIBP met 1,8 s à répondre, l'envoi SMTP 0,5 s.
    doubles.pwnedPasswords.check.mockImplementation(() => {
      doubles.advanceClock(1800);
      return Promise.resolve('not_found');
    });
    doubles.authProvider.signUp.mockImplementation(() => {
      doubles.advanceClock(500);
      return Promise.resolve('requested');
    });

    // Act
    await signUp(doubles.dependencies, TEST_CONTEXT, request());

    // Assert : 2,5 s comptées depuis la fin de HIBP, donc 2 s d'attente.
    expect(doubles.sleeps).toEqual([EMAIL_REQUEST_MINIMUM_MS - 500]);
  });

  it('signale un dépassement du plancher, sans aucune donnée', async () => {
    // Arrange : l'envoi SMTP dépasse le plancher.
    doubles.authProvider.signUp.mockImplementation(() => {
      doubles.advanceClock(EMAIL_REQUEST_MINIMUM_MS + 1);
      return Promise.resolve('requested');
    });

    // Act
    await signUp(doubles.dependencies, TEST_CONTEXT, request());

    // Assert
    expect(doubles.sleeps).toEqual([]);
    expect(doubles.calls).toContain('timing.floorExceeded');
  });

  it('n’attend que le reste quand l’envoi a déjà pris du temps (compte existant ou nouveau)', async () => {
    // Arrange : l'envoi SMTP prend 2 s.
    doubles.authProvider.signUp.mockImplementation(() => {
      doubles.advanceClock(2000);
      return Promise.resolve('requested');
    });

    // Act
    await signUp(doubles.dependencies, TEST_CONTEXT, request());

    // Assert
    expect(doubles.sleeps).toEqual([EMAIL_REQUEST_MINIMUM_MS - 2000]);
  });

  it('a un plancher de 2,5 s', () => {
    expect(EMAIL_REQUEST_MINIMUM_MS).toBe(2500);
  });
});
