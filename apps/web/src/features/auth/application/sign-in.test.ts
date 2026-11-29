/**
 * Tests du cas d'usage de connexion par mot de passe (doublures, sans réseau,
 * horloge simulée).
 *
 * Règles protégées (ADR 0008, specs 7 bis « verrouillage progressif »,
 * relecture de sécurité 3b) :
 * - la tentative est réservée de façon ATOMIQUE (`consume`) pour l'IP, puis
 *   pour l'identifiant, AVANT tout appel à Supabase Auth ; un refus de l'une
 *   ou l'autre arrête tout ;
 * - un cookie d'appareil valide remplace le compteur de l'email par le sien
 *   (exemption du verrou par identifiant pour un appareil connu) ;
 * - journal : `sign_in_throttled` au seul déclenchement d'un verrou,
 *   `sign_in_failed` sans acteur après un rejet, `sign_in_succeeded` avec
 *   acteur ;
 * - succès : compteurs effacés, cookie émis, appareil enregistré ; plafond
 *   d'appareils : session refermée ;
 * - compteur indisponible : refus fermé ;
 * - tout refus dure au moins 1 s (énumération par le temps de réponse) ;
 * - étape MFA (3b-2) : évaluée après la mise en place de l'appareil ;
 *   facteurs inconnus retirés ; état illisible : session refermée.
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { DEVICE_COOKIE_MAX_AGE_SECONDS, signIn, type SignInRequest } from './sign-in';
import {
  createAuthDoubles,
  KNOWN_FACTOR_ID,
  lockKey,
  TEST_CONTEXT,
  TEST_SESSION,
  UNKNOWN_FACTOR_ID,
  type AuthDoubles,
} from './test-doubles';
import { SIGN_IN_REFUSAL_MINIMUM_MS } from './timing';

/** Email du compte de test (déjà normalisé). */
const EMAIL = 'alice@exemple.test';
/** Sujet IP du contexte de test. */
const IP_SUBJECT = `ip:${TEST_CONTEXT.clientIp}`;
/** Réservations attendues. */
const CONSUME_IP = `limiter.consume sign_in/ip/${IP_SUBJECT}`;
const CONSUME_EMAIL = `limiter.consume sign_in/identifier/email:${EMAIL}`;
const CONSUME_COOKIE = 'limiter.consume sign_in/identifier/device-cookie:c-123';
/** Heure du serveur, en secondes. */
const NOW_SECONDS = Math.floor(TEST_CONTEXT.now.getTime() / 1000);

/**
 * Requête de connexion valide, modifiable.
 *
 * @param overrides - Champs à remplacer.
 * @returns La requête.
 */
function request(overrides: Partial<SignInRequest> = {}): SignInRequest {
  return {
    email: EMAIL,
    password: 'une phrase de passe assez longue',
    timezone: 'Europe/Paris',
    deviceCookie: undefined,
    deviceName: 'Firefox sur Linux',
    ...overrides,
  };
}

let doubles: AuthDoubles;

beforeEach(() => {
  doubles = createAuthDoubles();
});

describe('signIn : validation', () => {
  it('refuse une entrée invalide sans compteur ni fournisseur', async () => {
    // Act
    const result = await signIn(
      doubles.dependencies,
      TEST_CONTEXT,
      request({ email: 'pas-un-email' }),
    );

    // Assert
    expect(result).toEqual({ outcome: 'invalid_input' });
    expect(doubles.calls.filter((call) => !call.startsWith('timing'))).toEqual([]);
  });

  it('compte l’email normalisé (minuscules, sans espaces)', async () => {
    // Act
    await signIn(doubles.dependencies, TEST_CONTEXT, request({ email: '  Alice@Exemple.TEST ' }));

    // Assert
    expect(doubles.calls).toContain(CONSUME_EMAIL);
    expect(doubles.authProvider.signInWithPassword).toHaveBeenCalledWith(
      EMAIL,
      'une phrase de passe assez longue',
    );
  });
});

