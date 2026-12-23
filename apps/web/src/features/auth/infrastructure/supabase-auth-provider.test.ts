/**
 * Tests de l'adaptateur Supabase Auth (GoTrue) avec un faux client : aucune
 * requête réseau.
 *
 * Règles protégées :
 * - session vérifiée par `getClaims()` (jamais `getSession()`), identifiants
 *   UUID exigés, claim `amr` lu prudemment ;
 * - connexion : identifiants faux et email non confirmé indistincts ; limite
 *   de fréquence (429) et pannes (5xx, réseau) donnent « indisponible » ;
 * - envoi d'email : un refus de GoTrue (dont le 429 par email, qui ne frappe
 *   que les comptes existants) est rendu MUET (`requested`, règle 12) ; seules
 *   les pannes donnent « indisponible » ;
 * - lien magique sans création de compte ;
 * - aucun message ni code de GoTrue relayé ou journalisé (règle 5) ;
 * - MFA (3b-2) : `aal2` seulement pour la valeur exacte du claim ; seuls les
 *   facteurs TOTP à identifiant UUID sont listés ; une panne de GoTrue n'est
 *   jamais confondue avec un code faux ; le secret TOTP n'est jamais
 *   journalisé ; le mot de passe actuel est transmis à GoTrue
 *   (`current_password`) depuis les réglages.
 */
import {
  AuthApiError,
  AuthRetryableFetchError,
  AuthSessionMissingError,
  type AuthError,
} from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import { createSupabaseAuthProvider, sessionWasRevoked } from './supabase-auth-provider';

/** Identifiants de test (majuscules : la normalisation est vérifiée). */
const USER_ID = '0190F0F0-0000-7000-8000-000000000001';
const SESSION_ID = '0190F0F0-0000-7000-8000-0000000000AA';

/** Facteur TOTP de test (majuscules : la normalisation est vérifiée). */
const FACTOR_ID = '0190F0F0-0000-7000-8000-0000000000F1';
/** Secret TOTP de test, qui ne doit jamais être journalisé. */
const TOTP_SECRET = 'JBSWY3DPEHPK3PXP';

/** Message interne de GoTrue, qui ne doit jamais sortir. */
const INTERNAL = 'détail interne de GoTrue';

/**
 * Erreur d'API de GoTrue.
 *
 * @param status - Statut HTTP.
 * @param code - Code d'erreur de GoTrue.
 * @returns L'erreur.
 */
function apiError(status: number, code: string): AuthApiError {
  return new AuthApiError(INTERNAL, status, code);
}

/** Émetteur attendu, et contexte d'un jeton de notre projet. */
const ISSUER = 'https://projet.example/auth/v1';
const CONTEXT = { iss: ISSUER, aud: 'authenticated', role: 'authenticated' };

/** Réponse de `getClaims()`. */
type ClaimsResponse =
  { data: { claims: Record<string, unknown> }; error: null } | { data: null; error: AuthApiError };

/** Claims valides par défaut. */
const VALID_CLAIMS: ClaimsResponse = {
  data: {
    claims: {
      ...CONTEXT,
      sub: USER_ID,
      session_id: SESSION_ID,
      amr: [{ method: 'password', timestamp: 1_764_579_600 }],
      user_metadata: { timezone: 'Pacific/Kiritimati' },
    },
  },
  error: null,
};

/**
 * Faux client : chaque méthode d'`auth` est espionnée et renvoie `{ error }`.
 *
 * @returns Le client et les méthodes espionnées.
 */
