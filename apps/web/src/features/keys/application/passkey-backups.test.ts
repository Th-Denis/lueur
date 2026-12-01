/**
 * Tests des cas d'usage des sauvegardes de clés par passkey (ADR 0032, PR 2 et 3),
 * avec des doublures des ports (aucun réseau, aucune base, aucune crypto).
 *
 * Règles protégées :
 * - enregistrement et retrait : session vérifiée, étape MFA, compteur
 *   `passkey_backup_change` par IP SEULEMENT (le compteur par compte est tenu
 *   par la base), dans cet ordre, AVANT toute lecture ou écriture des
 *   passkeys ; compteur indisponible : refus fermé (`unavailable`) ;
 * - le compte et la session transmis à la base sont ceux de la SESSION,
 *   jamais une donnée du client ;
 * - enregistrement : la clé publique de signature envoyée doit être celle du
 *   jeu ACTIF du compte ; sinon (jeu absent ou différent) `stale_keys`, sans
 *   aucun appel d'écriture ; l'identifiant du jeu transmis est celui lu en
 *   base, pas une donnée du client ;
 * - chaque résultat de la base est traduit en une issue fermée ;
 * - email d'alerte `passkey_added` / `passkey_removed` APRÈS une écriture
 *   effective seulement, jamais sur un refus ni sur un retrait sans effet
 *   (`absent`), jamais bloquant ;
 * - liste : session et MFA, sans compteur (lecture seule), aucun email ;
 * - remise à un nouvel appareil (PR 3) : session, MFA, compteur
 *   `key_backup_delivery` par IP (le MÊME que la phrase ; jamais
 *   `passkey_backup_change`), état des clés (aucune clé : `no_keys` ;
 *   appareil déjà vérifié : `already_verified`), puis remise pour le compte
 *   et la session de la SESSION ; email `key_backup_delivered` APRÈS une
 *   remise effective seulement, jamais plafonné ; les clés publiques rendues
 *   sont celles du jeu ACTIF lu côté serveur (contrôle N4 du navigateur) ;
 * - erreur inattendue d'un port : propagée, jamais avalée.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  KNOWN_FACTOR_ID,
  lockKey,
  TEST_CONTEXT,
  TEST_EMAIL,
  TEST_SESSION,
} from '../../auth/application/test-doubles';
import type { Mocked } from '../../auth/application/test-doubles';
import {
  deliverPasskeyBackupToDevice,
  listPasskeyBackups,
  registerPasskeyBackup,
  removePasskeyBackup,
  type PasskeyBackupInput,
  type PasskeyBackupStore,
  type PasskeyBackupSummary,
  type PasskeyDependencies,
  type PasskeyWriteResult,
} from './passkey-backups';
import {
  createKeyDoubles,
  ENCRYPTION_KEY,
  NO_KEYS,
  OTHER_KEY,
  publishedStatus,
  SIGNING_KEY,
  type KeyDoubles,
} from './test-doubles';

/** Identifiant du jeu de clés actif, tel que lu en base. */
const ACTIVE_KEY_ID = '0190f0f0-0000-7000-8000-0000000000c1';
/** Identifiant de passkey de test (base64url de 16 octets). */
const CREDENTIAL_ID = 'AAECAwQFBgcICQoLDA0ODw';

/** Entrée valide : enveloppe de 169 octets, clé du jeu actif. */
const INPUT: PasskeyBackupInput = {
  credentialId: CREDENTIAL_ID,
  envelope: new Uint8Array(169).fill(4),
  signingPublicKey: SIGNING_KEY,
};

/** Passkey listée par la fausse base. */
const LISTED: PasskeyBackupSummary = {
  credentialId: CREDENTIAL_ID,
  createdAt: '2026-12-01T09:00:00.000Z',
  lastUsedAt: null,
  forActiveKeySet: true,
};

/** Enveloppe remise par la fausse base (169 octets). */
const DELIVERED_ENVELOPE = new Uint8Array(169).fill(8);