describe('signIn : réservation des tentatives', () => {
  it('réserve l’IP, puis l’identifiant, avant d’appeler le fournisseur', async () => {
    // Act
    await signIn(doubles.dependencies, TEST_CONTEXT, request());

    // Assert
    const order = [CONSUME_IP, CONSUME_EMAIL, 'auth.signInWithPassword'].map((call) =>
      doubles.calls.indexOf(call),
    );
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((left, right) => left - right)).toEqual(order);
  });

  it('refuse une IP verrouillée sans réserver l’identifiant ni contacter le fournisseur', async () => {
    // Arrange
    doubles.settings.locked.add(lockKey('sign_in', 'ip', IP_SUBJECT));

    // Act
    const result = await signIn(doubles.dependencies, TEST_CONTEXT, request());

    // Assert
    expect(result).toEqual({ outcome: 'throttled' });
    expect(doubles.calls).not.toContain(CONSUME_EMAIL);
    expect(doubles.authProvider.signInWithPassword).not.toHaveBeenCalled();
  });

  it('refuse un email verrouillé, même avec le bon mot de passe, sans contacter le fournisseur', async () => {
    // Arrange
    doubles.settings.locked.add(lockKey('sign_in', 'identifier', `email:${EMAIL}`));

    // Act
    const result = await signIn(doubles.dependencies, TEST_CONTEXT, request());

    // Assert
    expect(result).toEqual({ outcome: 'throttled' });
    expect(doubles.calls).toContain(CONSUME_IP);
    expect(doubles.authProvider.signInWithPassword).not.toHaveBeenCalled();
  });

  it('ne journalise pas chaque refus d’un sujet déjà verrouillé (pas d’inondation du journal)', async () => {
    // Arrange
    doubles.settings.locked.add(lockKey('sign_in', 'ip', IP_SUBJECT));

    // Act
    await signIn(doubles.dependencies, TEST_CONTEXT, request());

    // Assert
    expect(doubles.auditEntries).toEqual([]);
  });

  it.each([
    ['ip', IP_SUBJECT],
    ['identifier', `email:${EMAIL}`],
  ] as const)(
    'journalise sign_in_throttled, sans acteur, quand la tentative déclenche le verrou %s',
    async (kind, subject) => {
      // Arrange : tentative permise, mais c'est elle qui verrouille.
      doubles.settings.lockTriggered.add(lockKey('sign_in', kind, subject));
      doubles.settings.signInResult = { outcome: 'rejected' };

      // Act
      const result = await signIn(doubles.dependencies, TEST_CONTEXT, request());

      // Assert : la tentative va au bout (elle était permise).
      expect(result).toEqual({ outcome: 'rejected' });
      expect(doubles.auditEntries.map((entry) => entry.event)).toEqual([
        'sign_in_throttled',
        'sign_in_failed',
      ]);
      expect(doubles.auditEntries[0]).toEqual({
        event: 'sign_in_throttled',
        actorId: null,
        targetId: null,
        ipHash: new TextEncoder().encode(`audit-ip:${TEST_CONTEXT.clientIp}`),
      });
    },
  );
});

