/**
 * Tests du scellement des photos dans le navigateur et de l'accès donné après
 * coup à un destinataire ajouté (étape 5c-2, ADR 0017, D1 et D5), avec la
 * VRAIE implémentation libsodium (`loadLueurCrypto`) : aucune doublure de la
 * cryptographie.
 *
 * Règles protégées :
 * - `sealPhoto` : un accès pour le propriétaire PUIS pour chaque destinataire
 *   (la base exige l'ensemble exact) ; tailles annoncées = longueurs exactes
 *   des fichiers chiffrés ; empreintes en base64url de 32 octets ; les
 *   fichiers chiffrés ne contiennent pas la photo en clair (règle 1) ;
 *   chaque destinataire ouvre la photo et la miniature avec `openItemMedia`
 *   et SA paire de clés ; un tiers ne le peut pas ;
 * - `extendGrants` (D1) : items en attente ignorés ; accès du propriétaire
 *   absent, base64url invalide, signature ou clé enveloppée altérées d'un
 *   seul bit, item d'un autre calendrier, révision inférieure au plancher
 *   (rejeu, ou item retiré dont le plancher vaut 2^31 − 1, relecture 5c-2,
 *   N3) → item compté `refused`, aucun accès produit, sans lever ; le
 *   nouveau destinataire ouvre la photo avec l'accès produit ; une panne de
 *   libsodium (`OPERATION_FAILED`) ou une erreur inattendue est propagée ;
 * - vidéo (ADR 0037) : le type choisi est signé et annoncé tel quel
 *   (`media.mediaType`) ; une vidéo scellée ne s'ouvre qu'annoncée comme
 *   vidéo ; `extendGrants` signe le type de l'item, et refuse un item dont
 *   le type annoncé par le serveur diffère du type signé.
 */
import { base64UrlToBytes, bytesToBase64Url, type MediaType } from '@lueur/core';
import { CryptoError, loadLueurCrypto, type LueurCrypto, type UserKeyPairs } from '@lueur/crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import type { OwnedItem } from '../application/item-ports';
import { extendGrants, sealPhoto, type SealedPhoto, type SealPhotoInput } from './item-sealing';
import type { TitleRecipient } from './title-copies';

/** Comptes, calendriers et items de test. */
const OWNER_ID = '0190f0f0-0000-7000-8000-000000000001';
const BEA_ID = '0190f0f0-0000-7000-8000-0000000000c2';
const MARC_ID = '0190f0f0-0000-7000-8000-0000000000c3';
const ZOE_ID = '0190f0f0-0000-7000-8000-0000000000c4';
const CALENDAR_ID = '0190f0f0-0000-7000-8000-0000000000d1';
const OTHER_CALENDAR_ID = '0190f0f0-0000-7000-8000-0000000000d2';
const ITEM_ID = '0190f0f0-0000-7000-8000-0000000000e1';
const PENDING_ITEM_ID = '0190f0f0-0000-7000-8000-0000000000e2';
const REVEAL_LOCAL = '2026-12-01T08:00:00';
/** Plancher posé sur un item retiré (relecture 5c-2, N3). */
const RETIRED_ITEM_REVISION = 2_147_483_647;

/** Photo et miniature de test, avec une séquence distinctive. */
const PHOTO = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, ...Buffer.from('PHOTO-LUEUR-7Q2'), 1, 2, 3]);
const THUMBNAIL = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, ...Buffer.from('MINI-LUEUR-3K8')]);

let crypto: LueurCrypto;
let owner: UserKeyPairs;
let bea: UserKeyPairs;
let marc: UserKeyPairs;
let zoe: UserKeyPairs;

beforeAll(async () => {
  crypto = await loadLueurCrypto();
  owner = crypto.generateUserKeyPairs();
  bea = crypto.generateUserKeyPairs();
  marc = crypto.generateUserKeyPairs();
  zoe = crypto.generateUserKeyPairs();
});

/**
 * Destinataire tel que la page le transmet.
 *
 * @param userId - Compte.
 * @param keys - Paire du compte.
 * @returns Le destinataire.
 */
function recipient(userId: string, keys: UserKeyPairs): TitleRecipient {
  return { userId, publicKeys: crypto.getPublicKeys(keys) };
}

/**
 * Saisie de scellement par défaut (deux destinataires).
 *
 * @param overrides - Champs à remplacer.
 * @returns La saisie.
 */