/** Contrôles attendus avant la remise par passkey (IP seulement). */
const DELIVERY_AUTHORIZE_CALLS = [
  'auth.getVerifiedSession',
  'auth.listTotpFactors',
  `limiter.consume key_backup_delivery/ip/ip:${TEST_CONTEXT.clientIp}`,
] as const;

/** Contrôles attendus avant toute écriture (IP seulement). */
const CHANGE_AUTHORIZE_CALLS = [
  'auth.getVerifiedSession',
  'auth.listTotpFactors',
  `limiter.consume passkey_backup_change/ip/ip:${TEST_CONTEXT.clientIp}`,
] as const;

/** Réglages de la fausse base des passkeys. */
interface PasskeySettings {
  activeKeySet: Awaited<ReturnType<PasskeyBackupStore['activeKeySet']>>;
  registerResult: PasskeyWriteResult;
  removeResult: Awaited<ReturnType<PasskeyBackupStore['remove']>>;
  listResult: Awaited<ReturnType<PasskeyBackupStore['list']>>;
  deliverResult: Awaited<ReturnType<PasskeyBackupStore['deliver']>>;
}

let doubles: KeyDoubles;
let settings: PasskeySettings;
let passkeys: Mocked<PasskeyBackupStore>;
let dependencies: PasskeyDependencies;

beforeEach(() => {
  doubles = createKeyDoubles();
  settings = {
    activeKeySet: { id: ACTIVE_KEY_ID, signingPublicKey: SIGNING_KEY },
    registerResult: 'ok',
    removeResult: 'removed',
    listResult: [LISTED],
    deliverResult: { status: 'delivered', envelope: DELIVERED_ENVELOPE },
  };
  const { calls } = doubles;
  passkeys = {
    activeKeySet: vi.fn(() => {
      calls.push('passkeys.activeKeySet');
      return Promise.resolve(settings.activeKeySet);
    }),
    register: vi.fn(() => {
      calls.push('passkeys.register');
      return Promise.resolve(settings.registerResult);
    }),
    remove: vi.fn(() => {
      calls.push('passkeys.remove');
      return Promise.resolve(settings.removeResult);
    }),
    deliver: vi.fn(() => {
      calls.push('passkeys.deliver');
      return Promise.resolve(settings.deliverResult);
    }),
    list: vi.fn(() => {
      calls.push('passkeys.list');
      return Promise.resolve(settings.listResult);
    }),
  };
  dependencies = { ...doubles.dependencies, passkeys };
  // Journal technique (security_mail_capped…) capturé, jamais affiché.
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * Indique si une opération sur les passkeys a eu lieu.
 *
 * @returns `true` si le magasin a été appelé.
 */
function touchedPasskeys(): boolean {
  return doubles.calls.some((call) => call.startsWith('passkeys.'));
}

/**
 * Indique si l'adresse a été lue ou un email envoyé.
 *
 * @returns `true` si le titulaire a été contacté.
 */
function contactedHolder(): boolean {
  return doubles.calls.some((call) => call === 'admin.getEmail' || call.startsWith('mail '));
}

/**
 * Contrôles communs aux deux écritures : chaque refus arrête tout avant le
 * magasin et sans email.
 *
 * @param run - Lance l'opération testée.
 */
function describeCommonRefusals(run: () => Promise<{ outcome: string }>): void {
  it('refuse sans session, sans rien compter, lire ni envoyer', async () => {
    // Arrange
    doubles.auth.settings.currentSession = null;

    // Act
    const result = await run();

    // Assert
    expect(result).toEqual({ outcome: 'not_signed_in' });
    expect(doubles.calls).toEqual(['auth.getVerifiedSession']);
  });

  it('exige l’étape MFA d’une session aal1 dont le compte a un facteur connu, avant tout comptage', async () => {
    // Arrange
    doubles.auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];

    // Act
    const result = await run();

    // Assert
    expect(result).toEqual({ outcome: 'mfa_required' });
    expect(doubles.calls.some((call) => call.startsWith('limiter.'))).toBe(false);
    expect(touchedPasskeys()).toBe(false);
    expect(contactedHolder()).toBe(false);
  });

  it('laisse passer une session aal2 avec un facteur connu', async () => {
    // Arrange
    doubles.auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];
    doubles.auth.settings.currentSession = { ...TEST_SESSION, assuranceLevel: 'aal2' };

    // Act
    const result = await run();

    // Assert
    expect(['registered', 'removed']).toContain(result.outcome);
  });

  it('refuse (indisponible) si l’état MFA est illisible, sans comptage', async () => {
    // Arrange
    doubles.auth.settings.totpFactors = null;

    // Act
    const result = await run();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.calls.some((call) => call.startsWith('limiter.'))).toBe(false);
    expect(touchedPasskeys()).toBe(false);
  });

  it('refuse une IP verrouillée sans toucher aux passkeys ni prévenir', async () => {
    // Arrange
    doubles.auth.settings.locked.add(
      lockKey('passkey_backup_change', 'ip', `ip:${TEST_CONTEXT.clientIp}`),
    );

    // Act
    const result = await run();

    // Assert
    expect(result).toEqual({ outcome: 'throttled' });
    expect(doubles.calls).toEqual(CHANGE_AUTHORIZE_CALLS);
  });

  it('refuse (indisponible) si le compteur est en panne, sans toucher aux passkeys (refus fermé)', async () => {
    // Arrange
    doubles.auth.settings.limiterFailsOn = 'consume';

    // Act
    const result = await run();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(touchedPasskeys()).toBe(false);
    expect(contactedHolder()).toBe(false);
  });

  it('ne compte que l’IP : jamais de compteur par compte côté serveur web (tenu en base)', async () => {
    // Act
    await run();

    // Assert : avant le magasin, un seul compteur, celui de l'IP.
    const beforeStore = doubles.calls.slice(
      0,
      doubles.calls.findIndex((call) => call.startsWith('passkeys.')),
    );
    expect(beforeStore.filter((call) => call.startsWith('limiter.'))).toEqual([
      `limiter.consume passkey_backup_change/ip/ip:${TEST_CONTEXT.clientIp}`,
    ]);
    expect(doubles.calls.some((call) => call.includes('device_verification'))).toBe(false);
  });
}