function fakeClient() {
  /** Réponse `{ error }` des méthodes d'`auth`. */
  type ErrorResponse = Promise<{ error: AuthError | null }>;
  /** Méthode simulée qui réussit par défaut. */
  const succeeding = () =>
    vi.fn<(...args: unknown[]) => ErrorResponse>(() => Promise.resolve({ error: null }));
  const auth = {
    getClaims: vi.fn((): Promise<ClaimsResponse> => Promise.resolve(VALID_CLAIMS)),
    signUp: succeeding(),
    signInWithPassword: succeeding(),
    signInWithOtp: succeeding(),
    resetPasswordForEmail: succeeding(),
    exchangeCodeForSession: succeeding(),
    updateUser: succeeding(),
    signOut: succeeding(),
    refreshSession: succeeding(),
    mfa: {
      listFactors: vi.fn(
        (): Promise<
          | { data: { all: { id: string; factor_type: string; status: string }[] }; error: null }
          | { data: null; error: AuthError }
        > => Promise.resolve({ data: { all: [] }, error: null }),
      ),
      enroll: vi.fn<
        (
          options: unknown,
        ) => Promise<
          | { data: { id: string; totp: { qr_code: string; secret: string } }; error: null }
          | { data: null; error: AuthError }
        >
      >(
        (): Promise<
          | { data: { id: string; totp: { qr_code: string; secret: string } }; error: null }
          | { data: null; error: AuthError }
        > =>
          Promise.resolve({
            data: { id: FACTOR_ID, totp: { qr_code: '<svg/>', secret: TOTP_SECRET } },
            error: null,
          }),
      ),
      challengeAndVerify: succeeding(),
      unenroll: succeeding(),
    },
  };
  const provider = createSupabaseAuthProvider({ auth } as unknown as LueurSupabaseClient, ISSUER);
  return { auth, provider };
}

let output: MockInstance<typeof console.error>[];

/**
 * Tout ce qui a été écrit dans le journal technique.
 *
 * @returns Les lignes, concaténées.
 */
function technicalOutput(): string {
  return output.flatMap((spy) => spy.mock.calls.map((call) => String(call[0]))).join('\n');
}

