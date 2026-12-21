/**
 * Tests du cas d'usage de la suppression du compte (ADR 0049), avec les
 * doublures des appareils et de l'authentification (aucun réseau, aucune
 * base, aucun appel à Supabase Auth).
 *
 * Règles protégées (ordre des contrôles et refus fermé) :
 * - entrée invalide (confirmation inexacte, mot de passe absent, clé
 *   inconnue…) → `invalid_input` sans AUCUN appel de port ;
 * - sans session → `not_signed_in` ; compte MFA en `aal1` → `mfa_required` ;
 *   état MFA illisible → `unavailable` ; rien d'autre n'est appelé ;
 * - email illisible AVANT la réauthentification → `unavailable`, sans
 *   réauthentification, sans suppression, sans email ;
 * - chaque refus de `reauthenticateWithPassword` (code exigé, mot de passe
 *   faux, verrou, panne) est renvoyé tel quel, sans appel de suppression ;
 * - réponse de la base : `refused` → `device_not_verified` ;
 *   `reauthentication_required` et `failed` → `unavailable` ; aucun email
 *   dans ces cas ;
 * - succès : alerte `account_deleted` envoyée UNE fois, APRÈS la réponse
 *   `deleted` de la base, à l'adresse lue AVANT (l'API admin ne connaît plus
 *   le compte ensuite), sans compteur (hors plafond) ;
 * - un échec d'envoi de l'email ne change pas le résultat `deleted` ;
 * - une erreur inattendue du port de suppression est propagée (pas un succès
 *   silencieux).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Mocked } from '../../auth/application/test-doubles';
import {
  KNOWN_FACTOR_ID,
  lockKey,
  TEST_CONTEXT,
  TEST_EMAIL,
  TEST_SESSION,
} from '../../auth/application/test-doubles';
import { createDeviceDoubles, type DeviceDoubles } from '../../devices/application/test-doubles';
import { deleteOwnAccount } from './account-deletion';
import type { AccountDeletionDependencies, AccountRemovalResult, AccountRemover } from './ports';

/** Mot de passe saisi (jamais réel). */
const PASSWORD = 'une phrase de passe de test';
/** Code TOTP saisi. */
const CODE = '123456';
/** Demande valide d'un compte sans MFA. */
const VALID_INPUT = { confirmation: 'SUPPRIMER', currentPassword: PASSWORD } as const;
/** Appel de la fonction SQL de suppression, tel qu'écrit dans le journal. */
const REMOVE_CALL = 'accounts.deleteOwnAccount';
/** Lecture de l'appareil courant, telle qu'écrite dans le journal. */
const DEVICE_CALL = 'accounts.currentDeviceIsVerified';
/** Appel du mailer pour l'alerte de suppression. */
const MAIL_CALL = 'mail account_deleted';

let doubles: DeviceDoubles;
/** Réponse réglée de la fausse fonction SQL. */
let removalResult: AccountRemovalResult;
/** Réponse réglée de la lecture de l'appareil courant (null : panne). */
let deviceVerified: boolean | null;
let accounts: Mocked<AccountRemover>;
let dependencies: AccountDeletionDependencies;

beforeEach(() => {
  doubles = createDeviceDoubles();
  removalResult = 'deleted';
  deviceVerified = true;
  accounts = {
    currentDeviceIsVerified: vi.fn(() => {
      doubles.calls.push(DEVICE_CALL);
      return Promise.resolve(deviceVerified);
    }),
    deleteOwnAccount: vi.fn(() => {
      doubles.calls.push(REMOVE_CALL);
      return Promise.resolve(removalResult);
    }),
  };
  dependencies = { devices: doubles.dependencies, accounts };
});

/**
 * Lance le cas d'usage avec les dépendances du test.
 *
 * @param input - Corps de la requête.
 * @returns Le résultat du cas d'usage.
 */
