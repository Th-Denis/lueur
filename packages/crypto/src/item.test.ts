/**
 * Tests du scellement et de l'ouverture des items (item.ts), seules voies
 * offertes aux applications pour chiffrer et déchiffrer une photo.
 *
 * Ce qui est protégé ici, au-delà des briques élémentaires :
 * - l'ordre des vérifications à l'ouverture (accès, signature, révision,
 *   empreinte) AVANT toute ouverture de clé ou tout déchiffrement ;
 * - l'impossibilité, pour un serveur malveillant, de substituer un accès, une
 *   clé enveloppée, un fichier ou une ancienne révision ;
 * - l'effacement de la clé de contenu après usage ;
 * - les vidéos courtes (ADR 0037) : fichier principal chiffré avec le rôle
 *   `video`, rôle tiré du type SIGNÉ à l'ouverture (un serveur ne peut faire
 *   passer ni une photo pour une vidéo, ni l'inverse), plafond de 50 Mio pour
 *   une vidéo et de 25 Mio pour une photo ou toute miniature.
 */
import { describe, expect, it } from 'vitest';

import { hashMediaEnvelope, MAX_MEDIA_ENVELOPE_BYTES, MAX_VIDEO_ENVELOPE_BYTES } from './media';
import {
  openItemMedia,
  sealItem,
  type OpenItemMediaInput,
  type SealedGrant,
  type SealedItem,
  type SealItemInput,
} from './item';
import { unwrapContentKey, wrapContentKey } from './key-wrapping';
import { generateUserKeyPairs, type UserKeyPairs } from './keys';
import { decryptMedia, encryptMedia, generateContentKey } from './media';
import { signItemForRecipient, type ItemSignatureFields } from './signature';
import type { SodiumBackend } from './sodium/sodium-backend';
import { flipBit, loadTestBackend } from './test-support';
import {
  AEAD_NONCE_BYTES,
  MAX_MEDIA_BYTES,
  MAX_VIDEO_BYTES,
  MEDIA_FORMAT_VERSION,
} from './constants';

const ITEM_ID = '0190f8f6-2c3a-7b1e-9a2b-3c4d5e6f7a8b';
const ALICE_ID = '0190f8f6-0000-7000-8000-0000000000aa';
const BOB_ID = '0190f8f6-0000-7000-8000-0000000000bb';
const CAROL_ID = '0190f8f6-0000-7000-8000-0000000000cc';
const PHOTO = Uint8Array.from({ length: 2048 }, (_, index) => index % 251);
const THUMBNAIL = Uint8Array.from({ length: 256 }, (_, index) => (index * 7) % 256);

/** Jeu de données d'un test : trois utilisateurs et un item scellé par Alice. */
interface Scenario {
  readonly sodium: SodiumBackend;
  readonly alice: UserKeyPairs;
  readonly bob: UserKeyPairs;
  readonly carol: UserKeyPairs;
  readonly input: SealItemInput;
  readonly sealed: SealedItem;
}

/**
 * Prépare Alice (expéditrice, aussi destinataire), Bob et Carol, et scelle
 * un item pour les trois.
 *
 * @param overrides - Champs de l'item à remplacer.
 * @returns Le scénario.
 */
async function setup(overrides: Partial<SealItemInput> = {}): Promise<Scenario> {
  const sodium = await loadTestBackend();
  const alice = generateUserKeyPairs(sodium);
  const bob = generateUserKeyPairs(sodium);
  const carol = generateUserKeyPairs(sodium);
  const input: SealItemInput = {
    itemId: ITEM_ID,
    revision: 1,
    calendarId: '0190f8f6-0000-7000-8000-000000000001',
    senderId: ALICE_ID,
    revealLocal: '2026-12-01T00:00:00',
    mediaType: 'photo',
    photo: PHOTO,
    thumbnail: THUMBNAIL,
    recipients: [
      { recipientId: ALICE_ID, encryptionPublicKey: alice.encryption.publicKey },
      { recipientId: BOB_ID, encryptionPublicKey: bob.encryption.publicKey },
      { recipientId: CAROL_ID, encryptionPublicKey: carol.encryption.publicKey },
    ],
    senderSigningPrivateKey: alice.signing.privateKey,
    ...overrides,
  };
  return { sodium, alice, bob, carol, input, sealed: sealItem(sodium, input) };
}

/**
 * Renvoie l'accès scellé d'un destinataire.
 *
 * @param sealed - Item scellé.
 * @param recipientId - Destinataire recherché.
 * @returns Son accès.
 */
function grantOf(sealed: SealedItem, recipientId: string): SealedGrant {
  const grant = sealed.grants.find((candidate) => candidate.recipientId === recipientId);
  if (grant === undefined) {
    throw new Error('accès introuvable');
  }
  return grant;
}

/**
 * Paramètres d'ouverture de la photo par Bob, tels qu'un client honnête les
 * construirait à partir des données du serveur.
 *
 * @param scenario - Scénario du test.
 * @returns Les paramètres d'ouverture.
 */
