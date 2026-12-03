/**
 * Tests de l'ouverture d'une photo dans le navigateur (étape 7a, ADR 0019, D2
 * et D5), avec la VRAIE implémentation libsodium (`loadLueurCrypto`) : aucune
 * doublure de la cryptographie.
 *
 * Règles protégées :
 * - ouverture réussie : la destinataire ouvre la photo et la miniature avec
 *   SON accès et la clé de signature de l'expéditrice ; l'expéditrice ouvre
 *   son aperçu avec son propre accès (`ownerGrant`) et sa propre clé de
 *   signature ;
 * - échec fermé (D2, specs section 4 point 7) : `openMedia` renvoie `null`,
 *   SANS lever, pour un item signé pour une autre case, un autre calendrier
 *   ou un autre expéditeur, une révision inférieure au plancher local
 *   (anti-rejeu), une enveloppe ou un accès altérés d'un seul bit, une
 *   enveloppe de l'autre fichier (empreinte), un base64url invalide venu du
 *   serveur, la mauvaise clé de signature, ou l'accès d'un autre membre ;
 * - vidéo (ADR 0037) : une vidéo s'ouvre annoncée comme vidéo ; un type
 *   annoncé différent du type signé (photo ↔ vidéo) donne `null`.
 */
import { base64UrlToBytes, bytesToBase64Url } from '@lueur/core';
import { loadLueurCrypto, type LueurCrypto, type UserKeyPairs } from '@lueur/crypto';
import { beforeAll, describe, expect, it } from 'vitest';

import { sealPhoto, type SealedPhoto } from './item-sealing';
import { openMedia, type OpenableItem, type OpenMediaInput } from './media-opening';

/** Comptes, calendriers et items de test (UUID v7). */
const OWNER_ID = '0190f0f0-0000-7000-8000-000000000001';
const BEA_ID = '0190f0f0-0000-7000-8000-0000000000c2';
const MARC_ID = '0190f0f0-0000-7000-8000-0000000000c3';
const CALENDAR_ID = '0190f0f0-0000-7000-8000-0000000000d1';
const OTHER_CALENDAR_ID = '0190f0f0-0000-7000-8000-0000000000d2';
const ITEM_ID = '0190f0f0-0000-7000-8000-0000000000e1';
const OTHER_ITEM_ID = '0190f0f0-0000-7000-8000-0000000000e2';
const REVEAL_LOCAL = '2026-12-01T08:00:00';

/** Photo et miniature de test, avec une séquence distinctive. */
const PHOTO = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, ...Buffer.from('PHOTO-RECUE-4H9'), 9, 8]);
const THUMBNAIL = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, ...Buffer.from('MINI-RECUE-2P5')]);

let crypto: LueurCrypto;
let owner: UserKeyPairs;
let bea: UserKeyPairs;
let marc: UserKeyPairs;
let attacker: UserKeyPairs;
/** Photo scellée pour Béa et Marc, révision 2. */
let sealed: SealedPhoto;

beforeAll(async () => {
  crypto = await loadLueurCrypto();
  owner = crypto.generateUserKeyPairs();
  bea = crypto.generateUserKeyPairs();
  marc = crypto.generateUserKeyPairs();
  attacker = crypto.generateUserKeyPairs();
  sealed = sealPhoto(crypto, {
    calendarId: CALENDAR_ID,
    itemId: ITEM_ID,
    revision: 2,
    ownerId: OWNER_ID,
    revealLocal: REVEAL_LOCAL,
    mediaType: 'photo',
    photo: PHOTO,
    thumbnail: THUMBNAIL,
    ownerKeys: owner,
    recipients: [
      { userId: BEA_ID, publicKeys: crypto.getPublicKeys(bea) },
      { userId: MARC_ID, publicKeys: crypto.getPublicKeys(marc) },
    ],
  });
});

/**
 * Accès d'un membre dans la photo scellée.
 *
 * @param memberId - Membre.
 * @returns Son accès (base64url).
 */
function grantOf(memberId: string): { wrappedKey: string; signature: string } {
  const grant = sealed.media.grants.find((candidate) => candidate.recipientId === memberId);
  if (grant === undefined) {
    throw new Error('accès absent');
  }
  return { wrappedKey: grant.wrappedKey, signature: grant.signature };
}

