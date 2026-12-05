/**
 * Tests des schémas des photos d'un calendrier (étape 5c-2, ADR 0017, D5).
 *
 * Règles protégées :
 * - `revealLocalSchema` : forme canonique signée AAAA-MM-JJTHH:MM:SS, à la
 *   seconde, SANS fuseau ni fraction (la date est « flottante », évaluée par
 *   le serveur dans le fuseau du destinataire, règle 3) ; date existante
 *   seulement (31 février, 29 février d'une année non bissextile, 2100 non
 *   bissextile) ; plage 2020 inclus à 2101 exclu (domaine
 *   `public.reveal_local_timestamp`) ; un seul message pour tout refus ;
 * - schémas des actions (appliqués des deux côtés, règle 13) : clé
 *   enveloppée de EXACTEMENT 80 octets, signature de 64, empreinte de 32 ;
 *   taille d'un fichier chiffré de 42 octets (en-tête, étiquette et 1 octet)
 *   à 25 Mio + 41 pour une photo et pour TOUTE miniature, 50 Mio + 41 pour
 *   le fichier principal d'une vidéo (ADR 0037) ; 1 à 31 accès DISTINCTS ;
 *   1 à 200 accès ajoutés pour des items DISTINCTS ; révision ≥ 2 pour un
 *   remplacement ; type `photo` ou `video`, obligatoire à la création comme
 *   au remplacement (le type est signé à chaque révision) ; objets stricts : aucune identité (`senderId`, `ownerId`,
 *   `userId`) ni état (`status`) accepté du corps ;
 * - `mediaUploadTargetSchema` (chemin de la route d'envoi) : révision en
 *   texte décimal canonique (`^[1-9]\d{0,9}$`, jamais `01`, `1.0`, `1e3`),
 *   convertie en entier ≤ 2^31 − 1 ; rôle `photo` ou `thumbnail` seulement ;
 * - `seenItemIdsSchema` (cases vues, ADR 0038, D1) : tableau de 1 à 250
 *   (`MAX_SEEN_ITEMS_PER_CALL`, borne de `public.mark_items_seen`)
 *   identifiants d'item en UUID v7 minuscules, sans doublon ; un seul
 *   message pour tout refus.
 */
import { describe, expect, it } from 'vitest';

import { bytesToBase64Url } from '../encoding/bytes';
import {
  CALENDAR_MAX_ITEMS,
  itemConfirmationInputSchema,
  itemCreationInputSchema,
  itemDeletionInputSchema,
  itemKeysAdditionInputSchema,
  itemReplacementInputSchema,
  MAX_MEDIA_BYTES,
  MAX_MEDIA_ENVELOPE_BYTES,
  MAX_VIDEO_ENVELOPE_BYTES,
  MAX_VIDEO_MEDIA_BYTES,
  maxMainEnvelopeBytes,
  maxPartEnvelopeBytes,
  mediaEnvelopeSizeSchema,
  mediaTypeSchema,
  MAX_SEEN_ITEMS_PER_CALL,
  mediaUploadTargetSchema,
  revealLocalSchema,
  seenItemIdsSchema,
} from './schemas';

/** Message unique d'une date refusée. */
const INVALID_REVEAL_MESSAGE = 'Choisissez une date et une heure d’ouverture valides.';

/** Identifiants de test (UUID v7 pour items et calendriers, v4 pour les comptes). */
const CALENDAR_ID = '0193a4b2-7c1d-7e5f-8a9b-0c1d2e3f4a5b';
const ITEM_ID = '0193a4b2-7c1d-7e5f-8a9b-0c1d2e3f4b01';
const OWNER_ID = '5f0c7d1e-2a3b-4c5d-8e9f-0a1b2c3d4e5f';

/**
 * Identifiant de compte distinct par indice (UUID v4).
 *
 * @param index - Indice.
 * @returns L'identifiant.
 */
function accountId(index: number): string {
  return `5f0c7d1e-2a3b-4c5d-8e9f-${index.toString(16).padStart(12, '0')}`;
}

/**
 * Identifiant d'item distinct par indice (UUID v7).
 *
 * @param index - Indice.
 * @returns L'identifiant.
 */
