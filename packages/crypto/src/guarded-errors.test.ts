/**
 * Tests des protections ajoutées après la relecture de sécurité :
 * - toute erreur inattendue de libsodium devient une `CryptoError`
 *   `OPERATION_FAILED`, sans relayer l'erreur d'origine ;
 * - borne haute de taille au déchiffrement d'un média ;
 * - dates de révélation impossibles refusées.
 */
import { describe, expect, it } from 'vitest';

import { AEAD_NONCE_BYTES, AEAD_TAG_BYTES, MAX_MEDIA_BYTES } from './constants';
import { CryptoError, guardRandom, guardSodium } from './errors';
import { computeKeyFingerprint } from './fingerprint';
import { wrapContentKey } from './key-wrapping';
import { generateUserKeyPairs, getPublicKeys } from './keys';
import { decryptMedia, encryptMedia, generateContentKey } from './media';
import { createKeyBackup, generateRecoveryPhrase, restoreKeyBackup } from './recovery';
import {
  encodeItemForSignature,
  signItemForRecipient,
  type ItemSignatureFields,
  type RecipientGrant,
} from './signature';
import type { SodiumBackend } from './sodium/sodium-backend';
import { loadTestBackend } from './test-support';

const ITEM_ID = '0190f8f6-2c3a-7b1e-9a2b-3c4d5e6f7a8b';
const USER_ID = '0190f8f6-0000-7000-8000-0000000000aa';

/** Champs d'item valides, communs aux tests de ce fichier. */
const FIELDS: ItemSignatureFields = {
  itemId: ITEM_ID,
  revision: 1,
  calendarId: ITEM_ID,
  senderId: USER_ID,
  revealLocal: '2026-12-01T00:00:00',
  mediaType: 'photo',
  photoHash: new Uint8Array(32).fill(1),
  thumbnailHash: new Uint8Array(32).fill(2),
};

/** Accès valide de l'expéditeur pour lui-même. */
const GRANT: RecipientGrant = { recipientId: USER_ID, wrappedKey: new Uint8Array(80) };

/** Message que l'erreur d'origine contient, et qui ne doit jamais ressortir. */
const INTERNAL_DETAIL = 'détail interne de libsodium';

/**
 * Construit un backend dont une méthode lève une erreur bavarde.
 *
 * @param method - Méthode à faire échouer.
 * @returns Le backend défaillant.
 */
async function failing(method: keyof SodiumBackend): Promise<SodiumBackend> {
  const sodium = await loadTestBackend();
  return {
    ...sodium,
    [method]: () => {
      throw new Error(INTERNAL_DETAIL);
    },
  };
}

/**
 * Vérifie qu'une opération échoue en `OPERATION_FAILED`, sans le détail interne.
 *
 * @param action - Opération à exécuter.
 */