function sealInput(overrides: Partial<SealPhotoInput> = {}): SealPhotoInput {
  return {
    calendarId: CALENDAR_ID,
    itemId: ITEM_ID,
    revision: 1,
    ownerId: OWNER_ID,
    revealLocal: REVEAL_LOCAL,
    mediaType: 'photo',
    photo: PHOTO,
    thumbnail: THUMBNAIL,
    ownerKeys: owner,
    recipients: [recipient(BEA_ID, bea), recipient(MARC_ID, marc)],
    ...overrides,
  };
}

/**
 * Décode une valeur base64url, en échouant le test si elle est invalide.
 *
 * @param value - Valeur encodée.
 * @returns Les octets.
 */
function decode(value: string): Uint8Array {
  const decoded = base64UrlToBytes(value);
  if (decoded === null) {
    throw new Error('base64url invalide');
  }
  return decoded;
}

/**
 * Inverse un bit d'une valeur base64url.
 *
 * @param value - Valeur encodée.
 * @param index - Octet à altérer.
 * @returns La valeur altérée, réencodée.
 */
function flipBit(value: string, index = 0): string {
  const decoded = decode(value);
  decoded[index] = (decoded[index] ?? 0) ^ 0x01;
  return bytesToBase64Url(decoded);
}

/**
 * Item de la page construit à partir d'une photo scellée, avec l'accès du
 * propriétaire comme la RLS le montre pour un item prêt.
 *
 * @param sealed - Photo scellée.
 * @param overrides - Champs à remplacer.
 * @returns L'item.
 */
function ownedItemOf(sealed: SealedPhoto, overrides: Partial<OwnedItem> = {}): OwnedItem {
  const ownerGrant = sealed.media.grants.find((grant) => grant.recipientId === OWNER_ID);
  return {
    id: ITEM_ID,
    revision: 1,
    revealLocal: REVEAL_LOCAL,
    mediaType: 'photo',
    status: 'ready',
    photoHash: sealed.media.photoHash,
    thumbnailHash: sealed.media.thumbnailHash,
    ownerGrant:
      ownerGrant === undefined
        ? null
        : { wrappedKey: ownerGrant.wrappedKey, signature: ownerGrant.signature },
    frozen: false,
    ...overrides,
  };
}

/**
 * Ouvre, comme le ferait un destinataire, un fichier d'une photo scellée.
 *
 * @param sealed - Photo scellée.
 * @param grant - Accès du destinataire (base64url).
 * @param memberId - Destinataire.
 * @param keys - Paire du destinataire.
 * @param part - Fichier à ouvrir.
 * @param revision - Révision signée.
 * @param mediaType - Type annoncé.
 * @returns Les octets en clair.
 */
function openAs(
  sealed: SealedPhoto,
  grant: { wrappedKey: string; signature: string },
  memberId: string,
  keys: UserKeyPairs,
  part: 'photo' | 'thumbnail' = 'photo',
  revision = 1,
  mediaType: MediaType = 'photo',
): Uint8Array {
  return crypto.openItemMedia({
    expected: { itemId: ITEM_ID, calendarId: CALENDAR_ID, senderId: OWNER_ID },
    fields: {
      itemId: ITEM_ID,
      revision,
      calendarId: CALENDAR_ID,
      senderId: OWNER_ID,
      revealLocal: REVEAL_LOCAL,
      mediaType,
      photoHash: decode(sealed.media.photoHash),
      thumbnailHash: decode(sealed.media.thumbnailHash),
    },
    grant: {
      recipientId: memberId,
      wrappedKey: decode(grant.wrappedKey),
      signature: decode(grant.signature),
    },
    part,
    envelope: part === 'photo' ? sealed.photoEnvelope : sealed.thumbnailEnvelope,
    recipientId: memberId,
    recipientEncryptionKeyPair: keys.encryption,
    senderSigningPublicKey: owner.signing.publicKey,
    minimumRevision: 1,
  });
}

/**
 * Accès d'un membre dans une photo scellée.
 *
 * @param sealed - Photo scellée.
 * @param memberId - Membre.
 * @returns Son accès.
 */
function grantOf(sealed: SealedPhoto, memberId: string): { wrappedKey: string; signature: string } {
  const grant = sealed.media.grants.find((candidate) => candidate.recipientId === memberId);
  if (grant === undefined) {
    throw new Error('accès absent');
  }
  return grant;
}