function itemId(index: number): string {
  return `0193a4b2-7c1d-7e5f-8a9b-${index.toString(16).padStart(12, '0')}`;
}

/**
 * Octets de test d'une taille donnée, encodés en base64url.
 *
 * @param length - Nombre d'octets.
 * @param seed - Valeur de départ.
 * @returns La chaîne base64url.
 */
function encodedBytes(length: number, seed = 0): string {
  return bytesToBase64Url(Uint8Array.from({ length }, (_value, index) => (index + seed) % 256));
}

/**
 * Accès d'un membre, valide.
 *
 * @param recipientId - Membre.
 * @returns L'accès encodé.
 */
function grant(recipientId: string) {
  return { recipientId, wrappedKey: encodedBytes(80), signature: encodedBytes(64) };
}

/** Empreintes et tailles valides. */
const MEDIA = {
  photoHash: encodedBytes(32, 1),
  thumbnailHash: encodedBytes(32, 2),
  photoSize: 120_041,
  thumbnailSize: 9_041,
};

/** Création valide : propriétaire et un destinataire. */
const CREATION = {
  calendarId: CALENDAR_ID,
  itemId: ITEM_ID,
  revealLocal: '2026-12-01T08:00:00',
  mediaType: 'photo',
  ...MEDIA,
  grants: [grant(OWNER_ID), grant(accountId(1))],
};

/** Remplacement valide. */
const REPLACEMENT = {
  itemId: ITEM_ID,
  revision: 2,
  mediaType: 'photo',
  ...MEDIA,
  grants: [grant(OWNER_ID)],
};

/** Ajout d'accès valide. */
const KEY_ADDITION = {
  calendarId: CALENDAR_ID,
  recipientId: accountId(1),
  keys: [
    { itemId: ITEM_ID, revision: 1, wrappedKey: encodedBytes(80), signature: encodedBytes(64) },
  ],
};

describe('revealLocalSchema', () => {
  it.each([
    '2026-12-01T08:00:00',
    '2020-01-01T00:00:00',
    '2100-12-31T23:59:59',
    '2024-02-29T12:30:45',
    '2028-02-29T00:00:00',
    '2026-01-31T23:59:59',
    '2026-04-30T00:00:00',
  ])('accepte la date canonique %s telle quelle', (value) => {
    expect(revealLocalSchema.parse(value)).toBe(value);
  });

  it.each([
    ['31 février', '2026-02-31T08:00:00'],
    ['30 février', '2024-02-30T08:00:00'],
    ['29 février d’une année non bissextile', '2026-02-29T08:00:00'],
    ['29 février 2100 (non bissextile, séculaire)', '2100-02-29T08:00:00'],
    ['31 avril', '2026-04-31T08:00:00'],
    ['jour 00', '2026-12-00T08:00:00'],
    ['mois 13', '2026-13-01T08:00:00'],
    ['mois 00', '2026-00-01T08:00:00'],
  ])('refuse une date qui n’existe pas (%s)', (_label, value) => {
    expect(revealLocalSchema.safeParse(value).success).toBe(false);
  });

  it.each([
    ['2019, avant la plage', '2019-12-31T23:59:59'],
    ['2101, après la plage', '2101-01-01T00:00:00'],
    ['an 0000', '0000-01-01T00:00:00'],
    ['an 9999', '9999-12-31T23:59:59'],
  ])('refuse une date hors de 2020 à 2100 (%s)', (_label, value) => {
    expect(revealLocalSchema.safeParse(value).success).toBe(false);
  });

  it.each([
    ['fraction de seconde', '2026-12-01T08:00:00.000'],
    ['fuseau Z', '2026-12-01T08:00:00Z'],
    ['décalage +01:00', '2026-12-01T08:00+01:00'],
    ['décalage −12:00', '2026-12-01T08:00:00-12:00'],
    ['sans secondes', '2026-12-01T08:00'],
    ['espace au lieu de T', '2026-12-01 08:00:00'],
    ['t minuscule', '2026-12-01t08:00:00'],
    ['heure 24', '2026-12-01T24:00:00'],
    ['minute 60', '2026-12-01T08:60:00'],
    ['seconde 60 (seconde intercalaire)', '2026-12-31T23:59:60'],
    ['heure sur un chiffre', '2026-12-01T8:00:00'],
    ['espace final', '2026-12-01T08:00:00 '],
    ['date seule', '2026-12-01'],
    ['chiffres non ASCII', '\u{0662}\u{0660}\u{0662}\u{0666}-12-01T08:00:00'],
    ['vide', ''],
  ])('refuse une forme non canonique (%s)', (_label, value) => {
    expect(revealLocalSchema.safeParse(value).success).toBe(false);
  });

  it.each([
    ['nombre', 1_764_576_000_000],
    ['Date', new Date('2026-12-01T08:00:00Z')],
    ['null', null],
    ['absente', undefined],
  ])('refuse une valeur non textuelle (%s)', (_label, value) => {
    expect(revealLocalSchema.safeParse(value).success).toBe(false);
  });

  it('donne le même message unique pour tout refus', () => {
    // Act
    const messages = ['2026-02-31T08:00:00', '2019-01-01T00:00:00', 'demain', 42].map(
      (value) => revealLocalSchema.safeParse(value).error?.issues[0]?.message,
    );

    // Assert
    expect(new Set(messages)).toEqual(new Set([INVALID_REVEAL_MESSAGE]));
  });
});