/**
 * Inverse un bit d'une valeur base64url.
 *
 * @param value - Valeur encodée.
 * @param index - Octet à altérer.
 * @returns La valeur altérée, réencodée.
 */
function flipBit(value: string, index = 0): string {
  const bytes = base64UrlToBytes(value);
  if (bytes === null) {
    throw new Error('valeur de test invalide');
  }
  bytes[index] = (bytes[index] ?? 0) ^ 0x01;
  return bytesToBase64Url(bytes);
}

/**
 * Item tel que la page de Béa le transmet (case ouverte).
 *
 * @param overrides - Champs à remplacer.
 * @returns L'item.
 */
function beaItem(overrides: Partial<OpenableItem> = {}): OpenableItem {
  return {
    id: ITEM_ID,
    calendarId: CALENDAR_ID,
    senderId: OWNER_ID,
    revision: 2,
    revealLocal: REVEAL_LOCAL,
    mediaType: 'photo',
    photoHash: sealed.media.photoHash,
    thumbnailHash: sealed.media.thumbnailHash,
    grant: grantOf(BEA_ID),
    ...overrides,
  };
}

/**
 * Saisie d'ouverture de la photo par Béa, cas nominal.
 *
 * @param overrides - Champs à remplacer.
 * @returns La saisie.
 */
function beaOpens(overrides: Partial<OpenMediaInput> = {}): OpenMediaInput {
  return {
    item: beaItem(),
    part: 'photo',
    envelope: sealed.photoEnvelope,
    memberId: BEA_ID,
    memberKeys: bea,
    senderSigningPublicKey: owner.signing.publicKey,
    minimumRevision: 1,
    ...overrides,
  };
}

describe('openMedia : ouverture réussie', () => {
  it('ouvre la photo pour la destinataire, avec son accès et la clé de l’expéditrice', () => {
    // Act
    const image = openMedia(crypto, beaOpens());

    // Assert
    expect(image).toEqual(PHOTO);
  });

  it('ouvre la miniature pour la destinataire', () => {
    // Act
    const image = openMedia(
      crypto,
      beaOpens({ part: 'thumbnail', envelope: sealed.thumbnailEnvelope }),
    );

    // Assert
    expect(image).toEqual(THUMBNAIL);
  });

  it('accepte un plancher égal à la révision signée', () => {
    // Act + Assert
    expect(openMedia(crypto, beaOpens({ minimumRevision: 2 }))).toEqual(PHOTO);
  });

  it('ouvre l’aperçu de l’expéditrice avec son propre accès (ownerGrant) et sa propre clé', () => {
    // Arrange : ce que transmet le bouton « Aperçu » (OwnerPreview).
    const input = beaOpens({
      item: beaItem({ grant: grantOf(OWNER_ID) }),
      memberId: OWNER_ID,
      memberKeys: owner,
      senderSigningPublicKey: owner.signing.publicKey,
    });

    // Act
    const image = openMedia(crypto, input);

    // Assert
    expect(image).toEqual(PHOTO);
  });
});

describe('openMedia : vidéo (ADR 0037)', () => {
  it('ouvre une vidéo annoncée comme vidéo, et refuse (null) la même annoncée comme photo', () => {
    // Arrange
    const video = sealPhoto(crypto, {
      calendarId: CALENDAR_ID,
      itemId: ITEM_ID,
      revision: 2,
      ownerId: OWNER_ID,
      revealLocal: REVEAL_LOCAL,
      mediaType: 'video',
      photo: PHOTO,
      thumbnail: THUMBNAIL,
      ownerKeys: owner,
      recipients: [{ userId: BEA_ID, publicKeys: crypto.getPublicKeys(bea) }],
    });
    const grant = video.media.grants.find((candidate) => candidate.recipientId === BEA_ID);
    if (grant === undefined) {
      throw new Error('accès absent');
    }
    const item = beaItem({
      mediaType: 'video',
      photoHash: video.media.photoHash,
      thumbnailHash: video.media.thumbnailHash,
      grant: { wrappedKey: grant.wrappedKey, signature: grant.signature },
    });

    // Act + Assert
    expect(openMedia(crypto, beaOpens({ item, envelope: video.photoEnvelope }))).toEqual(PHOTO);
    expect(
      openMedia(
        crypto,
        beaOpens({ item: { ...item, mediaType: 'photo' }, envelope: video.photoEnvelope }),
      ),
    ).toBeNull();
  });

  it('refuse (null) une photo annoncée comme vidéo', () => {
    expect(openMedia(crypto, beaOpens({ item: beaItem({ mediaType: 'video' }) }))).toBeNull();
  });
});