describe('sealPhoto', () => {
  it('produit un accès pour le propriétaire puis pour chaque destinataire, dans l’ordre', () => {
    // Act
    const sealed = sealPhoto(crypto, sealInput());

    // Assert
    expect(sealed.media.grants.map((grant) => grant.recipientId)).toEqual([
      OWNER_ID,
      BEA_ID,
      MARC_ID,
    ]);
    for (const grant of sealed.media.grants) {
      expect(decode(grant.wrappedKey)).toHaveLength(80);
      expect(decode(grant.signature)).toHaveLength(64);
    }
  });

  it('annonce les tailles exactes des fichiers chiffrés et des empreintes de 32 octets', () => {
    // Act
    const sealed = sealPhoto(crypto, sealInput());

    // Assert : en-tête (25) + étiquette (16) autour du contenu.
    expect(sealed.media.photoSize).toBe(sealed.photoEnvelope.length);
    expect(sealed.media.thumbnailSize).toBe(sealed.thumbnailEnvelope.length);
    expect(sealed.photoEnvelope.length).toBe(PHOTO.length + 41);
    expect(sealed.thumbnailEnvelope.length).toBe(THUMBNAIL.length + 41);
    expect(sealed.media.photoHash).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(decode(sealed.media.photoHash)).toHaveLength(32);
    expect(decode(sealed.media.thumbnailHash)).toHaveLength(32);
    expect(sealed.media.photoHash).not.toBe(sealed.media.thumbnailHash);
  });

  it('ne laisse pas la photo en clair dans les fichiers chiffrés (règle 1)', () => {
    // Act
    const sealed = sealPhoto(crypto, sealInput());

    // Assert
    for (const envelope of [sealed.photoEnvelope, sealed.thumbnailEnvelope]) {
      const text = Buffer.from(envelope).toString('latin1');
      expect(text).not.toContain('PHOTO-LUEUR-7Q2');
      expect(text).not.toContain('MINI-LUEUR-3K8');
      expect([...envelope.subarray(0, 3)]).not.toEqual([0xff, 0xd8, 0xff]);
    }
  });

  it('permet à chaque destinataire, et au propriétaire, d’ouvrir la photo et la miniature', () => {
    // Act
    const sealed = sealPhoto(crypto, sealInput());

    // Assert
    expect(openAs(sealed, grantOf(sealed, BEA_ID), BEA_ID, bea)).toEqual(PHOTO);
    expect(openAs(sealed, grantOf(sealed, MARC_ID), MARC_ID, marc, 'thumbnail')).toEqual(THUMBNAIL);
    expect(openAs(sealed, grantOf(sealed, OWNER_ID), OWNER_ID, owner)).toEqual(PHOTO);
  });

  it('n’ouvre pas la photo pour un tiers qui se sert de l’accès d’un autre', () => {
    // Arrange
    const sealed = sealPhoto(crypto, sealInput());

    // Act + Assert : la clé enveloppée de Béa ne s'ouvre pas avec la paire de Zoé.
    expect(() => openAs(sealed, grantOf(sealed, BEA_ID), BEA_ID, zoe)).toThrow(CryptoError);
  });

  it('scelle pour le propriétaire seul quand le calendrier n’a aucun destinataire', () => {
    expect(
      sealPhoto(crypto, sealInput({ recipients: [] })).media.grants.map((g) => g.recipientId),
    ).toEqual([OWNER_ID]);
  });

  it('refuse une date d’ouverture mal formée (INVALID_INPUT)', () => {
    expect(() => sealPhoto(crypto, sealInput({ revealLocal: '2026-12-01T08:00' }))).toThrow(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    );
  });
});

describe('sealPhoto : vidéo (ADR 0037)', () => {
  it('annonce le type photo choisi', () => {
    expect(sealPhoto(crypto, sealInput()).media.mediaType).toBe('photo');
  });

  it('annonce le type video, et la vidéo ne s’ouvre qu’annoncée comme vidéo', () => {
    // Arrange
    const sealed = sealPhoto(crypto, sealInput({ mediaType: 'video' }));
    const grant = grantOf(sealed, BEA_ID);

    // Act + Assert
    expect(sealed.media.mediaType).toBe('video');
    expect(openAs(sealed, grant, BEA_ID, bea, 'photo', 1, 'video')).toEqual(PHOTO);
    expect(openAs(sealed, grant, BEA_ID, bea, 'thumbnail', 1, 'video')).toEqual(THUMBNAIL);
    expect(() => openAs(sealed, grant, BEA_ID, bea, 'photo', 1, 'photo')).toThrow(
      expect.objectContaining({ code: 'INVALID_SIGNATURE' }),
    );
  });
});