function expectOperationFailed(action: () => unknown): void {
  let caught: unknown;
  try {
    action();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(CryptoError);
  expect(caught).toMatchObject({ code: 'OPERATION_FAILED' });
  expect((caught as CryptoError).message).not.toContain(INTERNAL_DETAIL);
  expect((caught as CryptoError).cause).toBeUndefined();
}

describe('guardSodium', () => {
  it('renvoie le résultat de l’opération', () => {
    expect(guardSodium(() => 42, 'échec')).toBe(42);
  });

  it('relaie une CryptoError telle quelle', () => {
    const original = new CryptoError('INVALID_INPUT', 'entrée');
    expect(() =>
      guardSodium(() => {
        throw original;
      }, 'échec'),
    ).toThrow(original);
  });

  it('convertit toute autre erreur, sans la relayer', () => {
    expectOperationFailed(() =>
      guardSodium(() => {
        throw new RangeError(INTERNAL_DETAIL);
      }, 'Échec.'),
    );
  });
});

describe('conversion des erreurs de libsodium', () => {
  it('au chiffrement d’un média', async () => {
    const sodium = await failing('aeadEncrypt');
    expectOperationFailed(() =>
      encryptMedia(sodium, Uint8Array.of(1), {
        itemId: ITEM_ID,
        revision: 1,
        part: 'photo',
        contentKey: new Uint8Array(32),
      }),
    );
  });

  it('à l’enveloppement d’une clé', async () => {
    const sodium = await failing('boxSeal');
    expectOperationFailed(() =>
      wrapContentKey(sodium, new Uint8Array(32), new Uint8Array(32).fill(9)),
    );
  });

  it('à la signature d’un item', async () => {
    const sodium = await failing('signDetached');
    expectOperationFailed(() => signItemForRecipient(sodium, FIELDS, GRANT, new Uint8Array(64)));
  });

  it('à la création d’une sauvegarde (dérivation puis chiffrement)', async () => {
    const real = await loadTestBackend();
    const keys = generateUserKeyPairs(real);
    const phrase =
      'abaisser abandon abdiquer abeille abolir aborder aboutir aboyer abrasif abreuver abriter abroger';
    for (const method of ['pwhashArgon2id', 'aeadEncrypt'] as const) {
      const sodium = await failing(method);
      expectOperationFailed(() =>
        createKeyBackup(sodium, { keys, recoveryPhrase: phrase, userId: USER_ID }),
      );
    }
  });
});

describe('decryptMedia : borne haute de taille', () => {
  const overhead = 1 + AEAD_NONCE_BYTES + AEAD_TAG_BYTES;

  it('refuse sans déchiffrer une enveloppe plus grande que 25 Mio + en-tête', async () => {
    // Arrange : espion pour prouver qu'aucun déchiffrement n'est tenté.
    const sodium = await loadTestBackend();
    let decryptCalls = 0;
    const spying = {
      ...sodium,
      aeadDecrypt: (...args: Parameters<SodiumBackend['aeadDecrypt']>) => {
        decryptCalls += 1;
        return sodium.aeadDecrypt(...args);
      },
    };
    const oversized = new Uint8Array(MAX_MEDIA_BYTES + overhead + 1);
    oversized[0] = 1;

    // Act + Assert
    expect(() =>
      decryptMedia(spying, oversized, {
        itemId: ITEM_ID,
        revision: 1,
        part: 'photo',
        contentKey: generateContentKey(sodium),
      }),
    ).toThrow(expect.objectContaining({ code: 'DECRYPTION_FAILED' }));
    expect(decryptCalls).toBe(0);
  });

  it('accepte une enveloppe d’un média d’exactement 25 Mio', async () => {
    const sodium = await loadTestBackend();
    const context = {
      itemId: ITEM_ID,
      revision: 1,
      part: 'photo' as const,
      contentKey: generateContentKey(sodium),
    };
    const envelope = encryptMedia(sodium, new Uint8Array(MAX_MEDIA_BYTES), context);
    expect(envelope).toHaveLength(MAX_MEDIA_BYTES + overhead);
    expect(decryptMedia(sodium, envelope, context)).toHaveLength(MAX_MEDIA_BYTES);
  });
});

describe('date de révélation : existence au calendrier', () => {
  it.each([
    '2026-02-29T00:00:00',
    '2026-02-31T00:00:00',
    '2026-04-31T12:00:00',
    '2100-02-29T00:00:00',
  ])('refuse la date impossible %s', async (revealLocal) => {
    const sodium = await loadTestBackend();
    expect(() => encodeItemForSignature(sodium, { ...FIELDS, revealLocal }, GRANT)).toThrow(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    );
  });

  it.each(['2028-02-29T00:00:00', '2000-02-29T23:59:59', '2026-12-31T00:00:00'])(
    'accepte la date réelle %s',
    async (revealLocal) => {
      const sodium = await loadTestBackend();
      expect(() => encodeItemForSignature(sodium, { ...FIELDS, revealLocal }, GRANT)).not.toThrow();
    },
  );
});

describe('guardRandom : générateur aléatoire défaillant', () => {
  /**
   * Vérifie qu'une opération échoue en `RANDOM_SOURCE_UNAVAILABLE`, sans le
   * détail interne.
   *
   * @param action - Opération à exécuter.
   */
  function expectRandomUnavailable(action: () => unknown): void {
    let caught: unknown;
    try {
      action();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CryptoError);
    expect(caught).toMatchObject({ code: 'RANDOM_SOURCE_UNAVAILABLE' });
    expect((caught as CryptoError).message).not.toContain(INTERNAL_DETAIL);
  }

  it('renvoie les octets tirés', () => {
    expect(guardRandom(() => Uint8Array.of(7))).toEqual(Uint8Array.of(7));
  });

  it('à la génération d’une clé de contenu', async () => {
    const sodium = await failing('randomBytes');
    expectRandomUnavailable(() => generateContentKey(sodium));
  });

  it('au tirage du nonce d’un média', async () => {
    const real = await loadTestBackend();
    const key = generateContentKey(real);
    const sodium = await failing('randomBytes');
    expectRandomUnavailable(() =>
      encryptMedia(sodium, Uint8Array.of(1), {
        itemId: ITEM_ID,
        revision: 1,
        part: 'photo',
        contentKey: key,
      }),
    );
  });

  it('à la génération d’une phrase de récupération', async () => {
    const sodium = await failing('randomBytes');
    expectRandomUnavailable(() => generateRecoveryPhrase(sodium));
  });

  it('à la création d’une sauvegarde (sel)', async () => {
    const keys = generateUserKeyPairs(await loadTestBackend());
    const sodium = await failing('randomBytes');
    expectRandomUnavailable(() =>
      createKeyBackup(sodium, {
        keys,
        recoveryPhrase:
          'abaisser abandon abdiquer abeille abolir aborder aboutir aboyer abrasif abreuver abriter abroger',
        userId: USER_ID,
      }),
    );
  });
});

describe('conversion des erreurs de libsodium (suite)', () => {
  it.each(['boxKeyPair', 'signKeyPair'] as const)(
    'à la génération des paires de clés (%s)',
    async (method) => {
      const sodium = await failing(method);
      expectOperationFailed(() => generateUserKeyPairs(sodium));
    },
  );

  it('au calcul d’une empreinte de sécurité', async () => {
    const real = await loadTestBackend();
    const publicKeys = getPublicKeys(generateUserKeyPairs(real));
    const sodium = await failing('genericHash');
    expectOperationFailed(() => computeKeyFingerprint(sodium, { userId: USER_ID, publicKeys }));
  });
});

describe('restoreKeyBackup : sauvegarde absente', () => {
  const phrase =
    'abaisser abandon abdiquer abeille abolir aborder aboutir aboyer abrasif abreuver abriter abroger';

  it.each([
    ['une sauvegarde nulle', null],
    ['des paramètres de dérivation nuls', { envelope: new Uint8Array(169), kdfParams: null }],
  ])('refuse %s par une erreur typée', async (_label, backup) => {
    const sodium = await loadTestBackend();
    expect(() =>
      restoreKeyBackup(sodium, {
        backup: backup as never,
        recoveryPhrase: phrase,
        userId: USER_ID,
      }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });
});