describe('registerPasskeyBackup', () => {
  /**
   * Enregistre l'entrée de test.
   *
   * @param input - Entrée (par défaut, valide).
   * @returns L'issue.
   */
  function register(input: PasskeyBackupInput = INPUT) {
    return registerPasskeyBackup(dependencies, TEST_CONTEXT, input);
  }

  it('contrôle, lit le jeu actif, écrit PUIS prévient le titulaire, dans cet ordre', async () => {
    // Act
    const result = await register();

    // Assert
    expect(result).toEqual({ outcome: 'registered' });
    expect(doubles.calls).toEqual([
      ...CHANGE_AUTHORIZE_CALLS,
      'passkeys.activeKeySet',
      'passkeys.register',
      'admin.getEmail',
      'mail passkey_added',
    ]);
    expect(doubles.auth.sentMails).toEqual([{ to: TEST_EMAIL, notice: 'passkey_added' }]);
  });

  it('écrit pour le compte et la session de la SESSION, avec le jeu actif lu en base', async () => {
    // Act
    await register();

    // Assert
    expect(passkeys.activeKeySet).toHaveBeenCalledExactlyOnceWith(TEST_SESSION.userId);
    expect(passkeys.register).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION.userId,
      TEST_SESSION.sessionId,
      CREDENTIAL_ID,
      INPUT.envelope,
      ACTIVE_KEY_ID,
    );
  });

  it('refuse (stale_keys) une enveloppe d’un AUTRE jeu de clés, sans écrire ni prévenir', async () => {
    // Act
    const result = await register({ ...INPUT, signingPublicKey: OTHER_KEY });

    // Assert
    expect(result).toEqual({ outcome: 'stale_keys' });
    expect(passkeys.register).not.toHaveBeenCalled();
    expect(contactedHolder()).toBe(false);
  });

  it('refuse (stale_keys) une clé de taille différente qui commence comme la clé active', async () => {
    // Arrange : préfixe identique, un octet de plus.
    const longer = new Uint8Array(33).fill(2);

    // Act
    const result = await register({ ...INPUT, signingPublicKey: longer });

    // Assert
    expect(result).toEqual({ outcome: 'stale_keys' });
    expect(passkeys.register).not.toHaveBeenCalled();
  });

  it('refuse (stale_keys) une clé qui ne diffère que d’un bit, sans écrire', async () => {
    // Arrange
    const flipped = SIGNING_KEY.slice();
    flipped[31] = (flipped[31] ?? 0) ^ 0x01;

    // Act
    const result = await register({ ...INPUT, signingPublicKey: flipped });

    // Assert
    expect(result).toEqual({ outcome: 'stale_keys' });
    expect(passkeys.register).not.toHaveBeenCalled();
  });

  it('refuse (stale_keys) un compte sans jeu de clés actif, sans écrire ni prévenir', async () => {
    // Arrange
    settings.activeKeySet = null;

    // Act
    const result = await register();

    // Assert
    expect(result).toEqual({ outcome: 'stale_keys' });
    expect(passkeys.register).not.toHaveBeenCalled();
    expect(contactedHolder()).toBe(false);
  });

  it('refuse (indisponible) si le jeu actif est illisible, sans écrire ni prévenir', async () => {
    // Arrange
    settings.activeKeySet = 'failed';

    // Act
    const result = await register();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(passkeys.register).not.toHaveBeenCalled();
    expect(contactedHolder()).toBe(false);
  });

  it.each([
    ['limit_reached', 'limit_reached'],
    ['throttled', 'throttled'],
    ['stale_keys', 'stale_keys'],
    ['forbidden', 'not_verified'],
    ['failed', 'unavailable'],
  ] as const)('base %s : %s, sans lire l’adresse ni envoyer d’email', async (stored, expected) => {
    // Arrange
    settings.registerResult = stored;

    // Act
    const result = await register();

    // Assert
    expect(result).toEqual({ outcome: expected });
    expect(contactedHolder()).toBe(false);
    expect(doubles.calls.at(-1)).toBe('passkeys.register');
  });

  it('enregistre même si l’email n’a pas pu partir (jamais bloquant)', async () => {
    // Arrange
    vi.spyOn(doubles.dependencies.auth.mailer, 'send').mockResolvedValueOnce(false);

    // Act
    const result = await register();

    // Assert
    expect(result).toEqual({ outcome: 'registered' });
  });

  it('l’alerte d’ajout n’est jamais plafonnée : email même plafond « atteint » (relecture B1)', async () => {
    // Arrange : un plafond security_email verrouillé ne doit rien empêcher.
    doubles.auth.settings.locked.add(
      lockKey('security_email', 'identifier', `account:${TEST_SESSION.userId}:passkey_added`),
    );

    // Act
    const result = await register();

    // Assert
    expect(result).toEqual({ outcome: 'registered' });
    expect(doubles.auth.sentMails).toHaveLength(1);
  });

  it('propage une erreur inattendue du magasin, sans prévenir', async () => {
    // Arrange
    passkeys.register.mockRejectedValueOnce(new Error('inattendue'));

    // Act + Assert
    await expect(register()).rejects.toThrow('inattendue');
    expect(contactedHolder()).toBe(false);
  });

  describeCommonRefusals(() => register());
});