function bobOpensPhoto(scenario: Scenario): OpenItemMediaInput {
  return {
    fields: scenario.sealed.fields,
    grant: grantOf(scenario.sealed, BOB_ID),
    part: 'photo',
    envelope: scenario.sealed.photoEnvelope,
    recipientId: BOB_ID,
    recipientEncryptionKeyPair: scenario.bob.encryption,
    senderSigningPublicKey: scenario.alice.signing.publicKey,
    expected: {
      itemId: scenario.sealed.fields.itemId,
      calendarId: scenario.sealed.fields.calendarId,
      senderId: scenario.sealed.fields.senderId,
    },
    minimumRevision: 1,
  };
}

/** Compteurs d'appels aux opérations qui touchent au secret. */
interface SecretOperationCalls {
  boxSealOpen: number;
  aeadDecrypt: number;
}

/**
 * Enveloppe un backend pour compter les ouvertures de clé et les
 * déchiffrements, sans changer leur comportement.
 *
 * @param sodium - Implémentation réelle.
 * @returns L'espion et ses compteurs.
 */
function spyOnSecretOperations(sodium: SodiumBackend): {
  spying: SodiumBackend;
  calls: SecretOperationCalls;
} {
  const calls: SecretOperationCalls = { boxSealOpen: 0, aeadDecrypt: 0 };
  const spying: SodiumBackend = {
    ...sodium,
    boxSealOpen: (...args) => {
      calls.boxSealOpen += 1;
      return sodium.boxSealOpen(...args);
    },
    aeadDecrypt: (...args) => {
      calls.aeadDecrypt += 1;
      return sodium.aeadDecrypt(...args);
    },
  };
  return { spying, calls };
}

/**
 * Vérifie qu'une ouverture est refusée avec le code attendu, sans qu'aucune
 * clé n'ait été ouverte ni aucun fichier déchiffré.
 *
 * @param scenario - Scénario du test.
 * @param input - Paramètres d'ouverture altérés.
 * @param code - Code d'erreur attendu.
 */
function expectRefusedBeforeDecryption(
  scenario: Scenario,
  input: OpenItemMediaInput,
  code: string,
): void {
  const { spying, calls } = spyOnSecretOperations(scenario.sodium);
  expect(() => openItemMedia(spying, input)).toThrow(expect.objectContaining({ code }));
  expect(calls).toEqual({ boxSealOpen: 0, aeadDecrypt: 0 });
}

describe('sealItem et openItemMedia : aller-retour', () => {
  it('permettent à chaque destinataire, expéditrice comprise, d’ouvrir photo et miniature', async () => {
    // Arrange
    const scenario = await setup();
    const { sodium, sealed } = scenario;
    const people: [string, UserKeyPairs][] = [
      [ALICE_ID, scenario.alice],
      [BOB_ID, scenario.bob],
      [CAROL_ID, scenario.carol],
    ];

    // Act + Assert
    expect(sealed.grants.map((grant) => grant.recipientId)).toEqual([ALICE_ID, BOB_ID, CAROL_ID]);
    for (const [recipientId, keys] of people) {
      const base = {
        fields: sealed.fields,
        grant: grantOf(sealed, recipientId),
        recipientId,
        recipientEncryptionKeyPair: keys.encryption,
        senderSigningPublicKey: scenario.alice.signing.publicKey,
        expected: { itemId: ITEM_ID, calendarId: sealed.fields.calendarId, senderId: ALICE_ID },
        minimumRevision: 1,
      };
      expect(
        openItemMedia(sodium, { ...base, part: 'photo', envelope: sealed.photoEnvelope }),
      ).toEqual(PHOTO);
      expect(
        openItemMedia(sodium, { ...base, part: 'thumbnail', envelope: sealed.thumbnailEnvelope }),
      ).toEqual(THUMBNAIL);
    }
  });

  it('signent les empreintes exactes des fichiers et un accès complet par destinataire', async () => {
    const { sodium, sealed } = await setup();
    expect(sealed.fields.photoHash).toEqual(hashMediaEnvelope(sodium, sealed.photoEnvelope));
    expect(sealed.fields.thumbnailHash).toEqual(
      hashMediaEnvelope(sodium, sealed.thumbnailEnvelope),
    );
    for (const grant of sealed.grants) {
      expect(grant.wrappedKey).toHaveLength(80);
      expect(grant.signature).toHaveLength(64);
    }
    // Une signature par destinataire : aucune n'est réutilisée.
    expect(new Set(sealed.grants.map((grant) => grant.signature.join(','))).size).toBe(3);
  });

  it('acceptent la plus haute révision vue (égale) et une révision plus récente', async () => {
    const scenario = await setup({ revision: 3 });
    expect(
      openItemMedia(scenario.sodium, { ...bobOpensPhoto(scenario), minimumRevision: 3 }),
    ).toEqual(PHOTO);
    expect(
      openItemMedia(scenario.sodium, { ...bobOpensPhoto(scenario), minimumRevision: 2 }),
    ).toEqual(PHOTO);
  });
});