function run(input: unknown = VALID_INPUT): ReturnType<typeof deleteOwnAccount> {
  return deleteOwnAccount(dependencies, TEST_CONTEXT, input);
}

/** Compte avec MFA (facteur connu) et session `aal2`. */
function useMfaAccount(): void {
  doubles.auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];
  doubles.auth.settings.currentSession = { ...TEST_SESSION, assuranceLevel: 'aal2' };
}

/**
 * Vérifie qu'aucune suppression n'a été demandée et qu'aucun email n'est parti.
 */
function expectNothingDeleted(): void {
  expect(accounts.deleteOwnAccount).not.toHaveBeenCalled();
  expect(doubles.auth.sentMails).toEqual([]);
}

describe('deleteOwnAccount : validation de l’entrée', () => {
  it.each([
    ['vide', {}],
    ['confirmation en minuscules', { ...VALID_INPUT, confirmation: 'supprimer' }],
    ['autre mot de confirmation', { ...VALID_INPUT, confirmation: 'OUI' }],
    ['confirmation absente', { currentPassword: PASSWORD }],
    ['mot de passe absent', { confirmation: 'SUPPRIMER' }],
    ['mot de passe vide', { ...VALID_INPUT, currentPassword: '' }],
    ['code mal formé', { ...VALID_INPUT, code: '12ab56' }],
    ['identité glissée dans le corps', { ...VALID_INPUT, userId: TEST_SESSION.userId }],
    ['non objet', 'SUPPRIMER'],
    ['null', null],
  ])('refuse une entrée invalide (%s) sans appeler aucun port', async (_label, input) => {
    // Act
    const result = await run(input);

    // Assert
    expect(result).toEqual({ outcome: 'invalid_input' });
    expect(doubles.calls).toEqual([]);
    expectNothingDeleted();
  });
});

describe('deleteOwnAccount : contrôles communs (session, étape MFA)', () => {
  it('refuse sans session (not_signed_in), sans appeler aucun autre port', async () => {
    // Arrange
    doubles.auth.settings.currentSession = null;

    // Act
    const result = await run();

    // Assert
    expect(result).toEqual({ outcome: 'not_signed_in' });
    expect(doubles.calls).toEqual(['auth.getVerifiedSession']);
    expectNothingDeleted();
  });

  it('refuse un compte MFA en aal1 (mfa_required), sans lire l’email ni réauthentifier', async () => {
    // Arrange : facteur connu, session restée en aal1.
    doubles.auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];

    // Act
    const result = await run({ ...VALID_INPUT, code: CODE });

    // Assert
    expect(result).toEqual({ outcome: 'mfa_required' });
    expect(doubles.calls).not.toContain('admin.getEmail');
    expect(doubles.proofSessions.open).not.toHaveBeenCalled();
    expectNothingDeleted();
  });

  it('refuse (unavailable) si l’état de la MFA est illisible : refus fermé', async () => {
    // Arrange
    doubles.auth.settings.totpFactors = null;

    // Act
    const result = await run();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.calls).toEqual(['auth.getVerifiedSession', 'auth.listTotpFactors']);
    expectNothingDeleted();
  });
});

describe('deleteOwnAccount : appareil vérifié avant tout secret (relecture N4)', () => {
  it('appareil non vérifié : device_not_verified, sans lire l’email ni essayer le mot de passe', async () => {
    // Arrange
    deviceVerified = false;

    // Act
    const result = await run();

    // Assert : aucun compteur consommé, aucune session de preuve, aucune suppression.
    expect(result).toEqual({ outcome: 'device_not_verified' });
    expect(doubles.calls.at(-1)).toBe(DEVICE_CALL);
    expect(doubles.calls).not.toContain('admin.getEmail');
    expect(doubles.calls.some((call) => call.startsWith('limiter.'))).toBe(false);
    expect(doubles.proofSessions.open).not.toHaveBeenCalled();
    expectNothingDeleted();
  });

  it('lecture de l’appareil en panne : unavailable (refus fermé), sans essayer le mot de passe', async () => {
    // Arrange
    deviceVerified = null;

    // Act
    const result = await run();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.proofSessions.open).not.toHaveBeenCalled();
    expectNothingDeleted();
  });

  it('lit l’appareil après la session et avant l’email', async () => {
    // Act
    await run();

    // Assert
    const deviceIndex = doubles.calls.indexOf(DEVICE_CALL);
    expect(deviceIndex).toBeGreaterThan(doubles.calls.indexOf('auth.getVerifiedSession'));
    expect(deviceIndex).toBeLessThan(doubles.calls.indexOf('admin.getEmail'));
  });
});