describe('openMedia : refus fermé (null, sans lever)', () => {
  /** Cas de refus : chacun ne diffère du cas nominal que par un point. */
  const REFUSALS: readonly [string, () => Partial<OpenMediaInput>][] = [
    ['un item signé pour une autre case', () => ({ item: beaItem({ id: OTHER_ITEM_ID }) })],
    [
      'un item signé pour un autre calendrier',
      () => ({ item: beaItem({ calendarId: OTHER_CALENDAR_ID }) }),
    ],
    ['un autre expéditeur annoncé', () => ({ item: beaItem({ senderId: MARC_ID }) })],
    [
      'une révision annoncée différente de celle signée',
      () => ({ item: beaItem({ revision: 3 }) }),
    ],
    [
      'une date d’ouverture annoncée différente de celle signée',
      () => ({ item: beaItem({ revealLocal: '2026-12-02T08:00:00' }) }),
    ],
    ['une révision sous le plancher local (rejeu)', () => ({ minimumRevision: 3 })],
    [
      'une enveloppe altérée d’un seul bit',
      () => {
        const envelope = Uint8Array.from(sealed.photoEnvelope);
        envelope[envelope.length - 1] = (envelope[envelope.length - 1] ?? 0) ^ 0x01;
        return { envelope };
      },
    ],
    [
      'l’enveloppe de la miniature présentée comme photo (empreinte)',
      () => ({ envelope: sealed.thumbnailEnvelope }),
    ],
    ['une enveloppe vide', () => ({ envelope: new Uint8Array() })],
    [
      'une clé enveloppée altérée d’un seul bit',
      () => ({
        item: beaItem({
          grant: { ...grantOf(BEA_ID), wrappedKey: flipBit(grantOf(BEA_ID).wrappedKey) },
        }),
      }),
    ],
    [
      'une signature altérée d’un seul bit',
      () => ({
        item: beaItem({
          grant: { ...grantOf(BEA_ID), signature: flipBit(grantOf(BEA_ID).signature, 10) },
        }),
      }),
    ],
    [
      'une empreinte de photo altérée d’un seul bit',
      () => ({ item: beaItem({ photoHash: flipBit(sealed.media.photoHash) }) }),
    ],
    [
      'un base64url invalide pour l’empreinte de la photo',
      () => ({ item: beaItem({ photoHash: 'pas+du/base64url=' }) }),
    ],
    [
      'un base64url invalide pour l’empreinte de la miniature',
      () => ({ item: beaItem({ thumbnailHash: '%%%' }) }),
    ],
    [
      'un base64url invalide pour la clé enveloppée',
      () => ({ item: beaItem({ grant: { ...grantOf(BEA_ID), wrappedKey: 'a b' } }) }),
    ],
    [
      'un base64url invalide pour la signature',
      () => ({ item: beaItem({ grant: { ...grantOf(BEA_ID), signature: '!' } }) }),
    ],
    [
      'la mauvaise clé de signature (clé substituée)',
      () => ({ senderSigningPublicKey: attacker.signing.publicKey }),
    ],
    [
      'la clé de signature de la destinataire elle-même',
      () => ({ senderSigningPublicKey: bea.signing.publicKey }),
    ],
    [
      'l’accès d’un autre membre présenté comme le sien',
      () => ({ item: beaItem({ grant: grantOf(MARC_ID) }) }),
    ],
    ['son accès ouvert avec les clés d’un autre compte', () => ({ memberKeys: attacker })],
    [
      'un autre compte qui se présente avec l’accès de la destinataire',
      () => ({ memberId: MARC_ID, memberKeys: marc }),
    ],
  ];

  it.each(REFUSALS)('refuse %s', (_label, change) => {
    // Arrange
    const input = beaOpens(change());

    // Act
    const open = () => openMedia(crypto, input);

    // Assert : aucune exception ne remonte, aucune image partielle.
    expect(open).not.toThrow();
    expect(open()).toBeNull();
  });

  it('témoin : le cas nominal du tableau s’ouvre bien (les refus viennent du seul point changé)', () => {
    // Act + Assert
    expect(openMedia(crypto, beaOpens())).toEqual(PHOTO);
  });
});