describe('signIn : cookie d’appareil connu', () => {
  beforeEach(() => {
    doubles.settings.validDeviceCookies.set('jeton-valide', { cookieId: 'c-123', email: EMAIL });
  });

  it('exempte du verrou de l’email un appareil qui présente un cookie valide pour ce compte', async () => {
    // Arrange : l'email est verrouillé (attaque depuis ailleurs).
    doubles.settings.locked.add(lockKey('sign_in', 'identifier', `email:${EMAIL}`));

    // Act
    const result = await signIn(
      doubles.dependencies,
      TEST_CONTEXT,
      request({ deviceCookie: 'jeton-valide' }),
    );

    // Assert : c'est le compteur du cookie qui est réservé, pas celui de l'email.
    expect(result.outcome).toBe('signed_in');
    expect(doubles.calls).toContain(CONSUME_COOKIE);
    expect(doubles.calls).not.toContain(CONSUME_EMAIL);
  });

  it('refuse quand le compteur propre au cookie est verrouillé (un cookie volé n’ouvre pas d’essais illimités)', async () => {
    // Arrange
    doubles.settings.locked.add(lockKey('sign_in', 'identifier', 'device-cookie:c-123'));

    // Act
    const result = await signIn(
      doubles.dependencies,
      TEST_CONTEXT,
      request({ deviceCookie: 'jeton-valide' }),
    );

    // Assert
    expect(result).toEqual({ outcome: 'throttled' });
    expect(doubles.authProvider.signInWithPassword).not.toHaveBeenCalled();
  });

  it('ne dispense pas du verrou par IP', async () => {
    // Arrange
    doubles.settings.locked.add(lockKey('sign_in', 'ip', IP_SUBJECT));

    // Act
    const result = await signIn(
      doubles.dependencies,
      TEST_CONTEXT,
      request({ deviceCookie: 'jeton-valide' }),
    );

    // Assert
    expect(result).toEqual({ outcome: 'throttled' });
  });

  it('ignore un cookie émis pour un autre compte et revient au verrou de l’email', async () => {
    // Arrange
    doubles.settings.locked.add(lockKey('sign_in', 'identifier', 'email:bob@exemple.test'));

    // Act
    const result = await signIn(
      doubles.dependencies,
      TEST_CONTEXT,
      request({ email: 'bob@exemple.test', deviceCookie: 'jeton-valide' }),
    );

    // Assert
    expect(result).toEqual({ outcome: 'throttled' });
    expect(doubles.calls).not.toContain(CONSUME_COOKIE);
  });

  it('ignore un cookie inconnu ou altéré', async () => {
    // Arrange
    doubles.settings.locked.add(lockKey('sign_in', 'identifier', `email:${EMAIL}`));

    // Act
    const result = await signIn(
      doubles.dependencies,
      TEST_CONTEXT,
      request({ deviceCookie: 'jeton-altere' }),
    );

    // Assert
    expect(result).toEqual({ outcome: 'throttled' });
  });

  it('efface après un succès le compteur de l’email ET celui du cookie', async () => {
    // Act
    await signIn(doubles.dependencies, TEST_CONTEXT, request({ deviceCookie: 'jeton-valide' }));

    // Assert
    expect(doubles.calls).toContain(`limiter.clear sign_in/email:${EMAIL}`);
    expect(doubles.calls).toContain('limiter.clear sign_in/device-cookie:c-123');
  });

  it('vérifie le cookie avec la durée de validité de 90 jours et l’heure du serveur', async () => {
    // Arrange
    let received: { now: number; maxAge: number } | undefined;
    doubles.dependencies.hasher.verifyDeviceCookie = (_token, _subject, now, maxAge) => {
      received = { now, maxAge };
      return { valid: false };
    };

    // Act
    await signIn(doubles.dependencies, TEST_CONTEXT, request({ deviceCookie: 'jeton' }));

    // Assert
    expect(received).toEqual({ now: NOW_SECONDS, maxAge: DEVICE_COOKIE_MAX_AGE_SECONDS });
    expect(DEVICE_COOKIE_MAX_AGE_SECONDS).toBe(90 * 24 * 3600);
  });
});

describe('signIn : échec', () => {
  it('journalise l’échec sans acteur, sans second comptage, sans effacer ni poser de cookie', async () => {
    // Arrange
    doubles.settings.signInResult = { outcome: 'rejected' };

    // Act
    const result = await signIn(doubles.dependencies, TEST_CONTEXT, request());

    // Assert
    expect(result).toEqual({ outcome: 'rejected' });
    expect(doubles.calls.filter((call) => call.startsWith('limiter.'))).toEqual([
      CONSUME_IP,
      CONSUME_EMAIL,
    ]);
    expect(doubles.auditEntries).toEqual([
      expect.objectContaining({ event: 'sign_in_failed', actorId: null, targetId: null }),
    ]);
    expect(doubles.accounts.setUpSession).not.toHaveBeenCalled();
  });

  it('ne journalise pas d’échec d’identifiants pour une panne du fournisseur', async () => {
    // Arrange
    doubles.settings.signInResult = { outcome: 'unavailable' };

    // Act
    const result = await signIn(doubles.dependencies, TEST_CONTEXT, request());

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.auditEntries).toEqual([]);
  });
});

