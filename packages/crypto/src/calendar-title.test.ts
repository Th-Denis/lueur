/**
 * Tests du titre chiffré d'un calendrier (étape 5b, ADR 0015).
 *
 * Règles protégées :
 * - le titre est scellé pour chaque membre, rempli à 256 octets : tous les
 *   scellés font 304 octets, quelle que soit la longueur du titre ;
 * - la signature du propriétaire lie la copie au calendrier, au propriétaire,
 *   à la révision, au membre et au scellé ; rien n'est ouvert avant qu'elle
 *   soit vérifiée ;
 * - un ancien titre (révision plus basse) est refusé ;
 * - un contenu ouvert qui n'a pas la forme produite par Lueur est refusé.
 */
import { describe, expect, it } from 'vitest';

import { concatBytes, lengthPrefixed, uint32, utf8 } from './bytes';
import {
  encodeCalendarTitleForSignature,
  MAX_CALENDAR_TITLE_BYTES,
  openCalendarTitle,
  SEALED_CALENDAR_TITLE_BYTES,
  sealCalendarTitle,
  type OpenCalendarTitleInput,
  type SealedCalendarTitle,
} from './calendar-title';
import { DOMAIN } from './constants';
import { CryptoError } from './errors';
import { generateUserKeyPairs } from './keys';
import type { SodiumBackend } from './sodium/sodium-backend';
import { flipBit, loadTestBackend } from './test-support';

/** Identifiants fictifs (UUID canoniques). */
const CALENDAR_ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a8e';
const OTHER_CALENDAR_ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a9f';
const OWNER_ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const RECIPIENT_ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a6c';
const OTHER_ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a7d';

/**
 * Renvoie le code d'une `CryptoError` levée par `operation`.
 *
 * @param operation - Opération censée échouer.
 * @returns Le code de l'erreur.
 */
function errorCode(operation: () => unknown): string {
  try {
    operation();
  } catch (error) {
    if (error instanceof CryptoError) {
      return error.code;
    }
    throw error;
  }
  throw new Error('Aucune erreur levée.');
}

/**
 * Renvoie la copie à la position donnée, ou échoue si elle manque.
 *
 * @param copies - Copies produites par `sealCalendarTitle`.
 * @param index - Position attendue.
 * @returns La copie.
 */
function copyAt(copies: readonly SealedCalendarTitle[], index: number): SealedCalendarTitle {
  const copy = copies[index];
  if (copy === undefined) {
    throw new Error('Copie attendue.');
  }
  return copy;
}

/**
 * Prépare un propriétaire, un destinataire et les copies d'un titre.
 *
 * @param title - Titre à sceller.
 * @returns libsodium, clés, copies et paramètres d'ouverture du destinataire.
 */
async function setUp(title = 'Calendrier de l’Avent de Mamie 🎄') {
  const sodium = await loadTestBackend();
  const owner = generateUserKeyPairs(sodium);
  const recipient = generateUserKeyPairs(sodium);
  const copies = sealCalendarTitle(sodium, {
    calendarId: CALENDAR_ID,
    ownerId: OWNER_ID,
    titleRevision: 2,
    title,
    members: [
      { memberId: OWNER_ID, encryptionPublicKey: owner.encryption.publicKey },
      { memberId: RECIPIENT_ID, encryptionPublicKey: recipient.encryption.publicKey },
    ],
    ownerSigningPrivateKey: owner.signing.privateKey,
  });
  const recipientCopy = copyAt(copies, 1);
  const openInput: OpenCalendarTitleInput = {
    expected: { calendarId: CALENDAR_ID, ownerId: OWNER_ID },
    titleRevision: 2,
    copy: recipientCopy,
    memberId: RECIPIENT_ID,
    memberEncryptionKeyPair: recipient.encryption,
    ownerSigningPublicKey: owner.signing.publicKey,
    minimumTitleRevision: 1,
  };
  return { sodium, owner, recipient, copies, recipientCopy, openInput };
}