beforeEach(() => {
  output = [
    vi.spyOn(console, 'warn').mockImplementation(() => undefined),
    vi.spyOn(console, 'error').mockImplementation(() => undefined),
  ];
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('getVerifiedSession', () => {
  it('lit la session des claims vérifiés, identifiants en minuscules, amr en dates', async () => {
    // Arrange
    const { provider } = fakeClient();

    // Act
    const session = await provider.getVerifiedSession();

    // Assert
    expect(session).toEqual({
      userId: USER_ID.toLowerCase(),
      sessionId: SESSION_ID.toLowerCase(),
      authenticationMethods: [{ method: 'password', at: new Date(1_764_579_600 * 1000) }],
      assuranceLevel: 'aal1',
    });
  });

  it('ignore les entrées amr mal formées', async () => {
    // Arrange
    const { auth, provider } = fakeClient();
    auth.getClaims.mockResolvedValue({
      data: {
        claims: {
          ...CONTEXT,
          sub: USER_ID,
          session_id: SESSION_ID,
          amr: [
            null,
            'password',
            { method: 'otp' },
            { timestamp: 1 },
            { method: 'otp', timestamp: 2 },
          ],
        },
      },
      error: null,
    });

    // Act
    const session = await provider.getVerifiedSession();

    // Assert
    expect(session?.authenticationMethods).toEqual([{ method: 'otp', at: new Date(2000) }]);
  });

  it('donne une liste vide si amr n’est pas un tableau', async () => {
    // Arrange
    const { auth, provider } = fakeClient();
    auth.getClaims.mockResolvedValue({
      data: { claims: { ...CONTEXT, sub: USER_ID, session_id: SESSION_ID, amr: 'password' } },
      error: null,
    });

    // Assert
    expect((await provider.getVerifiedSession())?.authenticationMethods).toEqual([]);
  });

  it.each<[Record<string, unknown>, string]>([
    [{ sub: 'pas-un-uuid', session_id: SESSION_ID }, 'sub invalide'],
    [{ sub: USER_ID }, 'session_id absent'],
    [{ sub: USER_ID, session_id: 42 }, 'session_id non textuel'],
    [{ session_id: SESSION_ID }, 'sub absent'],
  ])('refuse des claims incomplets (%o : %s)', async (claims) => {
    // Arrange
    const { auth, provider } = fakeClient();
    auth.getClaims.mockResolvedValue({ data: { claims: { ...CONTEXT, ...claims } }, error: null });

    // Assert
    expect(await provider.getVerifiedSession()).toBeNull();
  });

  it.each<[Record<string, unknown>, string]>([
    [{ iss: 'https://autre.example/auth/v1' }, 'autre projet'],
    [{ iss: undefined }, 'émetteur absent'],
    [{ aud: 'autre' }, 'autre audience'],
    [{ aud: undefined }, 'audience absente'],
    [{ role: 'service_role' }, 'autre rôle'],
    [{ role: 'anon' }, 'visiteur'],
    [{ role: undefined }, 'rôle absent'],
  ])('refuse et signale un jeton d’un autre contexte (%o : %s)', async (difference) => {
    // Arrange
    const output = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { auth, provider } = fakeClient();
    auth.getClaims.mockResolvedValue({
      data: { claims: { ...CONTEXT, sub: USER_ID, session_id: SESSION_ID, ...difference } },
      error: null,
    });

    // Act + Assert
    expect(await provider.getVerifiedSession()).toBeNull();
    expect(output.mock.calls.flat().join()).toContain('session_token_unexpected');
    output.mockRestore();
  });

  it('renvoie null quand le jeton n’est pas vérifié', async () => {
    // Arrange
    const { auth, provider } = fakeClient();
    auth.getClaims.mockResolvedValue({ data: null, error: apiError(401, 'bad_jwt') });

    // Assert
    expect(await provider.getVerifiedSession()).toBeNull();
  });
});

describe('signInWithPassword', () => {
  it('renvoie la session vérifiée après un succès', async () => {
    // Arrange
    const { auth, provider } = fakeClient();

    // Act
    const result = await provider.signInWithPassword('a@b.test', 'mot de passe');

    // Assert
    expect(result.outcome).toBe('signed_in');
    expect(auth.signInWithPassword).toHaveBeenCalledWith({
      email: 'a@b.test',
      password: 'mot de passe',
    });
  });

  it.each([
    [400, 'invalid_credentials'],
    [400, 'email_not_confirmed'],
    [422, 'validation_failed'],
  ])('rend indistincts les refus %i %s', async (status, code) => {
    // Arrange
    const { auth, provider } = fakeClient();
    auth.signInWithPassword.mockResolvedValue({ error: apiError(status, code) });

    // Act
    const result = await provider.signInWithPassword('a@b.test', 'mot de passe');

    // Assert
    expect(result).toEqual({ outcome: 'rejected' });
    expect(technicalOutput()).toBe('');
  });

  it.each([429, 500, 503])(
    'traite le statut %i comme une indisponibilité, signalée sans détail',
    async (status) => {
      // Arrange
      const { auth, provider } = fakeClient();
      auth.signInWithPassword.mockResolvedValue({ error: apiError(status, 'x') });

      // Act
      const result = await provider.signInWithPassword('a@b.test', 'mot de passe');

      // Assert
      expect(result).toEqual({ outcome: 'unavailable' });
      expect(technicalOutput()).toContain('auth_provider_error');
      expect(technicalOutput()).not.toContain(INTERNAL);
    },
  );

  it('traite une erreur réseau comme une indisponibilité', async () => {
    // Arrange
    const { auth, provider } = fakeClient();
    auth.signInWithPassword.mockResolvedValue({
      error: new AuthRetryableFetchError(INTERNAL, 0),
    });

    // Assert
    expect(await provider.signInWithPassword('a@b.test', 'x')).toEqual({ outcome: 'unavailable' });
  });

  it('renvoie « indisponible » si la session posée ne se vérifie pas', async () => {
    // Arrange
    const { auth, provider } = fakeClient();
    auth.getClaims.mockResolvedValue({ data: null, error: apiError(401, 'bad_jwt') });

    // Assert
    expect(await provider.signInWithPassword('a@b.test', 'x')).toEqual({ outcome: 'unavailable' });
  });
});

describe('envois d’email', () => {
  type Sender = 'signUp' | 'sendMagicLink' | 'sendPasswordReset';
  /** Méthode du faux client derrière chaque envoi. */
  const UNDERLYING = {
    signUp: 'signUp',
    sendMagicLink: 'signInWithOtp',
    sendPasswordReset: 'resetPasswordForEmail',
  } as const;

  /**
   * Appelle un envoi d'email.
   *
   * @param provider - Adaptateur.
   * @param sender - Envoi.
   * @returns Le résultat.
   */
  function send(provider: ReturnType<typeof fakeClient>['provider'], sender: Sender) {
    return sender === 'signUp'
      ? provider.signUp({
          email: 'a@b.test',
          password: 'mot de passe',
          timezone: 'Europe/Paris',
          redirectTo: 'https://lueur.example/auth/callback',
        })
      : provider[sender]('a@b.test', 'https://lueur.example/auth/callback?next=%2Fespace');
  }

  it.each<Sender>(['signUp', 'sendMagicLink', 'sendPasswordReset'])(
    '%s : la limite par email de GoTrue (429) est rendue muette',
    async (sender) => {
      // Arrange
      const { auth, provider } = fakeClient();
      auth[UNDERLYING[sender]].mockResolvedValue({
        error: apiError(429, 'over_email_send_rate_limit'),
      });

      // Act + Assert
      expect(await send(provider, sender)).toBe('requested');
      expect(technicalOutput()).toBe('');
    },
  );

  it.each<Sender>(['signUp', 'sendMagicLink', 'sendPasswordReset'])(
    '%s : un refus (compte inconnu, déjà inscrit…) est rendu muet',
    async (sender) => {
      // Arrange
      const { auth, provider } = fakeClient();
      auth[UNDERLYING[sender]].mockResolvedValue({ error: apiError(422, 'user_already_exists') });

      // Act + Assert
      expect(await send(provider, sender)).toBe('requested');
    },
  );

  it.each<Sender>(['signUp', 'sendMagicLink', 'sendPasswordReset'])(
    '%s : une panne 5xx donne « indisponible », signalée sans détail',
    async (sender) => {
      // Arrange
      const { auth, provider } = fakeClient();
      auth[UNDERLYING[sender]].mockResolvedValue({ error: apiError(502, 'x') });

      // Act + Assert
      expect(await send(provider, sender)).toBe('unavailable');
      expect(technicalOutput()).toContain('auth_provider_error');
      expect(technicalOutput()).not.toContain(INTERNAL);
    },
  );

  it('inscription : transmet le fuseau en métadonnées et l’adresse de retour', async () => {
    // Arrange
    const { auth, provider } = fakeClient();

    // Act
    await send(provider, 'signUp');

    // Assert
    expect(auth.signUp).toHaveBeenCalledWith({
      email: 'a@b.test',
      password: 'mot de passe',
      options: {
        emailRedirectTo: 'https://lueur.example/auth/callback',
        data: { timezone: 'Europe/Paris' },
      },
    });
  });

  it('lien magique : ne crée jamais de compte', async () => {
    // Arrange
    const { auth, provider } = fakeClient();

    // Act
    await send(provider, 'sendMagicLink');

    // Assert
    expect(auth.signInWithOtp).toHaveBeenCalledWith({
      email: 'a@b.test',
      options: {
        shouldCreateUser: false,
        emailRedirectTo: 'https://lueur.example/auth/callback?next=%2Fespace',
      },
    });
  });
});

describe('exchangeCodeForSession', () => {
  it('renvoie la session vérifiée après l’échange', async () => {
    // Arrange
    const { auth, provider } = fakeClient();

    // Act
    const session = await provider.exchangeCodeForSession('code-pkce');

    // Assert
    expect(auth.exchangeCodeForSession).toHaveBeenCalledWith('code-pkce');
    expect(session?.userId).toBe(USER_ID.toLowerCase());
  });

  it('renvoie null pour un code refusé, sans lire la session', async () => {
    // Arrange
    const { auth, provider } = fakeClient();
    auth.exchangeCodeForSession.mockResolvedValue({ error: apiError(400, 'flow_state_not_found') });

    // Act + Assert
    expect(await provider.exchangeCodeForSession('code')).toBeNull();
    expect(auth.getClaims).not.toHaveBeenCalled();
  });
});

describe('getSignUpTimezone', () => {
  it('lit le fuseau des métadonnées', async () => {
    expect(await fakeClient().provider.getSignUpTimezone()).toBe('Pacific/Kiritimati');
  });

  it.each<[unknown, string]>([
    [{ timezone: 42 }, 'non textuel'],
    [null, 'métadonnées nulles'],
    ['texte', 'métadonnées non objet'],
    [undefined, 'métadonnées absentes'],
  ])('renvoie null (%o : %s)', async (userMetadata) => {
    // Arrange
    const { auth, provider } = fakeClient();
    auth.getClaims.mockResolvedValue({
      data: {
        claims: { ...CONTEXT, sub: USER_ID, session_id: SESSION_ID, user_metadata: userMetadata },
      },
      error: null,
    });

    // Assert
    expect(await provider.getSignUpTimezone()).toBeNull();
  });

  it('renvoie null sans session vérifiée', async () => {
    // Arrange
    const { auth, provider } = fakeClient();
    auth.getClaims.mockResolvedValue({ data: null, error: apiError(401, 'bad_jwt') });

    // Assert
    expect(await provider.getSignUpTimezone()).toBeNull();
  });
});

describe('updatePassword', () => {
  it.each([
    [null, 'updated'],
    [apiError(422, 'same_password'), 'rejected'],
    [apiError(401, 'session_not_found'), 'rejected'],
    [apiError(503, 'x'), 'unavailable'],
  ] as const)('traduit %o en %s', async (error, expected) => {
    // Arrange
    const { auth, provider } = fakeClient();
    auth.updateUser.mockResolvedValue({ error });

    // Act + Assert
    expect(await provider.updatePassword('nouveau mot de passe')).toBe(expected);
    expect(technicalOutput()).not.toContain(INTERNAL);
  });
});

describe('signOut', () => {
  it.each(['local', 'others'] as const)('ferme les sessions %s et confirme', async (scope) => {
    // Arrange
    const { auth, provider } = fakeClient();

    // Act + Assert
    expect(await provider.signOut(scope)).toBe(true);
    expect(auth.signOut).toHaveBeenCalledWith({ scope });
  });

  it('renvoie false, sans détail, quand GoTrue renvoie une erreur', async () => {
    // Arrange
    const { auth, provider } = fakeClient();
    auth.signOut.mockResolvedValue({ error: apiError(500, 'x') });

    // Act + Assert
    expect(await provider.signOut('others')).toBe(false);
    expect(technicalOutput()).toContain('auth_provider_error');
    expect(technicalOutput()).not.toContain(INTERNAL);
  });

  it('renvoie false quand le client lève une erreur d’authentification', async () => {
    // Arrange
    const { auth, provider } = fakeClient();
    auth.signOut.mockRejectedValue(apiError(500, 'x'));

    // Act + Assert
    expect(await provider.signOut('local')).toBe(false);
  });

  it('laisse remonter une erreur qui n’est pas une erreur d’authentification', async () => {
    // Arrange
    const { auth, provider } = fakeClient();
    auth.signOut.mockRejectedValue(new TypeError('inattendu'));

    // Act + Assert
    await expect(provider.signOut('local')).rejects.toThrow(TypeError);
  });

  it('ferme toutes les sessions (global) et confirme', async () => {
    // Arrange
    const { auth, provider } = fakeClient();

    // Act + Assert
    expect(await provider.signOut('global')).toBe(true);
    expect(auth.signOut).toHaveBeenCalledExactlyOnceWith({ scope: 'global' });
  });
});

describe('getVerifiedSession : niveau d’assurance (3b-2)', () => {
  it('lit aal2 du claim aal', async () => {
    // Arrange
    const { auth, provider } = fakeClient();
    auth.getClaims.mockResolvedValue({
      data: { claims: { ...CONTEXT, sub: USER_ID, session_id: SESSION_ID, aal: 'aal2' } },
      error: null,
    });

    // Act + Assert
    expect((await provider.getVerifiedSession())?.assuranceLevel).toBe('aal2');
  });

  it.each<unknown>(['aal1', 'AAL2', 'aal3', ' aal2', 2, null, undefined])(
    'ramène toute autre valeur (%o) à aal1 (refus par défaut)',
    async (aal) => {
      // Arrange
      const { auth, provider } = fakeClient();
      auth.getClaims.mockResolvedValue({
        data: { claims: { ...CONTEXT, sub: USER_ID, session_id: SESSION_ID, aal } },
        error: null,
      });

      // Act + Assert
      expect((await provider.getVerifiedSession())?.assuranceLevel).toBe('aal1');
    },
  );
});

describe('updatePassword : mot de passe actuel (3b-2)', () => {
  it('transmet current_password quand le mot de passe actuel est fourni', async () => {
    // Arrange
    const { auth, provider } = fakeClient();

    // Act
    await provider.updatePassword('nouveau mot de passe', 'ancien mot de passe');

    // Assert
    expect(auth.updateUser).toHaveBeenCalledExactlyOnceWith({
      password: 'nouveau mot de passe',
      current_password: 'ancien mot de passe',
    });
  });

  it('n’envoie aucun champ current_password sans mot de passe actuel (réinitialisation)', async () => {
    // Arrange
    const { auth, provider } = fakeClient();

    // Act
    await provider.updatePassword('nouveau mot de passe');

    // Assert
    expect(auth.updateUser).toHaveBeenCalledExactlyOnceWith({ password: 'nouveau mot de passe' });
  });

  it('traduit reauthentication_needed en reauthentication_required, sans journal', async () => {
    // Arrange
    const { auth, provider } = fakeClient();
    auth.updateUser.mockResolvedValue({ error: apiError(400, 'reauthentication_needed') });

    // Act + Assert
    expect(await provider.updatePassword('nouveau', 'ancien')).toBe('reauthentication_required');
    expect(technicalOutput()).toBe('');
  });

  it.each([
    [400, 'current_password_mismatch'],
    [422, 'current_password_required'],
    [422, 'weak_password'],
  ])('traduit le refus %i %s en rejected, sans journal', async (status, code) => {
    // Arrange
    const { auth, provider } = fakeClient();
    auth.updateUser.mockResolvedValue({ error: apiError(status, code) });

    // Act + Assert
    expect(await provider.updatePassword('nouveau', 'ancien')).toBe('rejected');
    expect(technicalOutput()).toBe('');
  });

  it('ne journalise jamais les mots de passe', async () => {
    // Arrange
    const { auth, provider } = fakeClient();
    auth.updateUser.mockResolvedValue({ error: apiError(500, 'x') });

    // Act
    await provider.updatePassword('nouveau secret', 'ancien secret');

    // Assert
    expect(technicalOutput()).toContain('auth_provider_error');
    expect(technicalOutput()).not.toContain('secret');
  });
});

describe('listTotpFactors', () => {
  it('ne garde que les facteurs TOTP à identifiant UUID, en minuscules, avec leur état', async () => {
    // Arrange
    const { auth, provider } = fakeClient();
    auth.mfa.listFactors.mockResolvedValue({
      data: {
        all: [
          { id: FACTOR_ID, factor_type: 'totp', status: 'verified' },
          { id: '0190f0f0-0000-7000-8000-0000000000f3', factor_type: 'totp', status: 'unverified' },
          { id: '0190f0f0-0000-7000-8000-0000000000f4', factor_type: 'phone', status: 'verified' },
          { id: 'pas-un-uuid', factor_type: 'totp', status: 'verified' },
        ],
      },
      error: null,
    });

    // Act
    const factors = await provider.listTotpFactors();

    // Assert
    expect(factors).toEqual([
      { id: FACTOR_ID.toLowerCase(), verified: true },
      { id: '0190f0f0-0000-7000-8000-0000000000f3', verified: false },
    ]);
  });

  it('ne tient pour vérifié que le statut verified exact', async () => {
    // Arrange
    const { auth, provider } = fakeClient();
    auth.mfa.listFactors.mockResolvedValue({
      data: { all: [{ id: FACTOR_ID, factor_type: 'totp', status: 'Verified' }] },
      error: null,
    });

    // Act + Assert
    expect(await provider.listTotpFactors()).toEqual([
      { id: FACTOR_ID.toLowerCase(), verified: false },
    ]);
  });

  it('renvoie null, signalé sans détail, en cas d’erreur', async () => {
    // Arrange
    const { auth, provider } = fakeClient();
    auth.mfa.listFactors.mockResolvedValue({ data: null, error: apiError(500, 'x') });

    // Act + Assert
    expect(await provider.listTotpFactors()).toBeNull();
    expect(technicalOutput()).toContain('auth_provider_error');
    expect(technicalOutput()).not.toContain(INTERNAL);
  });
});

describe('enrollTotp', () => {
  it('crée un facteur TOTP au nom de Lueur et renvoie identifiant, QR code et secret', async () => {
    // Arrange
    const { auth, provider } = fakeClient();

    // Act
    const enrollment = await provider.enrollTotp();

    // Assert : le secret n'est jamais journalisé.
    expect(auth.mfa.enroll).toHaveBeenCalledExactlyOnceWith({
      factorType: 'totp',
      issuer: 'Lueur',
    });
    expect(enrollment).toEqual({
      factorId: FACTOR_ID.toLowerCase(),
      qrCodeSvg: '<svg/>',
      secret: TOTP_SECRET,
    });
    expect(technicalOutput()).toBe('');
  });

  it('retire le préfixe data: ajouté par @supabase/auth-js (sinon QR code cassé)', async () => {
    // Arrange : forme réellement renvoyée par la bibliothèque.
    const { auth, provider } = fakeClient();
    auth.mfa.enroll.mockResolvedValue({
      data: {
        id: FACTOR_ID,
        totp: { qr_code: 'data:image/svg+xml;utf-8,<svg/>', secret: TOTP_SECRET },
      },
      error: null,
    });

    // Act
    const enrollment = await provider.enrollTotp();

    // Assert : SVG brut, encodé une seule fois en adresse data: par l'interface.
    expect(enrollment?.qrCodeSvg).toBe('<svg/>');
  });

  it('renvoie null, signalé sans détail, en cas d’erreur', async () => {
    // Arrange
    const { auth, provider } = fakeClient();
    auth.mfa.enroll.mockResolvedValue({
      data: null,
      error: apiError(422, 'too_many_enrolled_mfa_factors'),
    });

    // Act + Assert
    expect(await provider.enrollTotp()).toBeNull();
    expect(technicalOutput()).toContain('auth_provider_error');
    expect(technicalOutput()).not.toContain(INTERNAL);
  });

  it('renvoie null pour un identifiant de facteur non UUID, sans journaliser le secret', async () => {
    // Arrange
    const { auth, provider } = fakeClient();
    auth.mfa.enroll.mockResolvedValue({
      data: { id: 'pas-un-uuid', totp: { qr_code: '<svg/>', secret: TOTP_SECRET } },
      error: null,
    });

    // Act + Assert
    expect(await provider.enrollTotp()).toBeNull();
    expect(technicalOutput()).not.toContain(TOTP_SECRET);
  });
});

describe('verifyTotp', () => {
  it('vérifie le code pour le facteur demandé', async () => {
    // Arrange
    const { auth, provider } = fakeClient();

    // Act + Assert
    expect(await provider.verifyTotp(FACTOR_ID, '123456')).toBe('verified');
    expect(auth.mfa.challengeAndVerify).toHaveBeenCalledExactlyOnceWith({
      factorId: FACTOR_ID,
      code: '123456',
    });
  });

  it.each([
    [422, 'mfa_verification_failed'],
    [400, 'mfa_factor_not_found'],
    [404, 'mfa_factor_not_found'],
  ])('traduit le refus %i %s en rejected, sans journal', async (status, code) => {
    // Arrange
    const { auth, provider } = fakeClient();
    auth.mfa.challengeAndVerify.mockResolvedValue({ error: apiError(status, code) });

    // Act + Assert
    expect(await provider.verifyTotp(FACTOR_ID, '123456')).toBe('rejected');
    expect(technicalOutput()).toBe('');
  });

  it.each<[string, AuthError]>([
    ['5xx', apiError(503, 'x')],
    ['réseau', new AuthRetryableFetchError(INTERNAL, 0)],
    // D4 : limite de GoTrue (par IP du serveur web), pas un code faux.
    ['429', apiError(429, 'over_request_rate_limit')],
  ])('traduit une panne (%s) en unavailable, signalée sans détail ni code', async (_n, error) => {
    // Arrange
    const { auth, provider } = fakeClient();
    auth.mfa.challengeAndVerify.mockResolvedValue({ error });

    // Act + Assert : une panne n'est jamais comptée comme un code faux.
    expect(await provider.verifyTotp(FACTOR_ID, '123456')).toBe('unavailable');
    expect(technicalOutput()).toContain('auth_provider_error');
    expect(technicalOutput()).not.toContain(INTERNAL);
    expect(technicalOutput()).not.toContain('123456');
  });
});

describe('unenrollFactor', () => {
  it('retire le facteur demandé', async () => {
    // Arrange
    const { auth, provider } = fakeClient();

    // Act + Assert
    expect(await provider.unenrollFactor(FACTOR_ID)).toBe(true);
    expect(auth.mfa.unenroll).toHaveBeenCalledExactlyOnceWith({ factorId: FACTOR_ID });
  });

  it('renvoie false, signalé sans détail, quand GoTrue refuse (aal2 exigé)', async () => {
    // Arrange
    const { auth, provider } = fakeClient();
    auth.mfa.unenroll.mockResolvedValue({ error: apiError(422, 'insufficient_aal') });

    // Act + Assert
    expect(await provider.unenrollFactor(FACTOR_ID)).toBe(false);
    expect(technicalOutput()).toContain('auth_provider_error');
    expect(technicalOutput()).not.toContain(INTERNAL);
  });
});

describe('refreshSession', () => {
  it('renouvelle la session puis relit les claims vérifiés', async () => {
    // Arrange
    const { auth, provider } = fakeClient();
    auth.getClaims.mockResolvedValue({
      data: { claims: { ...CONTEXT, sub: USER_ID, session_id: SESSION_ID, aal: 'aal1' } },
      error: null,
    });

    // Act
    const session = await provider.refreshSession();

    // Assert
    expect(auth.refreshSession).toHaveBeenCalledOnce();
    expect(auth.refreshSession.mock.invocationCallOrder[0] ?? Infinity).toBeLessThan(
      auth.getClaims.mock.invocationCallOrder[0] ?? 0,
    );
    expect(session).toMatchObject({ userId: USER_ID.toLowerCase(), assuranceLevel: 'aal1' });
  });

  it('renvoie null sans relire les claims quand le renouvellement échoue', async () => {
    // Arrange
    const { auth, provider } = fakeClient();
    auth.refreshSession.mockResolvedValue({ error: apiError(400, 'refresh_token_not_found') });

    // Act + Assert
    expect(await provider.refreshSession()).toBeNull();
    expect(auth.getClaims).not.toHaveBeenCalled();
    expect(technicalOutput()).toContain('auth_provider_error');
    expect(technicalOutput()).not.toContain(INTERNAL);
  });
});

describe('sessionWasRevoked', () => {
  /**
   * Client minimal : seul `auth.getUser` est appelé.
   *
   * @param error - Erreur renvoyée par `getUser`, ou `null`.
   * @returns Le client simulé.
   */
  function clientWithUserError(error: AuthError | null): LueurSupabaseClient {
    return {
      auth: { getUser: vi.fn(() => Promise.resolve({ data: { user: null }, error })) },
    } as unknown as LueurSupabaseClient;
  }

  it('vaut false quand la session existe encore', async () => {
    await expect(sessionWasRevoked(clientWithUserError(null))).resolves.toBe(false);
  });

  it.each<[string, AuthError]>([
    ['session supprimée (403 session_not_found)', apiError(403, 'session_not_found')],
    ['jeton refusé (401)', apiError(401, 'bad_jwt')],
    ['session retirée du client après le refus', new AuthSessionMissingError()],
  ])('vaut true : %s', async (_label, error) => {
    await expect(sessionWasRevoked(clientWithUserError(error))).resolves.toBe(true);
  });

  it.each<[string, AuthError]>([
    ['panne de GoTrue (500)', apiError(500, 'unexpected_failure')],
    ['réseau injoignable', new AuthRetryableFetchError(INTERNAL, 0)],
    ['limite par IP (429)', apiError(429, 'over_request_rate_limit')],
  ])('vaut false (refus fermé par l’appelant) : %s', async (_label, error) => {
    await expect(sessionWasRevoked(clientWithUserError(error))).resolves.toBe(false);
  });
});