describe('mediaEnvelopeSizeSchema', () => {
  it.each([
    42,
    1_000,
    MAX_MEDIA_ENVELOPE_BYTES,
    MAX_MEDIA_ENVELOPE_BYTES + 1,
    MAX_VIDEO_ENVELOPE_BYTES,
  ])('accepte une taille de %i octets', (size) => {
    expect(mediaEnvelopeSizeSchema.parse(size)).toBe(size);
  });

  it('borne la photo à 25 Mio + 41 et la vidéo à 50 Mio + 41 octets d’en-tête et d’étiquette', () => {
    expect(MAX_MEDIA_BYTES).toBe(25 * 1024 * 1024);
    expect(MAX_MEDIA_ENVELOPE_BYTES).toBe(25 * 1024 * 1024 + 41);
    expect(MAX_VIDEO_MEDIA_BYTES).toBe(50 * 1024 * 1024);
    expect(MAX_VIDEO_ENVELOPE_BYTES).toBe(50 * 1024 * 1024 + 41);
  });

  it.each([
    ['41 (en-tête et étiquette sans contenu)', 41],
    ['0', 0],
    ['négative', -1],
    ['50 Mio + 42 (au-delà de la borne vidéo)', MAX_VIDEO_ENVELOPE_BYTES + 1],
    ['fractionnaire', 1_000.5],
    ['texte', '1000'],
    ['NaN', Number.NaN],
  ])('refuse une taille %s', (_label, size) => {
    expect(mediaEnvelopeSizeSchema.safeParse(size).success).toBe(false);
  });
});