/**
 * Scelle un bloc arbitraire pour le destinataire et le signe comme le ferait
 * un propriétaire (pour tester le contrôle du remplissage).
 *
 * @param sodium - libsodium.
 * @param context - Clés et paramètres d'ouverture.
 * @param padded - Bloc à sceller à la place d'un titre rempli.
 * @returns Les paramètres d'ouverture avec cette copie forgée.
 */
function forgeCopy(
  sodium: SodiumBackend,
  context: Awaited<ReturnType<typeof setUp>>,
  padded: Uint8Array,
): OpenCalendarTitleInput {
  const sealedTitle = sodium.boxSeal(padded, context.recipient.encryption.publicKey);
  const message = encodeCalendarTitleForSignature(sodium, {
    calendarId: CALENDAR_ID,
    ownerId: OWNER_ID,
    titleRevision: 2,
    memberId: RECIPIENT_ID,
    sealedTitle,
  });
  const signature = sodium.signDetached(message, context.owner.signing.privateKey);
  return { ...context.openInput, copy: { memberId: RECIPIENT_ID, sealedTitle, signature } };
}

describe('sealCalendarTitle', () => {
  it('produit une copie par membre, de 304 octets, qui s’ouvre avec le bon titre', async () => {
    // Arrange
    const context = await setUp();
    // Act
    const title = openCalendarTitle(context.sodium, context.openInput);
    const ownerTitle = openCalendarTitle(context.sodium, {
      ...context.openInput,
      copy: copyAt(context.copies, 0),
      memberId: OWNER_ID,
      memberEncryptionKeyPair: context.owner.encryption,
    });
    // Assert
    expect(context.copies.map((copy) => copy.memberId)).toEqual([OWNER_ID, RECIPIENT_ID]);
    for (const copy of context.copies) {
      expect(copy.sealedTitle).toHaveLength(SEALED_CALENDAR_TITLE_BYTES);
      expect(copy.signature).toHaveLength(64);
    }
    expect(title).toBe('Calendrier de l’Avent de Mamie 🎄');
    expect(ownerTitle).toBe(title);
  });

  it('ne révèle pas la longueur du titre : scellé de même taille pour 1 et 254 octets', async () => {
    const short = await setUp('A');
    const long = await setUp('é'.repeat(80));
    expect(short.recipientCopy.sealedTitle).toHaveLength(SEALED_CALENDAR_TITLE_BYTES);
    expect(long.recipientCopy.sealedTitle).toHaveLength(SEALED_CALENDAR_TITLE_BYTES);
    expect(openCalendarTitle(long.sodium, long.openInput)).toBe('é'.repeat(80));
  });

  it('accepte exactement 254 octets UTF-8 et refuse 255', async () => {
    // 63 émojis de 4 octets + 2 octets ASCII = 254 octets, 65 caractères.
    const maxTitle = '🎁'.repeat(63) + 'ab';
    expect(utf8(maxTitle)).toHaveLength(MAX_CALENDAR_TITLE_BYTES);
    const context = await setUp(maxTitle);
    expect(openCalendarTitle(context.sodium, context.openInput)).toBe(maxTitle);
    await expect(setUp(maxTitle + 'c')).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('accepte 80 caractères et refuse le 81e', async () => {
    await expect(setUp('a'.repeat(80))).resolves.toBeDefined();
    await expect(setUp('a'.repeat(81))).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('refuse un titre vide, non textuel ou contenant une moitié de paire isolée', async () => {
    await expect(setUp('')).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(setUp('\uD83C')).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(setUp(42 as unknown as string)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('refuse une liste de membres vide, un doublon, un identifiant ou une clé mal formés', async () => {
    const sodium = await loadTestBackend();
    const owner = generateUserKeyPairs(sodium);
    const base = {
      calendarId: CALENDAR_ID,
      ownerId: OWNER_ID,
      titleRevision: 1,
      title: 'Noël',
      ownerSigningPrivateKey: owner.signing.privateKey,
    };
    const member = { memberId: OWNER_ID, encryptionPublicKey: owner.encryption.publicKey };
    expect(errorCode(() => sealCalendarTitle(sodium, { ...base, members: [] }))).toBe(
      'INVALID_INPUT',
    );
    expect(errorCode(() => sealCalendarTitle(sodium, { ...base, members: [member, member] }))).toBe(
      'INVALID_INPUT',
    );
    expect(
      errorCode(() =>
        sealCalendarTitle(sodium, {
          ...base,
          members: [{ ...member, memberId: OWNER_ID.toUpperCase() }],
        }),
      ),
    ).toBe('INVALID_INPUT');
    expect(
      errorCode(() =>
        sealCalendarTitle(sodium, {
          ...base,
          members: [{ ...member, encryptionPublicKey: new Uint8Array(31) }],
        }),
      ),
    ).toBe('INVALID_INPUT');
    expect(
      errorCode(() =>
        sealCalendarTitle(sodium, {
          ...base,
          members: [member],
          ownerSigningPrivateKey: new Uint8Array(32),
        }),
      ),
    ).toBe('INVALID_INPUT');
    expect(
      errorCode(() => sealCalendarTitle(sodium, { ...base, members: [member], titleRevision: 0 })),
    ).toBe('INVALID_INPUT');
    expect(
      errorCode(() =>
        sealCalendarTitle(sodium, { ...base, members: [member], calendarId: 'calendrier' }),
      ),
    ).toBe('INVALID_INPUT');
  });

  it('scelle différemment à chaque appel (paire éphémère neuve)', async () => {
    const first = await setUp('Noël');
    const second = await setUp('Noël');
    expect(first.recipientCopy.sealedTitle).not.toEqual(second.recipientCopy.sealedTitle);
  });
});

describe('encodeCalendarTitleForSignature', () => {
  it('construit le message canonique documenté (domaine, champs préfixés, révision sur 4 octets)', async () => {
    const { sodium, recipientCopy } = await setUp();
    const message = encodeCalendarTitleForSignature(sodium, {
      calendarId: CALENDAR_ID,
      ownerId: OWNER_ID,
      titleRevision: 2,
      memberId: RECIPIENT_ID,
      sealedTitle: recipientCopy.sealedTitle,
    });
    const expected = concatBytes(
      lengthPrefixed(utf8(DOMAIN.calendarTitle)),
      lengthPrefixed(utf8(CALENDAR_ID)),
      lengthPrefixed(utf8(OWNER_ID)),
      uint32(2),
      lengthPrefixed(utf8(RECIPIENT_ID)),
      lengthPrefixed(sodium.genericHash(32, recipientCopy.sealedTitle)),
    );
    expect(message).toEqual(expected);
    expect(DOMAIN.calendarTitle).toBe('lueur/calendar-title/v1');
  });
});

describe('openCalendarTitle', () => {
  it('refuse la copie d’un autre membre avant toute vérification', async () => {
    const context = await setUp();
    expect(
      errorCode(() =>
        openCalendarTitle(context.sodium, {
          ...context.openInput,
          copy: copyAt(context.copies, 0),
        }),
      ),
    ).toBe('INVALID_SIGNATURE');
  });

  it('refuse une copie réétiquetée pour moi mais signée pour un autre membre', async () => {
    const context = await setUp();
    const ownerCopy = copyAt(context.copies, 0);
    expect(
      errorCode(() =>
        openCalendarTitle(context.sodium, {
          ...context.openInput,
          copy: { ...ownerCopy, memberId: RECIPIENT_ID },
        }),
      ),
    ).toBe('INVALID_SIGNATURE');
  });

  it('refuse un autre calendrier, un autre propriétaire ou une autre révision', async () => {
    const context = await setUp();
    const { sodium, openInput } = context;
    expect(
      errorCode(() =>
        openCalendarTitle(sodium, {
          ...openInput,
          expected: { ...openInput.expected, calendarId: OTHER_CALENDAR_ID },
        }),
      ),
    ).toBe('INVALID_SIGNATURE');
    expect(
      errorCode(() =>
        openCalendarTitle(sodium, {
          ...openInput,
          expected: { ...openInput.expected, ownerId: OTHER_ID },
        }),
      ),
    ).toBe('INVALID_SIGNATURE');
    expect(errorCode(() => openCalendarTitle(sodium, { ...openInput, titleRevision: 3 }))).toBe(
      'INVALID_SIGNATURE',
    );
  });

  it('refuse une signature d’un autre compte que le propriétaire attendu', async () => {
    const context = await setUp();
    const impostor = generateUserKeyPairs(context.sodium);
    expect(
      errorCode(() =>
        openCalendarTitle(context.sodium, {
          ...context.openInput,
          ownerSigningPublicKey: impostor.signing.publicKey,
        }),
      ),
    ).toBe('INVALID_SIGNATURE');
  });

  it('refuse un scellé ou une signature altérés, ou de forme inattendue', async () => {
    const context = await setUp();
    const { sodium, openInput, recipientCopy } = context;
    const variants: unknown[] = [
      { ...recipientCopy, sealedTitle: flipBit(recipientCopy.sealedTitle, 100) },
      { ...recipientCopy, signature: flipBit(recipientCopy.signature, 10) },
      { ...recipientCopy, signature: recipientCopy.signature.subarray(0, 63) },
      { ...recipientCopy, signature: 'signature' },
      { ...recipientCopy, sealedTitle: recipientCopy.sealedTitle.subarray(0, 303) },
      { ...recipientCopy, sealedTitle: null },
    ];
    for (const copy of variants) {
      expect(
        errorCode(() =>
          openCalendarTitle(sodium, { ...openInput, copy: copy as SealedCalendarTitle }),
        ),
      ).toBe('INVALID_SIGNATURE');
    }
    // Révision reçue mal formée : signature invalide, pas d'exception brute.
    expect(errorCode(() => openCalendarTitle(sodium, { ...openInput, titleRevision: 0 }))).toBe(
      'INVALID_SIGNATURE',
    );
  });

  it('refuse un ancien titre (révision plus basse que la dernière vue)', async () => {
    const context = await setUp();
    expect(
      errorCode(() =>
        openCalendarTitle(context.sodium, { ...context.openInput, minimumTitleRevision: 3 }),
      ),
    ).toBe('STALE_REVISION');
    expect(
      openCalendarTitle(context.sodium, { ...context.openInput, minimumTitleRevision: 2 }),
    ).toBe('Calendrier de l’Avent de Mamie 🎄');
  });

  it('refuse un scellé signé mais destiné à une autre clé (ne s’ouvre pas)', async () => {
    const context = await setUp();
    const other = generateUserKeyPairs(context.sodium);
    expect(
      errorCode(() =>
        openCalendarTitle(context.sodium, {
          ...context.openInput,
          memberEncryptionKeyPair: other.encryption,
        }),
      ),
    ).toBe('DECRYPTION_FAILED');
  });

  it('refuse un contenu signé dont le remplissage n’a pas la forme de Lueur', async () => {
    const context = await setUp();
    const { sodium } = context;
    const blocks: Uint8Array[] = [];
    // Longueur nulle.
    blocks.push(new Uint8Array(256));
    // Longueur supérieure à 254.
    const tooLong = new Uint8Array(256);
    new DataView(tooLong.buffer).setUint16(0, 255);
    blocks.push(tooLong);
    // Remplissage non nul après le titre.
    const dirty = new Uint8Array(256);
    new DataView(dirty.buffer).setUint16(0, 1);
    dirty[2] = 0x41;
    dirty[200] = 1;
    blocks.push(dirty);
    // UTF-8 invalide.
    const badUtf8 = new Uint8Array(256);
    new DataView(badUtf8.buffer).setUint16(0, 1);
    badUtf8[2] = 0xff;
    blocks.push(badUtf8);
    // Séquences UTF-8 invalides que TextDecoder refuserait aussi : forme trop
    // longue (C0 AF pour « / »), moitié de paire encodée (ED A0 80), séquence
    // tronquée (E2 82), point de code au-delà de U+10FFFF (F4 90 80 80).
    for (const invalidSequence of [
      [0xc0, 0xaf],
      [0xed, 0xa0, 0x80],
      [0xe2, 0x82],
      [0xf4, 0x90, 0x80, 0x80],
    ]) {
      const block = new Uint8Array(256);
      new DataView(block.buffer).setUint16(0, invalidSequence.length);
      block.set(invalidSequence, 2);
      blocks.push(block);
    }
    // 81 caractères (dans 254 octets).
    const tooManyCharacters = new Uint8Array(256);
    new DataView(tooManyCharacters.buffer).setUint16(0, 81);
    tooManyCharacters.fill(0x61, 2, 83);
    blocks.push(tooManyCharacters);
    // Bloc de mauvaise taille (255 octets) : le scellé fait alors 303 octets,
    // refusé dès la signature.
    for (const block of blocks) {
      expect(errorCode(() => openCalendarTitle(sodium, forgeCopy(sodium, context, block)))).toBe(
        'DECRYPTION_FAILED',
      );
    }
    // Contrôle : un bloc bien formé forgé de la même façon s'ouvre.
    const valid = new Uint8Array(256);
    new DataView(valid.buffer).setUint16(0, 1);
    valid[2] = 0x41;
    expect(openCalendarTitle(sodium, forgeCopy(sodium, context, valid))).toBe('A');
  });

  it('refuse des paramètres de l’application mal formés (erreur de programmation)', async () => {
    const context = await setUp();
    const { sodium, openInput } = context;
    expect(
      errorCode(() =>
        openCalendarTitle(sodium, {
          ...openInput,
          expected: { ...openInput.expected, calendarId: 'x' },
        }),
      ),
    ).toBe('INVALID_INPUT');
    expect(errorCode(() => openCalendarTitle(sodium, { ...openInput, memberId: 'x' }))).toBe(
      'INVALID_INPUT',
    );
    expect(
      errorCode(() =>
        openCalendarTitle(sodium, { ...openInput, minimumTitleRevision: Number.NaN }),
      ),
    ).toBe('INVALID_INPUT');
    expect(
      errorCode(() =>
        openCalendarTitle(sodium, { ...openInput, ownerSigningPublicKey: new Uint8Array(31) }),
      ),
    ).toBe('INVALID_INPUT');
    expect(
      errorCode(() =>
        openCalendarTitle(sodium, {
          ...openInput,
          memberEncryptionKeyPair: {
            ...openInput.memberEncryptionKeyPair,
            privateKey: new Uint8Array(31),
          },
        }),
      ),
    ).toBe('INVALID_INPUT');
  });

  it('convertit une panne de libsodium à la vérification en OPERATION_FAILED, jamais en succès', async () => {
    const context = await setUp();
    const failing: SodiumBackend = {
      ...context.sodium,
      verifyDetached: () => {
        throw new Error('panne');
      },
    };
    expect(errorCode(() => openCalendarTitle(failing, context.openInput))).toBe('OPERATION_FAILED');
  });

  it('refuse un bloc ouvert de taille inattendue (défense en profondeur)', async () => {
    const context = await setUp();
    // Impossible avec libsodium (scellé de 304 octets signé → bloc de 256),
    // simulé par une implémentation fautive.
    const faulty: SodiumBackend = {
      ...context.sodium,
      boxSealOpen: () => new Uint8Array(255),
    };
    expect(errorCode(() => openCalendarTitle(faulty, context.openInput))).toBe('DECRYPTION_FAILED');
  });

  it('relaie une panne de libsodium pendant le calcul de l’empreinte', async () => {
    const context = await setUp();
    const failing: SodiumBackend = {
      ...context.sodium,
      genericHash: () => {
        throw new Error('panne');
      },
    };
    expect(errorCode(() => openCalendarTitle(failing, context.openInput))).toBe('OPERATION_FAILED');
  });
});