describe('removePasskeyBackup', () => {
  /**
   * Retire la passkey de test.
   *
   * @returns L'issue.
   */
  function remove() {
    return removePasskeyBackup(dependencies, TEST_CONTEXT, CREDENTIAL_ID);
  }

  it('contrôle, retire PUIS prévient le titulaire, dans cet ordre', async () => {
    // Act
    const result = await remove();

    // Assert
    expect(result).toEqual({ outcome: 'removed' });
    expect(doubles.calls).toEqual([
      ...CHANGE_AUTHORIZE_CALLS,
      'passkeys.remove',
      'admin.getEmail',
      'mail passkey_removed',
    ]);
    expect(doubles.auth.sentMails).toEqual([{ to: TEST_EMAIL, notice: 'passkey_removed' }]);
  });

  it('retire pour le compte et la session de la SESSION', async () => {
    // Act
    await remove();

    // Assert
    expect(passkeys.remove).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION.userId,
      TEST_SESSION.sessionId,
      CREDENTIAL_ID,
    );
  });

  it('passkey absente : même issue « removed », SANS email (idempotent)', async () => {
    // Arrange
    settings.removeResult = 'absent';

    // Act
    const result = await remove();

    // Assert
    expect(result).toEqual({ outcome: 'removed' });
    expect(contactedHolder()).toBe(false);
  });

  it.each([
    ['throttled', 'throttled'],
    ['forbidden', 'not_verified'],
    ['failed', 'unavailable'],
  ] as const)('base %s : %s, sans email', async (stored, expected) => {
    // Arrange
    settings.removeResult = stored;

    // Act
    const result = await remove();

    // Assert
    expect(result).toEqual({ outcome: expected });
    expect(contactedHolder()).toBe(false);
  });

  it('propage une erreur inattendue du magasin, sans prévenir', async () => {
    // Arrange
    passkeys.remove.mockRejectedValueOnce(new Error('inattendue'));

    // Act + Assert
    await expect(remove()).rejects.toThrow('inattendue');
    expect(contactedHolder()).toBe(false);
  });

  describeCommonRefusals(() => remove());
});