describe('itemCreationInputSchema', () => {
  it('accepte une création valide et décode les octets', () => {
    // Act
    const parsed = itemCreationInputSchema.parse(CREATION);

    // Assert
    expect(parsed.photoHash).toBeInstanceOf(Uint8Array);
    expect(parsed.photoHash).toHaveLength(32);
    expect(parsed.grants.map((entry) => entry.wrappedKey.length)).toEqual([80, 80]);
    expect(parsed.grants.map((entry) => entry.signature.length)).toEqual([64, 64]);
    expect(parsed.revealLocal).toBe('2026-12-01T08:00:00');
  });

  it.each([
    [
      'clé enveloppée de 79 octets',
      { grants: [{ ...grant(OWNER_ID), wrappedKey: encodedBytes(79) }] },
    ],
    [
      'clé enveloppée de 81 octets',
      { grants: [{ ...grant(OWNER_ID), wrappedKey: encodedBytes(81) }] },
    ],
    ['signature de 63 octets', { grants: [{ ...grant(OWNER_ID), signature: encodedBytes(63) }] }],
    ['signature de 65 octets', { grants: [{ ...grant(OWNER_ID), signature: encodedBytes(65) }] }],
    ['empreinte de photo de 31 octets', { photoHash: encodedBytes(31) }],
    ['empreinte de miniature de 33 octets', { thumbnailHash: encodedBytes(33) }],
    ['empreinte en base64 standard (+ et /)', { photoHash: `${'+/'.repeat(21)}AA` }],
    ['taille de photo de 41 octets', { photoSize: 41 }],
    ['taille de miniature au-delà de 25 Mio + 41', { thumbnailSize: MAX_MEDIA_ENVELOPE_BYTES + 1 }],
    ['type audio', { mediaType: 'audio' }],
    ['type en majuscules', { mediaType: 'Video' }],
    ['photo au-delà de 25 Mio + 41', { photoSize: MAX_MEDIA_ENVELOPE_BYTES + 1 }],
    [
      'miniature de vidéo au-delà de 25 Mio + 41',
      { mediaType: 'video', thumbnailSize: MAX_MEDIA_ENVELOPE_BYTES + 1 },
    ],
    [
      'vidéo au-delà de 50 Mio + 41',
      { mediaType: 'video', photoSize: MAX_VIDEO_ENVELOPE_BYTES + 1 },
    ],
    ['date avec fuseau', { revealLocal: '2026-12-01T08:00:00Z' }],
    ['date du 31 février', { revealLocal: '2026-02-31T08:00:00' }],
    ['item en UUID v4', { itemId: OWNER_ID }],
    ['item en majuscules', { itemId: ITEM_ID.toUpperCase() }],
    ['calendrier mal formé', { calendarId: 'pas-un-uuid' }],
    ['destinataire mal formé', { grants: [grant('pas-un-uuid')] }],
    ['aucun accès', { grants: [] }],
    ['accès en double', { grants: [grant(OWNER_ID), grant(OWNER_ID)] }],
    ['expéditeur glissé dans le corps', { senderId: OWNER_ID }],
    ['propriétaire glissé dans le corps', { ownerId: OWNER_ID }],
    ['identité glissée dans le corps', { userId: OWNER_ID }],
    ['état glissé dans le corps', { status: 'ready' }],
    ['révision glissée dans la création', { revision: 7 }],
    ['champ inconnu dans un accès', { grants: [{ ...grant(OWNER_ID), revision: 1 }] }],
  ])('refuse %s', (_label, change) => {
    expect(itemCreationInputSchema.safeParse({ ...CREATION, ...change }).success).toBe(false);
  });

  it.each([
    ['une photo de 25 Mio + 41', { mediaType: 'photo', photoSize: MAX_MEDIA_ENVELOPE_BYTES }],
    ['une vidéo de 50 Mio + 41', { mediaType: 'video', photoSize: MAX_VIDEO_ENVELOPE_BYTES }],
    ['une vidéo de 25 Mio + 42', { mediaType: 'video', photoSize: MAX_MEDIA_ENVELOPE_BYTES + 1 }],
    [
      'une miniature de vidéo de 25 Mio + 41',
      { mediaType: 'video', thumbnailSize: MAX_MEDIA_ENVELOPE_BYTES },
    ],
  ])('accepte %s', (_label, change) => {
    expect(itemCreationInputSchema.safeParse({ ...CREATION, ...change }).success).toBe(true);
  });

  it.each([
    'photoHash',
    'thumbnailHash',
    'photoSize',
    'thumbnailSize',
    'grants',
    'revealLocal',
    'mediaType',
  ])('refuse une création sans %s', (field) => {
    // Arrange
    const input = Object.fromEntries(Object.entries(CREATION).filter(([key]) => key !== field));

    // Act + Assert
    expect(itemCreationInputSchema.safeParse(input).success).toBe(false);
  });

  it('accepte 31 accès distincts (expéditeur et 30 destinataires) et refuse le 32e', () => {
    // Arrange
    const grants = Array.from({ length: 32 }, (_value, index) => grant(accountId(index)));

    // Act + Assert
    expect(
      itemCreationInputSchema.safeParse({ ...CREATION, grants: grants.slice(0, 31) }).success,
    ).toBe(true);
    expect(itemCreationInputSchema.safeParse({ ...CREATION, grants }).success).toBe(false);
  });

  it('refuse un doublon caché parmi 31 accès', () => {
    // Arrange
    const grants = Array.from({ length: 31 }, (_value, index) => grant(accountId(index)));
    grants[30] = grant(accountId(0));

    // Act + Assert
    expect(itemCreationInputSchema.safeParse({ ...CREATION, grants }).success).toBe(false);
  });
});