describe('openItemMedia : accès d’un autre destinataire', () => {
  it('refuse que Bob utilise l’accès de Carol tel quel', async () => {
    const scenario = await setup();
    expectRefusedBeforeDecryption(
      scenario,
      { ...bobOpensPhoto(scenario), grant: grantOf(scenario.sealed, CAROL_ID) },
      'INVALID_SIGNATURE',
    );
  });

  it('refuse l’accès de Carol réétiqueté au nom de Bob par le serveur', async () => {
    // Le serveur change recipientId : la signature, propre à Carol, ne
    // correspond plus.
    const scenario = await setup();
    const relabelled = { ...grantOf(scenario.sealed, CAROL_ID), recipientId: BOB_ID };
    expectRefusedBeforeDecryption(
      scenario,
      { ...bobOpensPhoto(scenario), grant: relabelled },
      'INVALID_SIGNATURE',
    );
  });

  it('ne permet pas à Carol d’ouvrir l’accès de Bob, même en se faisant passer pour lui', async () => {
    // Carol récupère l'accès de Bob et annonce son identifiant : seule la
    // clé privée de Bob ouvre la clé enveloppée.
    const scenario = await setup();
    expect(() =>
      openItemMedia(scenario.sodium, {
        ...bobOpensPhoto(scenario),
        recipientEncryptionKeyPair: scenario.carol.encryption,
      }),
    ).toThrow(expect.objectContaining({ code: 'DECRYPTION_FAILED' }));
  });

  it('refuse un identifiant de destinataire non canonique', async () => {
    const scenario = await setup();
    expectRefusedBeforeDecryption(
      scenario,
      { ...bobOpensPhoto(scenario), recipientId: BOB_ID.toUpperCase() },
      'INVALID_INPUT',
    );
  });
});

describe('openItemMedia : substitutions par le serveur', () => {
  it('détecte la substitution de la clé enveloppée de Bob', async () => {
    // Arrange : le serveur enveloppe pour Bob une clé qu'il connaît, afin de
    // lui faire déchiffrer un contenu de son choix.
    const scenario = await setup();
    const serverKey = generateContentKey(scenario.sodium);
    const substituted = {
      ...grantOf(scenario.sealed, BOB_ID),
      wrappedKey: wrapContentKey(scenario.sodium, serverKey, scenario.bob.encryption.publicKey),
    };

    // Act + Assert
    expectRefusedBeforeDecryption(
      scenario,
      { ...bobOpensPhoto(scenario), grant: substituted },
      'INVALID_SIGNATURE',
    );
  });

  it('refuse une signature altérée ou la clé publique d’un autre expéditeur', async () => {
    const scenario = await setup();
    const grant = grantOf(scenario.sealed, BOB_ID);
    expectRefusedBeforeDecryption(
      scenario,
      { ...bobOpensPhoto(scenario), grant: { ...grant, signature: flipBit(grant.signature, 10) } },
      'INVALID_SIGNATURE',
    );
    expectRefusedBeforeDecryption(
      scenario,
      { ...bobOpensPhoto(scenario), senderSigningPublicKey: scenario.carol.signing.publicKey },
      'INVALID_SIGNATURE',
    );
  });

  it.each([
    ['la révision', { revision: 2 }],
    ['la date de révélation', { revealLocal: '2026-11-30T00:00:00' }],
    ['l’empreinte de la photo', { photoHash: new Uint8Array(32) }],
  ] as [string, Partial<ItemSignatureFields>][])(
    'détecte un changement de %s annoncée par le serveur',
    async (_label, change) => {
      const scenario = await setup();
      expectRefusedBeforeDecryption(
        scenario,
        { ...bobOpensPhoto(scenario), fields: { ...scenario.sealed.fields, ...change } },
        'INVALID_SIGNATURE',
      );
    },
  );

  it.each([
    ['altéré d’un bit au début', (envelope: Uint8Array) => flipBit(envelope, 1)],
    ['altéré d’un bit à la fin', (envelope: Uint8Array) => flipBit(envelope, envelope.length - 1)],
    ['tronqué', (envelope: Uint8Array) => envelope.subarray(0, envelope.length - 1)],
    ['prolongé', (envelope: Uint8Array) => Uint8Array.of(...envelope, 0)],
  ])('détecte un fichier %s avant tout déchiffrement', async (_label, alter) => {
    const scenario = await setup();
    expectRefusedBeforeDecryption(
      scenario,
      { ...bobOpensPhoto(scenario), envelope: alter(scenario.sealed.photoEnvelope) },
      'INVALID_SIGNATURE',
    );
  });

  it('détecte un fichier remplacé par celui d’un autre item correctement chiffré', async () => {
    // Arrange : un second item, de même identifiant et même révision, scellé
    // par Alice pour Bob ; son fichier est servi à la place du premier.
    const scenario = await setup();
    const other = sealItem(scenario.sodium, { ...scenario.input, photo: Uint8Array.of(1, 2, 3) });

    // Act + Assert
    expectRefusedBeforeDecryption(
      scenario,
      { ...bobOpensPhoto(scenario), envelope: other.photoEnvelope },
      'INVALID_SIGNATURE',
    );
  });

  it('refuse la miniature présentée comme photo, et inversement', async () => {
    const scenario = await setup();
    expectRefusedBeforeDecryption(
      scenario,
      { ...bobOpensPhoto(scenario), envelope: scenario.sealed.thumbnailEnvelope },
      'INVALID_SIGNATURE',
    );
    expectRefusedBeforeDecryption(
      scenario,
      { ...bobOpensPhoto(scenario), part: 'thumbnail' },
      'INVALID_SIGNATURE',
    );
  });
});