describe('extendGrants', () => {
  /**
   * Entrée par défaut : Zoé ajoutée, plancher 1.
   *
   * @param items - Items du calendrier.
   * @param minimumRevision - Plancher de chaque item.
   * @returns L'entrée.
   */
  const extendInput = (items: readonly OwnedItem[], minimumRevision: () => number = () => 1) => ({
    calendarId: CALENDAR_ID,
    ownerId: OWNER_ID,
    ownerKeys: owner,
    items,
    recipient: recipient(ZOE_ID, zoe),
    minimumRevision,
  });

  it('donne au destinataire ajouté un accès qui ouvre la photo', () => {
    // Arrange
    const sealed = sealPhoto(crypto, sealInput());

    // Act
    const result = extendGrants(crypto, extendInput([ownedItemOf(sealed)]));

    // Assert
    expect(result.refused).toBe(0);
    expect(result.keys).toHaveLength(1);
    const [key] = result.keys;
    expect(key?.itemId).toBe(ITEM_ID);
    expect(key?.revision).toBe(1);
    if (key === undefined) {
      throw new Error('accès absent');
    }
    expect(openAs(sealed, key, ZOE_ID, zoe)).toEqual(PHOTO);
    expect(openAs(sealed, key, ZOE_ID, zoe, 'thumbnail')).toEqual(THUMBNAIL);
  });

  it('donne au destinataire ajouté un accès qui ouvre une vidéo, type signé compris', () => {
    // Arrange
    const sealed = sealPhoto(crypto, sealInput({ mediaType: 'video' }));

    // Act
    const result = extendGrants(crypto, extendInput([ownedItemOf(sealed, { mediaType: 'video' })]));

    // Assert
    expect(result.refused).toBe(0);
    const [key] = result.keys;
    if (key === undefined) {
      throw new Error('accès absent');
    }
    expect(openAs(sealed, key, ZOE_ID, zoe, 'photo', 1, 'video')).toEqual(PHOTO);
  });

  it.each([
    ['une vidéo annoncée comme photo', 'video', 'photo'],
    ['une photo annoncée comme vidéo', 'photo', 'video'],
  ] as const)(
    'refuse %s par le serveur, sans lever ni produire d’accès',
    (_label, sealedAs, announcedAs) => {
      // Arrange
      const sealed = sealPhoto(crypto, sealInput({ mediaType: sealedAs }));

      // Act
      const result = extendGrants(
        crypto,
        extendInput([ownedItemOf(sealed, { mediaType: announcedAs })]),
      );

      // Assert
      expect(result).toEqual({ keys: [], refused: 1 });
    },
  );

  it('ignore les items en attente, sans les compter comme refusés', () => {
    // Arrange
    const sealed = sealPhoto(crypto, sealInput());
    const pending = ownedItemOf(sealed, {
      id: PENDING_ITEM_ID,
      status: 'pending',
      ownerGrant: null,
    });

    // Act
    const result = extendGrants(crypto, extendInput([pending, ownedItemOf(sealed)]));

    // Assert
    expect(result.keys.map((key) => key.itemId)).toEqual([ITEM_ID]);
    expect(result.refused).toBe(0);
  });

  it('interroge le plancher de chaque item par son identifiant', () => {
    // Arrange
    const sealed = sealPhoto(crypto, sealInput());
    const minimumRevision = vi.fn(() => 1);

    // Act
    extendGrants(crypto, extendInput([ownedItemOf(sealed)], minimumRevision));

    // Assert
    expect(minimumRevision).toHaveBeenCalledExactlyOnceWith(ITEM_ID);
  });

  /** Altérations d'un item prêt, chacune refusée. */
  const REFUSED: readonly [string, (sealed: SealedPhoto) => OwnedItem][] = [
    ['accès du propriétaire absent', (s) => ownedItemOf(s, { ownerGrant: null })],
    [
      'clé enveloppée en base64url invalide',
      (s) =>
        ownedItemOf(s, {
          ownerGrant: { wrappedKey: '***', signature: grantOf(s, OWNER_ID).signature },
        }),
    ],
    [
      'signature en base64url invalide',
      (s) =>
        ownedItemOf(s, {
          ownerGrant: { wrappedKey: grantOf(s, OWNER_ID).wrappedKey, signature: 'a b' },
        }),
    ],
    ['empreinte en base64url invalide', (s) => ownedItemOf(s, { photoHash: '%%%' })],
    [
      'signature altérée d’un bit',
      (s) =>
        ownedItemOf(s, {
          ownerGrant: {
            wrappedKey: grantOf(s, OWNER_ID).wrappedKey,
            signature: flipBit(grantOf(s, OWNER_ID).signature, 10),
          },
        }),
    ],
    [
      'clé enveloppée altérée d’un bit',
      (s) =>
        ownedItemOf(s, {
          ownerGrant: {
            wrappedKey: flipBit(grantOf(s, OWNER_ID).wrappedKey, 40),
            signature: grantOf(s, OWNER_ID).signature,
          },
        }),
    ],
    [
      'accès d’un autre membre présenté comme celui du propriétaire',
      (s) => ownedItemOf(s, { ownerGrant: grantOf(s, BEA_ID) }),
    ],
    [
      'empreinte de photo altérée',
      (s) => ownedItemOf(s, { photoHash: flipBit(s.media.photoHash) }),
    ],
    [
      'date d’ouverture changée par le serveur',
      (s) => ownedItemOf(s, { revealLocal: '2026-12-02T08:00:00' }),
    ],
    ['révision annoncée différente de celle signée', (s) => ownedItemOf(s, { revision: 2 })],
  ];

  it.each(REFUSED)('refuse un item dont %s, sans lever ni produire d’accès', (_label, build) => {
    // Arrange
    const sealed = sealPhoto(crypto, sealInput());

    // Act
    const result = extendGrants(crypto, extendInput([build(sealed)]));

    // Assert
    expect(result).toEqual({ keys: [], refused: 1 });
  });

  it('refuse un item scellé pour un autre calendrier', () => {
    // Arrange : photo signée pour un autre calendrier, servie dans celui-ci.
    const sealed = sealPhoto(crypto, sealInput({ calendarId: OTHER_CALENDAR_ID }));

    // Act
    const result = extendGrants(crypto, extendInput([ownedItemOf(sealed)]));

    // Assert
    expect(result).toEqual({ keys: [], refused: 1 });
  });

  it('refuse une révision inférieure au plancher déjà vu (rejeu d’une photo remplacée)', () => {
    // Arrange
    const sealed = sealPhoto(crypto, sealInput());

    // Act
    const result = extendGrants(
      crypto,
      extendInput([ownedItemOf(sealed)], () => 2),
    );

    // Assert
    expect(result).toEqual({ keys: [], refused: 1 });
  });

  it('refuse un item retiré sur cet appareil (plancher 2^31 − 1, relecture 5c-2, N3)', () => {
    // Arrange : le serveur ressert un item que le propriétaire a retiré.
    const sealed = sealPhoto(crypto, sealInput());

    // Act
    const result = extendGrants(
      crypto,
      extendInput([ownedItemOf(sealed)], () => RETIRED_ITEM_REVISION),
    );

    // Assert
    expect(result).toEqual({ keys: [], refused: 1 });
  });

  it('accepte une révision égale au plancher, et partage les autres items malgré un refus', () => {
    // Arrange : item 1 valide en révision 3 ; item 2 altéré.
    const valid = sealPhoto(crypto, sealInput({ revision: 3 }));
    const other = sealPhoto(crypto, sealInput({ itemId: PENDING_ITEM_ID }));
    const items = [
      ownedItemOf(valid, { revision: 3 }),
      ownedItemOf(other, { id: PENDING_ITEM_ID, ownerGrant: null }),
    ];

    // Act
    const result = extendGrants(
      crypto,
      extendInput(items, () => 3),
    );

    // Assert
    expect(result.refused).toBe(1);
    expect(result.keys.map((key) => [key.itemId, key.revision])).toEqual([[ITEM_ID, 3]]);
  });

  it('refuse (INVALID_INPUT compté refused) un destinataire qui serait le propriétaire', () => {
    // Arrange
    const sealed = sealPhoto(crypto, sealInput());

    // Act
    const result = extendGrants(crypto, {
      ...extendInput([ownedItemOf(sealed)]),
      recipient: recipient(OWNER_ID, owner),
    });

    // Assert
    expect(result).toEqual({ keys: [], refused: 1 });
  });

  it.each([
    ['une panne de libsodium (OPERATION_FAILED)', new CryptoError('OPERATION_FAILED', 'panne')],
    ['une erreur inattendue', new Error('inattendue')],
  ])('propage %s au lieu de la compter comme un refus', (_label, failure) => {
    // Arrange
    const sealed = sealPhoto(crypto, sealInput());
    const failing: LueurCrypto = {
      ...crypto,
      extendItemGrant: () => {
        throw failure;
      },
    };

    // Act + Assert
    expect(() => extendGrants(failing, extendInput([ownedItemOf(sealed)]))).toThrow(failure);
  });

  it('ne produit rien pour un calendrier sans photo', () => {
    expect(extendGrants(crypto, extendInput([]))).toEqual({ keys: [], refused: 0 });
  });
});