describe('itemReplacementInputSchema', () => {
  it('accepte un remplacement en révision 2', () => {
    expect(itemReplacementInputSchema.parse(REPLACEMENT).revision).toBe(2);
  });

  it.each([
    [
      'une photo devenue vidéo de 50 Mio + 41',
      { mediaType: 'video', photoSize: MAX_VIDEO_ENVELOPE_BYTES },
    ],
    ['une vidéo redevenue photo', { mediaType: 'photo' }],
  ])('accepte %s (le type est signé à chaque révision)', (_label, change) => {
    expect(itemReplacementInputSchema.safeParse({ ...REPLACEMENT, ...change }).success).toBe(true);
  });

  it('refuse un remplacement sans type de média', () => {
    // Arrange : le type change le rôle du chiffré, il n'est jamais déduit.
    const withoutType = Object.fromEntries(
      Object.entries(REPLACEMENT).filter(([key]) => key !== 'mediaType'),
    );

    // Act + Assert
    expect(itemReplacementInputSchema.safeParse(withoutType).success).toBe(false);
  });

  it('accepte la plus grande révision possible (2^31 − 1)', () => {
    expect(
      itemReplacementInputSchema.safeParse({ ...REPLACEMENT, revision: 2_147_483_647 }).success,
    ).toBe(true);
  });

  it.each([
    ['révision 1 (la création)', { revision: 1 }],
    ['révision 0', { revision: 0 }],
    ['révision fractionnaire', { revision: 2.5 }],
    ['révision en texte', { revision: '2' }],
    ['révision au-delà de 2^31 − 1', { revision: 2_147_483_648 }],
    ['date d’ouverture glissée (non modifiable)', { revealLocal: '2026-12-02T08:00:00' }],
    ['calendrier glissé', { calendarId: CALENDAR_ID }],
    ['expéditeur glissé', { senderId: OWNER_ID }],
    ['aucun accès', { grants: [] }],
    ['accès en double', { grants: [grant(OWNER_ID), grant(OWNER_ID)] }],
    ['type inconnu', { mediaType: 'audio' }],
    [
      'photo au-delà de 25 Mio + 41',
      { mediaType: 'photo', photoSize: MAX_MEDIA_ENVELOPE_BYTES + 1 },
    ],
    [
      'miniature au-delà de 25 Mio + 41',
      { mediaType: 'video', thumbnailSize: MAX_MEDIA_ENVELOPE_BYTES + 1 },
    ],
    [
      'vidéo au-delà de 50 Mio + 41',
      { mediaType: 'video', photoSize: MAX_VIDEO_ENVELOPE_BYTES + 1 },
    ],
  ])('refuse %s', (_label, change) => {
    expect(itemReplacementInputSchema.safeParse({ ...REPLACEMENT, ...change }).success).toBe(false);
  });
});

describe('itemConfirmationInputSchema et itemDeletionInputSchema', () => {
  it('acceptent un item et, pour la confirmation, une révision', () => {
    expect(itemConfirmationInputSchema.parse({ itemId: ITEM_ID, revision: 1 })).toEqual({
      itemId: ITEM_ID,
      revision: 1,
    });
    expect(itemDeletionInputSchema.parse({ itemId: ITEM_ID })).toEqual({ itemId: ITEM_ID });
  });

  it.each([
    ['révision 0', { itemId: ITEM_ID, revision: 0 }],
    ['révision absente', { itemId: ITEM_ID }],
    ['identité glissée', { itemId: ITEM_ID, revision: 1, userId: OWNER_ID }],
    ['item mal formé', { itemId: `${ITEM_ID},id.neq.x`, revision: 1 }],
  ])('la confirmation refuse %s', (_label, input) => {
    expect(itemConfirmationInputSchema.safeParse(input).success).toBe(false);
  });

  it.each([
    ['calendrier glissé', { itemId: ITEM_ID, calendarId: CALENDAR_ID }],
    ['item absent', {}],
    ['item non textuel', { itemId: 42 }],
  ])('le retrait refuse %s', (_label, input) => {
    expect(itemDeletionInputSchema.safeParse(input).success).toBe(false);
  });
});