describe('openItemMedia : révisions', () => {
  it('refuse le rejeu d’une révision inférieure à la plus haute déjà vue', async () => {
    // Arrange : révision 1, correctement signée, mais l'appareil a déjà vu la 2.
    const scenario = await setup({ revision: 1 });

    // Act + Assert
    expectRefusedBeforeDecryption(
      scenario,
      { ...bobOpensPhoto(scenario), minimumRevision: 2 },
      'STALE_REVISION',
    );
  });

  it('vérifie la signature avant la révision (un item falsifié n’est jamais « ancien »)', async () => {
    const scenario = await setup({ revision: 1 });
    const grant = grantOf(scenario.sealed, BOB_ID);
    expectRefusedBeforeDecryption(
      scenario,
      {
        ...bobOpensPhoto(scenario),
        grant: { ...grant, signature: flipBit(grant.signature, 0) },
        minimumRevision: 2,
      },
      'INVALID_SIGNATURE',
    );
  });

  it('refuse une photo de révision 1 quand les champs signés annoncent la révision 2', async () => {
    // Arrange : fichier chiffré pour la révision 1, mais champs de révision 2
    // signés avec son empreinte (expéditeur fautif ou clé de signature
    // compromise). Seules les données associées de l'AEAD peuvent l'arrêter.
    const sodium = await loadTestBackend();
    const alice = generateUserKeyPairs(sodium);
    const bob = generateUserKeyPairs(sodium);
    const contentKey = generateContentKey(sodium);
    const revisionOneEnvelope = encryptMedia(sodium, PHOTO, {
      itemId: ITEM_ID,
      revision: 1,
      part: 'photo',
      contentKey,
    });
    const fields: ItemSignatureFields = {
      itemId: ITEM_ID,
      revision: 2,
      calendarId: '0190f8f6-0000-7000-8000-000000000001',
      senderId: ALICE_ID,
      revealLocal: '2026-12-01T00:00:00',
      mediaType: 'photo',
      photoHash: hashMediaEnvelope(sodium, revisionOneEnvelope),
      thumbnailHash: new Uint8Array(32),
    };
    const wrappedKey = wrapContentKey(sodium, contentKey, bob.encryption.publicKey);
    const grant = { recipientId: BOB_ID, wrappedKey };
    const signature = signItemForRecipient(sodium, fields, grant, alice.signing.privateKey);

    // Act + Assert
    expect(() =>
      openItemMedia(sodium, {
        fields,
        grant: { ...grant, signature },
        part: 'photo',
        envelope: revisionOneEnvelope,
        recipientId: BOB_ID,
        recipientEncryptionKeyPair: bob.encryption,
        senderSigningPublicKey: alice.signing.publicKey,
        expected: { itemId: ITEM_ID, calendarId: fields.calendarId, senderId: ALICE_ID },
        minimumRevision: 1,
      }),
    ).toThrow(expect.objectContaining({ code: 'DECRYPTION_FAILED' }));
  });

  it('utilise une clé de contenu différente pour deux révisions successives', async () => {
    // Arrange
    const scenario = await setup({ revision: 1 });
    const revisionTwo = sealItem(scenario.sodium, { ...scenario.input, revision: 2 });

    // Act : Bob ouvre les deux clés enveloppées.
    const keyOne = unwrapContentKey(
      scenario.sodium,
      grantOf(scenario.sealed, BOB_ID).wrappedKey,
      scenario.bob.encryption,
    );
    const keyTwo = unwrapContentKey(
      scenario.sodium,
      grantOf(revisionTwo, BOB_ID).wrappedKey,
      scenario.bob.encryption,
    );

    // Assert
    expect(keyOne).toHaveLength(32);
    expect(keyOne).not.toEqual(keyTwo);
  });
});