describe('signIn : succès', () => {
  it('efface le compteur, journalise, enregistre l’appareil puis émet le cookie', async () => {
    // Act
    const result = await signIn(doubles.dependencies, TEST_CONTEXT, request());

    // Assert : cookie émis pour l'empreinte de l'email, à l'heure du serveur.
    expect(result).toEqual({
      outcome: 'signed_in',
      needsPseudo: false,
      needsMfa: false,
      deviceCookie: `cookie(email:${EMAIL}@${String(NOW_SECONDS)})`,
    });
    const order = [
      `limiter.clear sign_in/email:${EMAIL}`,
      'audit sign_in_succeeded',
      'accounts.setUpSession',
    ].map((call) => doubles.calls.indexOf(call));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((left, right) => left - right)).toEqual(order);
    expect(doubles.auditEntries).toEqual([
      expect.objectContaining({
        event: 'sign_in_succeeded',
        actorId: TEST_SESSION.userId,
        targetId: TEST_SESSION.userId,
      }),
    ]);
    expect(doubles.accounts.setUpSession).toHaveBeenCalledWith({
      session: TEST_SESSION,
      timezone: 'Europe/Paris',
      deviceName: 'Firefox sur Linux',
    });
  });

  it('n’attend aucune durée plancher après un succès', async () => {
    // Act
    await signIn(doubles.dependencies, TEST_CONTEXT, request());

    // Assert
    expect(doubles.sleeps).toEqual([]);
  });

  it('signale un pseudo à choisir', async () => {
    // Arrange
    doubles.settings.pseudo = null;

    // Act
    const result = await signIn(doubles.dependencies, TEST_CONTEXT, request());

    // Assert
    expect(result).toMatchObject({ outcome: 'signed_in', needsPseudo: true });
  });

  it('enregistre le fuseau canonique, et Europe/Paris pour un fuseau inconnu', async () => {
    // Act
    await signIn(doubles.dependencies, TEST_CONTEXT, request({ timezone: 'pacific/kiritimati' }));
    await signIn(doubles.dependencies, TEST_CONTEXT, request({ timezone: 'Lune/Tranquillite' }));

    // Assert
    const timezones = doubles.accounts.setUpSession.mock.calls.map(([input]) => input.timezone);
    expect(timezones).toEqual(['Pacific/Kiritimati', 'Europe/Paris']);
  });
});

describe('signIn : mise en place du compte', () => {
  it.each([
    ['device_limit_reached', 'device_limit_reached'],
    ['failed', 'unavailable'],
  ] as const)('referme la session locale si la mise en place donne %s', async (setup, outcome) => {
    // Arrange
    doubles.settings.setupResult = setup;

    // Act
    const result = await signIn(doubles.dependencies, TEST_CONTEXT, request());

    // Assert
    expect(result).toEqual({ outcome });
    expect(doubles.authProvider.signOut).toHaveBeenCalledWith('local');
  });
});

describe('signIn : compteur indisponible (refus fermé)', () => {
  it('refuse la connexion sans contacter le fournisseur', async () => {
    // Arrange
    doubles.settings.limiterFailsOn = 'consume';

    // Act
    const result = await signIn(doubles.dependencies, TEST_CONTEXT, request());

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.authProvider.signInWithPassword).not.toHaveBeenCalled();
  });

  it('ne livre aucun cookie d’appareil si l’effacement du compteur échoue après le succès', async () => {
    // Arrange
    doubles.settings.limiterFailsOn = 'clear';

    // Act
    const result = await signIn(doubles.dependencies, TEST_CONTEXT, request());

    // Assert : la session déjà ouverte par GoTrue est refermée.
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.authProvider.signOut).toHaveBeenCalledWith('local');
    expect(doubles.calls).not.toContain('accounts.setUpSession');
  });

  it('laisse remonter une erreur qui ne vient pas du compteur, après la durée plancher', async () => {
    // Arrange
    doubles.dependencies.limiter.consume = () => Promise.reject(new TypeError('inattendu'));

    // Act + Assert
    await expect(signIn(doubles.dependencies, TEST_CONTEXT, request())).rejects.toThrow(TypeError);
    expect(doubles.sleeps.reduce((total, value) => total + value, 0)).toBeGreaterThanOrEqual(
      SIGN_IN_REFUSAL_MINIMUM_MS - 1,
    );
  });
});