describe('deleteOwnAccount : adresse email lue avant tout', () => {
  it('email illisible : unavailable, sans réauthentification ni suppression', async () => {
    // Arrange
    doubles.auth.settings.email = null;

    // Act
    const result = await run();

    // Assert : la seule lecture de l'email, puis plus rien.
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.calls.at(-1)).toBe('admin.getEmail');
    expect(doubles.calls.filter((call) => call === 'admin.getEmail')).toHaveLength(1);
    expect(doubles.calls.some((call) => call.startsWith('limiter.'))).toBe(false);
    expect(doubles.proofSessions.open).not.toHaveBeenCalled();
    expect(doubles.reauthentications.record).not.toHaveBeenCalled();
    expectNothingDeleted();
  });
});

describe('deleteOwnAccount : refus de la réauthentification propagés tels quels', () => {
  it('compte MFA sans code : code_required, sans suppression', async () => {
    // Arrange
    useMfaAccount();

    // Act
    const result = await run();

    // Assert
    expect(result).toEqual({ outcome: 'code_required' });
    expectNothingDeleted();
  });

  it('mot de passe faux : rejected, sans suppression', async () => {
    // Arrange
    doubles.settings.proofOutcome = 'rejected';

    // Act
    const result = await run();

    // Assert
    expect(result).toEqual({ outcome: 'rejected' });
    expectNothingDeleted();
  });

  it('code TOTP rejoué : rejected, sans suppression', async () => {
    // Arrange
    useMfaAccount();
    doubles.auth.settings.claimResult = 'replayed';

    // Act
    const result = await run({ ...VALID_INPUT, code: CODE });

    // Assert
    expect(result).toEqual({ outcome: 'rejected' });
    expectNothingDeleted();
  });

  it('compteur de connexion verrouillé : throttled, sans suppression', async () => {
    // Arrange
    doubles.auth.settings.locked.add(lockKey('sign_in', 'identifier', `email:${TEST_EMAIL}`));

    // Act
    const result = await run();

    // Assert
    expect(result).toEqual({ outcome: 'throttled' });
    expect(doubles.proofSessions.open).not.toHaveBeenCalled();
    expectNothingDeleted();
  });

  it('Supabase Auth en panne : unavailable, sans suppression', async () => {
    // Arrange
    doubles.settings.proofOutcome = 'unavailable';

    // Act
    const result = await run();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expectNothingDeleted();
  });

  it('preuve refusée par la base : unavailable, sans suppression', async () => {
    // Arrange
    doubles.settings.recordResult = 'refused';

    // Act
    const result = await run();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expectNothingDeleted();
  });
});