describe('listPasskeyBackups', () => {
  /**
   * Liste les passkeys.
   *
   * @returns L'issue.
   */
  function list() {
    return listPasskeyBackups(dependencies);
  }

  it('liste les passkeys du compte et de la session de la SESSION, sans compteur ni email', async () => {
    // Act
    const result = await list();

    // Assert
    expect(result).toEqual({ outcome: 'listed', passkeys: [LISTED] });
    expect(passkeys.list).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION.userId,
      TEST_SESSION.sessionId,
    );
    expect(doubles.calls).toEqual([
      'auth.getVerifiedSession',
      'auth.listTotpFactors',
      'passkeys.list',
    ]);
  });

  it('refuse sans session, sans lire la base', async () => {
    // Arrange
    doubles.auth.settings.currentSession = null;

    // Act
    const result = await list();

    // Assert
    expect(result).toEqual({ outcome: 'not_signed_in' });
    expect(touchedPasskeys()).toBe(false);
  });

  it('exige l’étape MFA, sans lire la base', async () => {
    // Arrange
    doubles.auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];

    // Act
    const result = await list();

    // Assert
    expect(result).toEqual({ outcome: 'mfa_required' });
    expect(touchedPasskeys()).toBe(false);
  });

  it.each([
    ['forbidden', 'not_verified'],
    ['failed', 'unavailable'],
  ] as const)('base %s : %s', async (stored, expected) => {
    // Arrange
    settings.listResult = stored;

    // Act
    const result = await list();

    // Assert
    expect(result).toEqual({ outcome: expected });
  });
});