describe('signIn : durée plancher des refus', () => {
  it.each([
    ['invalid_input', (d: AuthDoubles) => d, { email: 'x' }],
    [
      'rejected',
      (d: AuthDoubles) => {
        d.settings.signInResult = { outcome: 'rejected' };
        return d;
      },
      {},
    ],
    [
      'throttled',
      (d: AuthDoubles) => {
        d.settings.locked.add(lockKey('sign_in', 'ip', IP_SUBJECT));
        return d;
      },
      {},
    ],
    [
      'unavailable',
      (d: AuthDoubles) => {
        d.settings.limiterFailsOn = 'consume';
        return d;
      },
      {},
    ],
  ] as const)('complète un refus « %s » jusqu’à 1 s', async (expected, arrange, overrides) => {
    // Arrange
    arrange(doubles);

    // Act
    const result = await signIn(doubles.dependencies, TEST_CONTEXT, request(overrides));

    // Assert
    expect(result.outcome).toBe(expected);
    expect(doubles.sleeps).toEqual([SIGN_IN_REFUSAL_MINIMUM_MS]);
  });

  it('n’attend que le reste quand le traitement a déjà pris du temps', async () => {
    // Arrange : le fournisseur met 700 ms à refuser.
    doubles.authProvider.signInWithPassword.mockImplementation(() => {
      doubles.advanceClock(700);
      return Promise.resolve({ outcome: 'rejected' });
    });

    // Act
    await signIn(doubles.dependencies, TEST_CONTEXT, request());

    // Assert
    expect(doubles.sleeps).toEqual([SIGN_IN_REFUSAL_MINIMUM_MS - 700]);
  });

  it('n’attend pas quand le refus a déjà dépassé 1 s', async () => {
    // Arrange
    doubles.authProvider.signInWithPassword.mockImplementation(() => {
      doubles.advanceClock(1500);
      return Promise.resolve({ outcome: 'rejected' });
    });

    // Act
    await signIn(doubles.dependencies, TEST_CONTEXT, request());

    // Assert
    expect(doubles.sleeps).toEqual([]);
  });

  it('a un plancher de 1 s', () => {
    expect(SIGN_IN_REFUSAL_MINIMUM_MS).toBe(1000);
  });
});

describe('signIn : étape MFA (3b-2)', () => {
  it('signale l’étape MFA quand le compte a un facteur connu et que la session est aal1', async () => {
    // Arrange
    doubles.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];

    // Act
    const result = await signIn(doubles.dependencies, TEST_CONTEXT, request());

    // Assert : la session reste ouverte (aal1) pour l'étape MFA.
    expect(result).toMatchObject({ outcome: 'signed_in', needsMfa: true });
    expect(doubles.authProvider.signOut).not.toHaveBeenCalled();
  });

  it('évalue l’étape MFA après la mise en place de l’appareil, jamais après un refus', async () => {
    // Arrange
    doubles.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];

    // Act
    await signIn(doubles.dependencies, TEST_CONTEXT, request());
    const afterSuccess = [...doubles.calls];
    doubles.calls.length = 0;
    doubles.settings.signInResult = { outcome: 'rejected' };
    await signIn(doubles.dependencies, TEST_CONTEXT, request());

    // Assert
    expect(afterSuccess.indexOf('accounts.setUpSession')).toBeLessThan(
      afterSuccess.indexOf('auth.listTotpFactors'),
    );
    expect(doubles.calls).not.toContain('auth.listTotpFactors');
  });

  it('retire un facteur inconnu à la connexion et n’exige alors pas l’étape MFA', async () => {
    // Arrange
    doubles.settings.totpFactors = [{ id: UNKNOWN_FACTOR_ID, verified: true }];
    doubles.settings.unknownFactors = [UNKNOWN_FACTOR_ID];

    // Act
    const result = await signIn(doubles.dependencies, TEST_CONTEXT, request());

    // Assert
    expect(result).toMatchObject({ outcome: 'signed_in', needsMfa: false });
    expect(doubles.administration.deleteFactor).toHaveBeenCalledWith(
      TEST_SESSION.userId,
      UNKNOWN_FACTOR_ID,
    );
    expect(doubles.sentMails.map((mail) => mail.notice)).toEqual(['unknown_mfa_factor_removed']);
  });

  it.each([
    [
      'les facteurs sont illisibles',
      (d: AuthDoubles) => {
        d.settings.totpFactors = null;
      },
    ],
    [
      'un facteur inconnu ne peut être retiré',
      (d: AuthDoubles) => {
        d.settings.totpFactors = [{ id: UNKNOWN_FACTOR_ID, verified: true }];
        d.settings.unknownFactors = [UNKNOWN_FACTOR_ID];
        d.settings.deleteFactorResult = false;
      },
    ],
  ] as const)('referme la session locale (refus fermé) quand %s', async (_name, arrange) => {
    // Arrange
    arrange(doubles);

    // Act
    const result = await signIn(doubles.dependencies, TEST_CONTEXT, request());

    // Assert : aucun cookie d'appareil, et la durée plancher s'applique.
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.authProvider.signOut).toHaveBeenCalledExactlyOnceWith('local');
    expect(doubles.sleeps).toEqual([SIGN_IN_REFUSAL_MINIMUM_MS]);
  });
});