describe('itemKeysAdditionInputSchema', () => {
  it('accepte un accès ajouté valide et décode les octets', () => {
    // Act
    const parsed = itemKeysAdditionInputSchema.parse(KEY_ADDITION);

    // Assert
    expect(parsed.keys[0]?.wrappedKey).toHaveLength(80);
    expect(parsed.keys[0]?.signature).toHaveLength(64);
  });

  /**
   * Accès ajouté valide pour un item donné.
   *
   * @param index - Indice de l'item.
   * @returns L'accès.
   */
  const keyFor = (index: number) => ({ ...KEY_ADDITION.keys[0], itemId: itemId(index) });

  it('accepte 200 items distincts et refuse le 201e', () => {
    // Arrange
    const keys = Array.from({ length: CALENDAR_MAX_ITEMS + 1 }, (_value, index) => keyFor(index));

    // Act + Assert
    expect(CALENDAR_MAX_ITEMS).toBe(200);
    expect(
      itemKeysAdditionInputSchema.safeParse({ ...KEY_ADDITION, keys: keys.slice(0, 200) }).success,
    ).toBe(true);
    expect(itemKeysAdditionInputSchema.safeParse({ ...KEY_ADDITION, keys }).success).toBe(false);
  });

  it.each([
    ['aucun accès', { keys: [] }],
    ['même item deux fois', { keys: [keyFor(1), { ...keyFor(1), revision: 2 }] }],
    ['clé enveloppée de 79 octets', { keys: [{ ...keyFor(1), wrappedKey: encodedBytes(79) }] }],
    ['signature de 65 octets', { keys: [{ ...keyFor(1), signature: encodedBytes(65) }] }],
    ['révision 0', { keys: [{ ...keyFor(1), revision: 0 }] }],
    ['destinataire mal formé', { recipientId: 'pas-un-uuid' }],
    ['calendrier en UUID v4', { calendarId: OWNER_ID }],
    ['expéditeur glissé', { senderId: OWNER_ID }],
    ['champ inconnu dans un accès', { keys: [{ ...keyFor(1), recipientId: accountId(1) }] }],
  ])('refuse %s', (_label, change) => {
    expect(itemKeysAdditionInputSchema.safeParse({ ...KEY_ADDITION, ...change }).success).toBe(
      false,
    );
  });
});

describe('mediaTypeSchema et bornes selon le type ou le rôle', () => {
  it.each(['photo', 'video'])('accepte le type %s', (type) => {
    expect(mediaTypeSchema.safeParse(type).success).toBe(true);
  });

  it.each(['audio', 'Photo', '', 'video ', null])('refuse le type « %s »', (type) => {
    expect(mediaTypeSchema.safeParse(type).success).toBe(false);
  });

  it('borne le fichier principal selon le type : 25 Mio + 41 pour une photo, 50 Mio + 41 pour une vidéo', () => {
    expect(maxMainEnvelopeBytes('photo')).toBe(MAX_MEDIA_ENVELOPE_BYTES);
    expect(maxMainEnvelopeBytes('video')).toBe(MAX_VIDEO_ENVELOPE_BYTES);
  });

  it('borne le fichier principal au plafond vidéo et la miniature à 25 Mio + 41 quand le type n’est pas encore vérifié', () => {
    expect(maxPartEnvelopeBytes('photo')).toBe(MAX_VIDEO_ENVELOPE_BYTES);
    expect(maxPartEnvelopeBytes('thumbnail')).toBe(MAX_MEDIA_ENVELOPE_BYTES);
  });
});