describe('deleteOwnAccount : décision de la base', () => {
  it('session sans appareil vérifié (refused) : device_not_verified, aucun email', async () => {
    // Arrange
    removalResult = 'refused';

    // Act
    const result = await run();

    // Assert
    expect(result).toEqual({ outcome: 'device_not_verified' });
    expect(accounts.deleteOwnAccount).toHaveBeenCalledOnce();
    expect(doubles.auth.sentMails).toEqual([]);
  });

  it.each(['reauthentication_required', 'failed'] as const)(
    'base qui répond %s : unavailable, aucun email',
    async (response) => {
      // Arrange
      removalResult = response;

      // Act
      const result = await run();

      // Assert
      expect(result).toEqual({ outcome: 'unavailable' });
      expect(doubles.auth.sentMails).toEqual([]);
      expect(doubles.calls).not.toContain(MAIL_CALL);
    },
  );

  it('propage une erreur inattendue du port de suppression, sans email', async () => {
    // Arrange
    accounts.deleteOwnAccount.mockRejectedValueOnce(new Error('inattendue'));

    // Act + Assert
    await expect(run()).rejects.toThrow('inattendue');
    expect(doubles.auth.sentMails).toEqual([]);
  });
});

describe('deleteOwnAccount : succès', () => {
  it('réauthentifie, supprime, puis envoie une seule alerte account_deleted', async () => {
    // Act
    const result = await run();

    // Assert : ordre email → réauthentification → base → alerte.
    expect(result).toEqual({ outcome: 'deleted' });
    const order = [
      'admin.getEmail',
      'proof.open',
      'reauthentications.record',
      REMOVE_CALL,
      MAIL_CALL,
    ].map((call) => doubles.calls.indexOf(call));
    expect(
      order.every((index) => index >= 0),
      doubles.calls.join(' | '),
    ).toBe(true);
    expect([...order].sort((left, right) => left - right)).toEqual(order);
    expect(doubles.calls.filter((call) => call === MAIL_CALL)).toHaveLength(1);
    expect(doubles.auth.sentMails).toEqual([{ to: TEST_EMAIL, notice: 'account_deleted' }]);
    // Hors plafond : aucun compteur security_email consommé.
    expect(doubles.calls.some((call) => call.includes('security_email/'))).toBe(false);
  });

  it('envoie l’alerte à l’adresse lue AVANT la suppression (le compte n’existe plus ensuite)', async () => {
    // Arrange : l'API admin ne connaît plus le compte une fois supprimé.
    doubles.auth.administration.getEmail.mockImplementation(() => {
      doubles.calls.push('admin.getEmail');
      return Promise.resolve(doubles.calls.includes(REMOVE_CALL) ? null : TEST_EMAIL);
    });

    // Act
    const result = await run();

    // Assert : l'adresse n'est pas relue après la suppression.
    expect(result).toEqual({ outcome: 'deleted' });
    expect(doubles.auth.sentMails).toEqual([{ to: TEST_EMAIL, notice: 'account_deleted' }]);
    expect(doubles.calls.slice(doubles.calls.indexOf(REMOVE_CALL))).toEqual([
      REMOVE_CALL,
      MAIL_CALL,
    ]);
  });

  it('accepte un compte MFA en aal2 avec son code', async () => {
    // Arrange
    useMfaAccount();

    // Act
    const result = await run({ ...VALID_INPUT, code: CODE });

    // Assert
    expect(result).toEqual({ outcome: 'deleted' });
    expect(doubles.proofSessions.open).toHaveBeenCalledWith(TEST_EMAIL, PASSWORD, {
      factorId: KNOWN_FACTOR_ID,
      code: CODE,
    });
    expect(doubles.auth.sentMails).toEqual([{ to: TEST_EMAIL, notice: 'account_deleted' }]);
  });

  it('renvoie deleted même si l’email ne part pas (la suppression est faite)', async () => {
    // Arrange : SMTP en échec (le mailer renvoie false, il ne lève jamais).
    const send = vi.fn(() => Promise.resolve(false));
    dependencies = {
      accounts,
      devices: {
        ...doubles.dependencies,
        auth: { ...doubles.dependencies.auth, mailer: { send } },
      },
    };

    // Act
    const result = await run();

    // Assert
    expect(result).toEqual({ outcome: 'deleted' });
    expect(send).toHaveBeenCalledExactlyOnceWith(TEST_EMAIL, 'account_deleted');
  });
});