describe('effacement de la clé de contenu', () => {
  /**
   * Backend qui retient les tampons de 32 octets tirés au hasard, ouverts
   * depuis une sealed box ou effacés.
   *
   * @param sodium - Implémentation réelle.
   * @returns L'espion et ses tampons observés.
   */
  function spyOnKeys(sodium: SodiumBackend): {
    spying: SodiumBackend;
    generated: Uint8Array[];
    opened: Uint8Array[];
    wiped: Uint8Array[];
  } {
    const generated: Uint8Array[] = [];
    const opened: Uint8Array[] = [];
    const wiped: Uint8Array[] = [];
    const spying: SodiumBackend = {
      ...sodium,
      randomBytes: (length) => {
        const bytes = sodium.randomBytes(length);
        if (length === 32) {
          generated.push(bytes);
        }
        return bytes;
      },
      boxSealOpen: (...args) => {
        const key = sodium.boxSealOpen(...args);
        opened.push(key);
        return key;
      },
      wipe: (buffer) => {
        wiped.push(buffer);
        sodium.wipe(buffer);
      },
    };
    return { spying, generated, opened, wiped };
  }

  it('efface la clé de contenu générée après sealItem', async () => {
    // Arrange
    const { sodium, input } = await setup();
    const { spying, generated, wiped } = spyOnKeys(sodium);

    // Act
    sealItem(spying, input);

    // Assert : une seule clé générée, effacée (même tampon, remis à zéro).
    expect(generated).toHaveLength(1);
    const [contentKey] = generated;
    expect(wiped).toContain(contentKey);
    expect(contentKey?.every((byte) => byte === 0)).toBe(true);
  });

  it('efface la clé de contenu même quand le scellement échoue en cours de route', async () => {
    // La clé est générée, puis la signature échoue (clé privée mal formée).
    const { sodium, input } = await setup();
    const { spying, generated, wiped } = spyOnKeys(sodium);
    expect(() =>
      sealItem(spying, { ...input, senderSigningPrivateKey: new Uint8Array(32) }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    expect(generated).toHaveLength(1);
    expect(wiped).toContain(generated[0]);
  });

  it('efface la clé ouverte après openItemMedia, en cas de succès comme d’échec', async () => {
    // Arrange
    const scenario = await setup();
    const success = spyOnKeys(scenario.sodium);
    const failure = spyOnKeys(scenario.sodium);
    const failingDecrypt: SodiumBackend = {
      ...failure.spying,
      aeadDecrypt: () => {
        throw new Error('étiquette invalide');
      },
    };

    // Act
    expect(openItemMedia(success.spying, bobOpensPhoto(scenario))).toEqual(PHOTO);
    expect(() => openItemMedia(failingDecrypt, bobOpensPhoto(scenario))).toThrow(
      expect.objectContaining({ code: 'DECRYPTION_FAILED' }),
    );

    // Assert
    for (const { opened, wiped } of [success, failure]) {
      expect(opened).toHaveLength(1);
      expect(wiped).toContain(opened[0]);
      expect(opened[0]?.every((byte) => byte === 0)).toBe(true);
    }
  });
});

describe('sealItem : validation des destinataires', () => {
  it('refuse une liste de destinataires vide', async () => {
    const { sodium, input } = await setup();
    expect(() => sealItem(sodium, { ...input, recipients: [] })).toThrow(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    );
  });

  it('refuse un destinataire en double, sans générer de clé', async () => {
    const { sodium, input } = await setup();
    let randomCalls = 0;
    const counting = {
      ...sodium,
      randomBytes: (length: number) => {
        randomCalls += 1;
        return sodium.randomBytes(length);
      },
    };
    expect(() =>
      sealItem(counting, {
        ...input,
        recipients: [...input.recipients, ...input.recipients.slice(0, 1)],
      }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    expect(randomCalls).toBe(0);
  });

  it.each([
    ['un identifiant non canonique', { recipientId: 'bob' }],
    ['une clé publique trop courte', { encryptionPublicKey: new Uint8Array(31) }],
  ])('refuse un destinataire avec %s', async (_label, change) => {
    const { sodium, input, bob } = await setup();
    expect(() =>
      sealItem(sodium, {
        ...input,
        recipients: [
          { recipientId: BOB_ID, encryptionPublicKey: bob.encryption.publicKey, ...change },
        ],
      }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });

  it('refuse une date de révélation impossible', async () => {
    const { sodium, input } = await setup();
    expect(() => sealItem(sodium, { ...input, revealLocal: '2026-02-29T00:00:00' })).toThrow(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    );
  });
});

describe('openItemMedia : révision minimale mal formée', () => {
  it.each([
    ['NaN', Number.NaN],
    ['une chaîne', '3'],
    ['zéro', 0],
    ['un décimal', 1.5],
    ['l’infini', Number.POSITIVE_INFINITY],
    ['une valeur absente', undefined],
  ])('refuse %s au lieu de désactiver l’anti-rejeu', async (_label, minimumRevision) => {
    // Une valeur mal persistée par l'application ne doit jamais faire sauter
    // le contrôle STALE_REVISION sans bruit.
    const scenario = await setup({ revision: 1 });
    expectRefusedBeforeDecryption(
      scenario,
      { ...bobOpensPhoto(scenario), minimumRevision: minimumRevision as number },
      'INVALID_INPUT',
    );
  });
});

describe('sealItem : validation avant tout chiffrement', () => {
  it.each([
    ['une date impossible', { revealLocal: '2026-02-29T00:00:00' }],
    ['une révision nulle', { revision: 0 }],
    ['un calendrier non canonique', { calendarId: 'calendrier' }],
    ['un expéditeur non canonique', { senderId: 'alice' }],
    ['un type de média inconnu', { mediaType: 'audio' as 'photo' }],
  ])('refuse %s sans tirage aléatoire ni chiffrement', async (_label, change) => {
    const { sodium, input } = await setup();
    let randomCalls = 0;
    let encryptCalls = 0;
    const counting: SodiumBackend = {
      ...sodium,
      randomBytes: (length) => {
        randomCalls += 1;
        return sodium.randomBytes(length);
      },
      aeadEncrypt: (...args) => {
        encryptCalls += 1;
        return sodium.aeadEncrypt(...args);
      },
    };
    expect(() => sealItem(counting, { ...input, ...change })).toThrow(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    );
    expect({ randomCalls, encryptCalls }).toEqual({ randomCalls: 0, encryptCalls: 0 });
  });
});

describe('erreurs inattendues de libsodium à l’ouverture et au scellement', () => {
  /**
   * Remplace une méthode du backend par une méthode qui lève une erreur
   * bavarde, pour vérifier qu'elle ne sort jamais brute.
   */
  function failingOn(
    sodium: SodiumBackend,
    method: 'verifyDetached' | 'genericHash',
  ): SodiumBackend {
    return {
      ...sodium,
      [method]: () => {
        throw new RangeError('détail interne');
      },
    };
  }

  it.each(['verifyDetached', 'genericHash'] as const)(
    'convertit une erreur de %s en OPERATION_FAILED à l’ouverture, sans déchiffrer',
    async (method) => {
      const scenario = await setup();
      const failing = failingOn(scenario.sodium, method);
      const { spying, calls } = spyOnSecretOperations(failing);
      let caught: unknown;
      try {
        openItemMedia(spying, bobOpensPhoto(scenario));
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ code: 'OPERATION_FAILED' });
      expect((caught as Error).message).not.toContain('détail interne');
      expect(calls).toEqual({ boxSealOpen: 0, aeadDecrypt: 0 });
    },
  );

  it('convertit une erreur de genericHash en OPERATION_FAILED au scellement', async () => {
    const { sodium, input } = await setup();
    expect(() => sealItem(failingOn(sodium, 'genericHash'), input)).toThrow(
      expect.objectContaining({ code: 'OPERATION_FAILED' }),
    );
  });
});

describe('openItemMedia : contexte attendu (relecture 2e passe, N1)', () => {
  const OTHER_ID = '0190f8f6-0000-7000-8000-0000000000dd';

  it.each([
    ['un autre item du même expéditeur', { itemId: OTHER_ID }],
    ['un autre calendrier', { calendarId: OTHER_ID }],
    ['un autre expéditeur', { senderId: OTHER_ID }],
  ])('refuse un item authentique servi à la place de %s', async (_label, change) => {
    const scenario = await setup();
    const input = bobOpensPhoto(scenario);
    expectRefusedBeforeDecryption(
      scenario,
      { ...input, expected: { ...input.expected, ...change } },
      'INVALID_SIGNATURE',
    );
  });

  it('refuse un item signé par un tiers que le serveur présente comme expéditeur', async () => {
    // Arrange : Carol signe réellement un item à son nom, pour Bob. Le serveur
    // le sert dans la case d'Alice ; l'application, qui attend Alice, fournit
    // la clé de Carol trouvée par fields.senderId.
    const scenario = await setup();
    const carolKeys = scenario.carol;
    const sealed = sealItem(scenario.sodium, {
      ...scenario.input,
      senderId: CAROL_ID,
      senderSigningPrivateKey: carolKeys.signing.privateKey,
    });
    const input = bobOpensPhoto({ ...scenario, sealed });

    // Act + Assert
    expectRefusedBeforeDecryption(
      scenario,
      {
        ...input,
        senderSigningPublicKey: carolKeys.signing.publicKey,
        expected: { ...input.expected, senderId: ALICE_ID },
      },
      'INVALID_SIGNATURE',
    );
  });

  it.each([
    ['itemId', { itemId: 'item' }],
    ['calendarId', { calendarId: 'calendrier' }],
    ['senderId', { senderId: 'alice' }],
  ])('refuse un %s attendu non canonique', async (_label, change) => {
    const scenario = await setup();
    const input = bobOpensPhoto(scenario);
    expectRefusedBeforeDecryption(
      scenario,
      { ...input, expected: { ...input.expected, ...change } },
      'INVALID_INPUT',
    );
  });
});

describe('openItemMedia : paramètres contrôlés avant tout calcul (N3, N4)', () => {
  it('refuse un fichier inconnu avant d’ouvrir la clé', async () => {
    const scenario = await setup();
    expectRefusedBeforeDecryption(
      scenario,
      { ...bobOpensPhoto(scenario), part: 'audio' as 'photo' },
      'INVALID_INPUT',
    );
  });

  it.each([
    ['démesuré (au-delà du plafond vidéo)', new Uint8Array(MAX_VIDEO_ENVELOPE_BYTES + 1)],
    ['qui n’est pas un tableau d’octets', 'chiffré' as unknown as Uint8Array],
  ])('refuse un fichier %s sans le hacher', async (_label, envelope) => {
    const scenario = await setup();
    let hashCalls = 0;
    const counting: SodiumBackend = {
      ...scenario.sodium,
      genericHash: (...args) => {
        hashCalls += 1;
        return scenario.sodium.genericHash(...args);
      },
    };
    expect(() => openItemMedia(counting, { ...bobOpensPhoto(scenario), envelope })).toThrow(
      expect.objectContaining({ code: 'DECRYPTION_FAILED' }),
    );
    expect(hashCalls).toBe(0);
  });

  it('accepte une enveloppe de taille maximale jusqu’au contrôle d’empreinte', async () => {
    const scenario = await setup();
    expectRefusedBeforeDecryption(
      scenario,
      { ...bobOpensPhoto(scenario), envelope: new Uint8Array(MAX_MEDIA_ENVELOPE_BYTES) },
      'INVALID_SIGNATURE',
    );
  });
});

describe('items vidéo (ADR 0037)', () => {
  /** Contenu tenant lieu de vidéo préparée. */
  const VIDEO = Uint8Array.from({ length: 4096 }, (_, index) => (index * 13) % 256);

  it('permettent l’aller-retour d’une vidéo et de sa miniature', async () => {
    // Arrange
    const scenario = await setup({ mediaType: 'video', photo: VIDEO });
    const input = bobOpensPhoto(scenario);

    // Act
    const video = openItemMedia(scenario.sodium, input);
    const thumbnail = openItemMedia(scenario.sodium, {
      ...input,
      part: 'thumbnail',
      envelope: scenario.sealed.thumbnailEnvelope,
    });

    // Assert
    expect(scenario.sealed.fields.mediaType).toBe('video');
    expect(video).toEqual(VIDEO);
    expect(thumbnail).toEqual(THUMBNAIL);
  });

  it('chiffre le fichier principal d’une vidéo avec le rôle video, et sa miniature avec le rôle thumbnail', async () => {
    // Arrange : Bob ouvre lui-même la clé de contenu.
    const scenario = await setup({ mediaType: 'video', photo: VIDEO });
    const contentKey = unwrapContentKey(
      scenario.sodium,
      grantOf(scenario.sealed, BOB_ID).wrappedKey,
      scenario.bob.encryption,
    );
    const base = { itemId: ITEM_ID, revision: 1, contentKey };

    // Act + Assert : seul le rôle video ouvre le fichier principal.
    expect(
      decryptMedia(scenario.sodium, scenario.sealed.photoEnvelope, { ...base, part: 'video' }),
    ).toEqual(VIDEO);
    expect(() =>
      decryptMedia(scenario.sodium, scenario.sealed.photoEnvelope, { ...base, part: 'photo' }),
    ).toThrow(expect.objectContaining({ code: 'DECRYPTION_FAILED' }));
    expect(
      decryptMedia(scenario.sodium, scenario.sealed.thumbnailEnvelope, {
        ...base,
        part: 'thumbnail',
      }),
    ).toEqual(THUMBNAIL);
  });

  it.each([
    ['une photo annoncée comme vidéo', 'photo', 'video'],
    ['une vidéo annoncée comme photo', 'video', 'photo'],
  ] as const)(
    'refuse %s par le serveur, avant tout déchiffrement',
    async (_label, sealedAs, announcedAs) => {
      // Arrange : item authentique, type changé dans les champs servis.
      const scenario = await setup({ mediaType: sealedAs, photo: VIDEO });
      const input = bobOpensPhoto(scenario);

      // Act + Assert
      expectRefusedBeforeDecryption(
        scenario,
        { ...input, fields: { ...input.fields, mediaType: announcedAs } },
        'INVALID_SIGNATURE',
      );
    },
  );

  it('refuse le fichier principal d’une vidéo signée comme photo par un expéditeur fautif', async () => {
    // Arrange : chiffré de rôle video, mais champs signés en photo avec son
    // empreinte. Seules les données associées de l'AEAD peuvent l'arrêter.
    const sodium = await loadTestBackend();
    const alice = generateUserKeyPairs(sodium);
    const bob = generateUserKeyPairs(sodium);
    const contentKey = generateContentKey(sodium);
    const videoEnvelope = encryptMedia(sodium, VIDEO, {
      itemId: ITEM_ID,
      revision: 1,
      part: 'video',
      contentKey,
    });
    const opened = signedForBob(sodium, alice, bob, contentKey, videoEnvelope, 'photo');

    // Act + Assert
    expect(() => openItemMedia(sodium, opened)).toThrow(
      expect.objectContaining({ code: 'DECRYPTION_FAILED' }),
    );
  });

  it('refuse sans le déchiffrer un fichier de photo entre 25 et 50 Mio, pourtant signé comme photo', async () => {
    // Arrange : expéditeur malveillant qui contourne encryptMedia : chiffré
    // authentique au rôle photo, de 25 Mio + 1 octet, signé avec son empreinte.
    const sodium = await loadTestBackend();
    const alice = generateUserKeyPairs(sodium);
    const bob = generateUserKeyPairs(sodium);
    const contentKey = generateContentKey(sodium);
    const nonce = sodium.randomBytes(AEAD_NONCE_BYTES);
    const ciphertext = sodium.aeadEncrypt(
      new Uint8Array(MAX_MEDIA_BYTES + 1),
      `lueur/media/v1|${ITEM_ID}|1|photo`,
      nonce,
      contentKey,
    );
    const envelope = new Uint8Array(1 + nonce.length + ciphertext.length);
    envelope.set([MEDIA_FORMAT_VERSION]);
    envelope.set(nonce, 1);
    envelope.set(ciphertext, 1 + nonce.length);
    const opened = signedForBob(sodium, alice, bob, contentKey, envelope, 'photo');
    let aeadCalls = 0;
    const spying: SodiumBackend = {
      ...sodium,
      aeadDecrypt: (...args) => {
        aeadCalls += 1;
        return sodium.aeadDecrypt(...args);
      },
    };

    // Act + Assert : refus par la borne du type signé, sans tentative AEAD.
    expect(envelope.length).toBeGreaterThan(MAX_MEDIA_ENVELOPE_BYTES);
    expect(envelope.length).toBeLessThan(MAX_VIDEO_ENVELOPE_BYTES);
    expect(() => openItemMedia(spying, opened)).toThrow(
      expect.objectContaining({ code: 'DECRYPTION_FAILED' }),
    );
    expect(aeadCalls).toBe(0);
  });

  it('scelle et ouvre une vidéo de 50 Mio exactement', async () => {
    // Arrange
    const big = new Uint8Array(MAX_VIDEO_BYTES).fill(0x3c);
    const scenario = await setup({ mediaType: 'video', photo: big });

    // Act
    const opened = openItemMedia(scenario.sodium, bobOpensPhoto(scenario));

    // Assert
    expect(scenario.sealed.photoEnvelope).toHaveLength(MAX_VIDEO_ENVELOPE_BYTES);
    expect(opened).toEqual(big);
  });

  it.each([
    [
      'une vidéo de 50 Mio + 1 octet',
      { mediaType: 'video', photo: new Uint8Array(MAX_VIDEO_BYTES + 1) },
    ],
    [
      'une photo de 25 Mio + 1 octet',
      { mediaType: 'photo', photo: new Uint8Array(MAX_MEDIA_BYTES + 1) },
    ],
    [
      'la miniature de 25 Mio + 1 octet d’une vidéo',
      { mediaType: 'video', photo: VIDEO, thumbnail: new Uint8Array(MAX_MEDIA_BYTES + 1) },
    ],
  ] as const)('refuse au scellement %s', async (_label, change) => {
    // Arrange
    const sodium = await loadTestBackend();
    const { input } = await setup();

    // Act + Assert
    expect(() => sealItem(sodium, { ...input, ...change })).toThrow(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    );
  });

  it('laisse arriver jusqu’au contrôle d’empreinte un fichier principal au-delà de 25 Mio (vidéo possible)', async () => {
    const scenario = await setup();
    expectRefusedBeforeDecryption(
      scenario,
      { ...bobOpensPhoto(scenario), envelope: new Uint8Array(MAX_MEDIA_ENVELOPE_BYTES + 1) },
      'INVALID_SIGNATURE',
    );
  });

  it('refuse une miniature au-delà de 25 Mio sans la hacher, même pour une vidéo', async () => {
    // Arrange
    const scenario = await setup({ mediaType: 'video', photo: VIDEO });
    let hashCalls = 0;
    const counting: SodiumBackend = {
      ...scenario.sodium,
      genericHash: (...args) => {
        hashCalls += 1;
        return scenario.sodium.genericHash(...args);
      },
    };

    // Act + Assert
    expect(() =>
      openItemMedia(counting, {
        ...bobOpensPhoto(scenario),
        part: 'thumbnail',
        envelope: new Uint8Array(MAX_MEDIA_ENVELOPE_BYTES + 1),
      }),
    ).toThrow(expect.objectContaining({ code: 'DECRYPTION_FAILED' }));
    expect(hashCalls).toBe(0);
  });
});

/**
 * Signe pour Bob un item dont le fichier principal est donné, puis renvoie
 * les paramètres d'ouverture de Bob (scénario d'expéditeur fautif).
 *
 * @param sodium - Implémentation libsodium.
 * @param alice - Expéditrice.
 * @param bob - Destinataire.
 * @param contentKey - Clé de contenu.
 * @param envelope - Fichier principal chiffré.
 * @param mediaType - Type signé.
 * @returns Les paramètres d'ouverture.
 */
function signedForBob(
  sodium: SodiumBackend,
  alice: UserKeyPairs,
  bob: UserKeyPairs,
  contentKey: Uint8Array,
  envelope: Uint8Array,
  mediaType: ItemSignatureFields['mediaType'],
): OpenItemMediaInput {
  const fields: ItemSignatureFields = {
    itemId: ITEM_ID,
    revision: 1,
    calendarId: '0190f8f6-0000-7000-8000-000000000001',
    senderId: ALICE_ID,
    revealLocal: '2026-12-01T00:00:00',
    mediaType,
    photoHash: hashMediaEnvelope(sodium, envelope),
    thumbnailHash: new Uint8Array(32),
  };
  const wrappedKey = wrapContentKey(sodium, contentKey, bob.encryption.publicKey);
  const grant = { recipientId: BOB_ID, wrappedKey };
  const signature = signItemForRecipient(sodium, fields, grant, alice.signing.privateKey);
  return {
    fields,
    grant: { ...grant, signature },
    part: 'photo',
    envelope,
    recipientId: BOB_ID,
    recipientEncryptionKeyPair: bob.encryption,
    senderSigningPublicKey: alice.signing.publicKey,
    expected: { itemId: ITEM_ID, calendarId: fields.calendarId, senderId: ALICE_ID },
    minimumRevision: 1,
  };
}