describe('mediaUploadTargetSchema', () => {
  it.each([
    ['1', 1],
    ['2', 2],
    ['10', 10],
    ['2147483647', 2_147_483_647],
  ])('convertit la révision %s du chemin en entier', (revision, expected) => {
    expect(mediaUploadTargetSchema.parse({ itemId: ITEM_ID, revision, part: 'photo' })).toEqual({
      itemId: ITEM_ID,
      revision: expected,
      part: 'photo',
    });
  });

  it.each(['photo', 'thumbnail'])('accepte le rôle %s', (part) => {
    expect(
      mediaUploadTargetSchema.safeParse({ itemId: ITEM_ID, revision: '1', part }).success,
    ).toBe(true);
  });

  it.each([
    ['0', '0'],
    ['zéro initial', '01'],
    ['négative', '-1'],
    ['décimale', '1.0'],
    ['exposant', '1e3'],
    ['hexadécimale', '0x1'],
    ['espace', ' 1'],
    ['plus', '+1'],
    ['11 chiffres', '12345678901'],
    ['au-delà de 2^31 − 1', '2147483648'],
    ['10 chiffres trop grands', '9999999999'],
    ['vide', ''],
    ['nombre au lieu de texte', 1],
  ])('refuse une révision %s', (_label, revision) => {
    expect(
      mediaUploadTargetSchema.safeParse({ itemId: ITEM_ID, revision, part: 'photo' }).success,
    ).toBe(false);
  });

  it.each(['Photo', 'original', 'photo/../thumbnail', '', 'thumbnail '])(
    'refuse le rôle « %s »',
    (part) => {
      expect(
        mediaUploadTargetSchema.safeParse({ itemId: ITEM_ID, revision: '1', part }).success,
      ).toBe(false);
    },
  );

  it.each([
    ['item en majuscules', { itemId: ITEM_ID.toUpperCase() }],
    ['item avec chemin', { itemId: `../${ITEM_ID}` }],
    ['calendrier glissé', { calendarId: CALENDAR_ID }],
  ])('refuse une adresse avec %s', (_label, change) => {
    expect(
      mediaUploadTargetSchema.safeParse({
        itemId: ITEM_ID,
        revision: '1',
        part: 'photo',
        ...change,
      }).success,
    ).toBe(false);
  });
});

describe('seenItemIdsSchema', () => {
  it('accepte un seul item et le rend tel quel', () => {
    expect(seenItemIdsSchema.parse([ITEM_ID])).toEqual([ITEM_ID]);
  });

  it('accepte 250 items distincts (borne de la base) et refuse le 251e', () => {
    // Arrange
    const ids = Array.from({ length: MAX_SEEN_ITEMS_PER_CALL + 1 }, (_value, index) =>
      itemId(index),
    );

    // Act + Assert
    expect(MAX_SEEN_ITEMS_PER_CALL).toBe(250);
    expect(seenItemIdsSchema.safeParse(ids.slice(0, 250)).success).toBe(true);
    expect(seenItemIdsSchema.safeParse(ids).success).toBe(false);
  });

  it.each([
    ['un tableau vide', []],
    ['un même item deux fois', [ITEM_ID, itemId(2), ITEM_ID]],
    ['un UUID v4 (compte)', [OWNER_ID]],
    ['un item en majuscules', [ITEM_ID.toUpperCase()]],
    ['un filtre PostgREST glissé', [`${ITEM_ID},id.neq.x`]],
    ['un item non textuel', [42]],
    ['un item null', [null]],
    ['un identifiant seul, hors tableau', ITEM_ID],
    ['un objet', { itemIds: [ITEM_ID] }],
    ['rien', undefined],
  ])('refuse %s, avec un message unique et sans détail', (_label, input) => {
    // Act
    const result = seenItemIdsSchema.safeParse(input);

    // Assert : refus, et aucun message ne dit quel identifiant pose problème.
    expect(result.success).toBe(false);
    const messages = new Set(result.error?.issues.map((issue) => issue.message));
    expect(
      [...messages].every((message) => /^(Entrée|Identifiant) invalide\.$/.test(message)),
    ).toBe(true);
  });
});