describe('deliverPasskeyBackupToDevice', () => {
  /**
   * Demande l'enveloppe de la passkey de test.
   *
   * @returns L'issue.
   */
  function deliver() {
    return deliverPasskeyBackupToDevice(dependencies, TEST_CONTEXT, CREDENTIAL_ID);
  }

  beforeEach(() => {
    // Nouvel appareil : jeu publié, appareil de la session non vérifié.
    doubles.settings.status = publishedStatus();
  });

  it('contrôle, lit l’état, remet l’enveloppe PUIS prévient le titulaire, dans cet ordre', async () => {
    // Act
    const result = await deliver();

    // Assert
    expect(result).toEqual({
      outcome: 'delivered',
      backup: {
        envelope: DELIVERED_ENVELOPE,
        signingPublicKey: SIGNING_KEY,
        encryptionPublicKey: ENCRYPTION_KEY,
      },
    });
    expect(doubles.calls).toEqual([
      ...DELIVERY_AUTHORIZE_CALLS,
      'keys.getStatus',
      'passkeys.deliver',
      'admin.getEmail',
      'mail key_backup_delivered',
    ]);
    expect(doubles.auth.sentMails).toEqual([{ to: TEST_EMAIL, notice: 'key_backup_delivered' }]);
  });

  it('remet l’enveloppe au compte et à la session de la SESSION, pour la passkey demandée', async () => {
    // Act
    await deliver();

    // Assert
    expect(doubles.keys.getStatus).toHaveBeenCalledExactlyOnceWith(TEST_SESSION);
    expect(passkeys.deliver).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION.userId,
      TEST_SESSION.sessionId,
      CREDENTIAL_ID,
    );
  });

  it('rend les clés publiques du jeu ACTIF lu côté serveur (contrôle N4 du navigateur)', async () => {
    // Arrange : le jeu actif a d'autres clés que les constantes du test.
    const activeSigning = new Uint8Array(32).fill(0x31);
    const activeEncryption = new Uint8Array(32).fill(0x32);
    doubles.settings.status = publishedStatus({
      activeSigningPublicKey: activeSigning,
      activeEncryptionPublicKey: activeEncryption,
    });

    // Act
    const result = await deliver();

    // Assert
    expect(result).toEqual({
      outcome: 'delivered',
      backup: {
        envelope: DELIVERED_ENVELOPE,
        signingPublicKey: activeSigning,
        encryptionPublicKey: activeEncryption,
      },
    });
  });

  it('ne compte que key_backup_delivery par IP : même compteur que la phrase, jamais passkey_backup_change', async () => {
    // Act
    await deliver();

    // Assert
    expect(doubles.calls.filter((call) => call.startsWith('limiter.'))).toEqual([
      `limiter.consume key_backup_delivery/ip/ip:${TEST_CONTEXT.clientIp}`,
    ]);
  });

  it('l’alerte de remise n’est jamais plafonnée : email même compteur security_email verrouillé', async () => {
    // Arrange
    doubles.auth.settings.locked.add(
      lockKey(
        'security_email',
        'identifier',
        `account:${TEST_SESSION.userId}:key_backup_delivered`,
      ),
    );

    // Act
    const result = await deliver();

    // Assert
    expect(result.outcome).toBe('delivered');
    expect(doubles.auth.sentMails).toHaveLength(1);
  });

  it('remet l’enveloppe même si l’email n’a pas pu partir (jamais bloquant)', async () => {
    // Arrange
    vi.spyOn(doubles.dependencies.auth.mailer, 'send').mockResolvedValueOnce(false);

    // Act
    const result = await deliver();

    // Assert
    expect(result.outcome).toBe('delivered');
  });

  it.each([
    [{ status: 'not_found' } as const, 'no_backup'],
    [{ status: 'limit_reached' } as const, 'throttled'],
    [{ status: 'failed' } as const, 'unavailable'],
  ])('remise %j : %s, sans lire l’adresse ni envoyer d’email', async (delivery, expected) => {
    // Arrange
    settings.deliverResult = delivery;

    // Act
    const result = await deliver();

    // Assert
    expect(result).toEqual({ outcome: expected });
    expect(contactedHolder()).toBe(false);
    expect(doubles.calls.at(-1)).toBe('passkeys.deliver');
  });

  it.each([
    ['aucune clé publiée', NO_KEYS],
    ['clé de chiffrement absente', publishedStatus({ activeEncryptionPublicKey: null })],
    ['clé de signature absente', publishedStatus({ activeSigningPublicKey: null })],
  ])('refuse (no_keys) : %s, sans remise ni email', async (_label, status) => {
    // Arrange
    doubles.settings.status = status;

    // Act
    const result = await deliver();

    // Assert
    expect(result).toEqual({ outcome: 'no_keys' });
    expect(passkeys.deliver).not.toHaveBeenCalled();
    expect(contactedHolder()).toBe(false);
  });

  it('refuse un appareil déjà vérifié (already_verified), sans remise ni email', async () => {
    // Arrange
    doubles.settings.status = publishedStatus({ deviceVerified: true });

    // Act
    const result = await deliver();

    // Assert
    expect(result).toEqual({ outcome: 'already_verified' });
    expect(passkeys.deliver).not.toHaveBeenCalled();
    expect(contactedHolder()).toBe(false);
  });

  it('refuse (indisponible) si l’état des clés est illisible, sans remise ni email', async () => {
    // Arrange
    doubles.settings.status = null;

    // Act
    const result = await deliver();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(passkeys.deliver).not.toHaveBeenCalled();
    expect(contactedHolder()).toBe(false);
  });

  it('refuse sans session, sans rien compter, lire ni envoyer', async () => {
    // Arrange
    doubles.auth.settings.currentSession = null;

    // Act
    const result = await deliver();

    // Assert
    expect(result).toEqual({ outcome: 'not_signed_in' });
    expect(doubles.calls).toEqual(['auth.getVerifiedSession']);
  });

  it('exige l’étape MFA d’une session aal1 dont le compte a un facteur connu, avant tout comptage', async () => {
    // Arrange
    doubles.auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];

    // Act
    const result = await deliver();

    // Assert
    expect(result).toEqual({ outcome: 'mfa_required' });
    expect(doubles.calls.some((call) => call.startsWith('limiter.'))).toBe(false);
    expect(doubles.keys.getStatus).not.toHaveBeenCalled();
    expect(touchedPasskeys()).toBe(false);
  });

  it('laisse passer une session aal2 avec un facteur connu', async () => {
    // Arrange
    doubles.auth.settings.totpFactors = [{ id: KNOWN_FACTOR_ID, verified: true }];
    doubles.auth.settings.currentSession = { ...TEST_SESSION, assuranceLevel: 'aal2' };

    // Act + Assert
    await expect(deliver()).resolves.toMatchObject({ outcome: 'delivered' });
  });

  it('refuse (indisponible) si l’état MFA est illisible, sans comptage', async () => {
    // Arrange
    doubles.auth.settings.totpFactors = null;

    // Act
    const result = await deliver();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.calls.some((call) => call.startsWith('limiter.'))).toBe(false);
    expect(touchedPasskeys()).toBe(false);
  });

  it('refuse une IP verrouillée (compteur commun avec la phrase), sans lire les clés ni prévenir', async () => {
    // Arrange
    doubles.auth.settings.locked.add(
      lockKey('key_backup_delivery', 'ip', `ip:${TEST_CONTEXT.clientIp}`),
    );

    // Act
    const result = await deliver();

    // Assert
    expect(result).toEqual({ outcome: 'throttled' });
    expect(doubles.calls).toEqual(DELIVERY_AUTHORIZE_CALLS);
  });

  it('n’est pas freinée par le compteur passkey_backup_change de l’IP (compteurs distincts)', async () => {
    // Arrange
    doubles.auth.settings.locked.add(
      lockKey('passkey_backup_change', 'ip', `ip:${TEST_CONTEXT.clientIp}`),
    );

    // Act + Assert
    await expect(deliver()).resolves.toMatchObject({ outcome: 'delivered' });
  });

  it('refuse (fermé) si le compteur est indisponible, sans lire les clés ni prévenir', async () => {
    // Arrange
    doubles.auth.settings.limiterFailsOn = 'consume';

    // Act
    const result = await deliver();

    // Assert
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(doubles.keys.getStatus).not.toHaveBeenCalled();
    expect(touchedPasskeys()).toBe(false);
    expect(contactedHolder()).toBe(false);
  });

  it('propage une erreur inattendue de la remise, sans prévenir', async () => {
    // Arrange
    passkeys.deliver.mockRejectedValueOnce(new Error('inattendue'));

    // Act + Assert
    await expect(deliver()).rejects.toThrow('inattendue');
    expect(contactedHolder()).toBe(false);
  });
});
