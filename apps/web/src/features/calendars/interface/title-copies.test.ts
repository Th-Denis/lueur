/**
 * Tests des titres des calendriers dans le navigateur (étape 5c-1, ADR 0016),
 * avec la VRAIE implémentation libsodium (`loadLueurCrypto`) : aucune
 * doublure de la cryptographie.
 *
 * Règles protégées :
 * - aller-retour : un titre scellé par `sealTitleCopies` se rouvre à
 *   l'identique par `openOwnerTitle` ; chaque destinataire ouvre SA copie
 *   avec sa propre paire, et seulement la sienne ;
 * - échec fermé (D5) : `openOwnerTitle` renvoie `null`, sans lever, pour une
 *   copie d'un autre calendrier, une révision inférieure à la plus haute vue,
 *   une révision annoncée différente de celle signée, une signature ou un
 *   scellé altérés d'un seul bit, une signature d'un autre compte, un
 *   base64url invalide ou un identifiant mal formé venu du serveur ;
 * - `canSealFor` (D4) : jamais de scellement pour une clé changée ou
 *   illisible ;
 * - `openRecipientTitle` (étape 7a, ADR 0019, D2) : le destinataire ouvre SA
 *   copie avec ses clés et la clé de signature du propriétaire ; `null` pour
 *   la copie d'un autre membre, une signature d'un autre compte, une clé de
 *   signature substituée, un propriétaire annoncé différent, un autre
 *   calendrier, une révision différente ou sous le plancher, un scellé ou une
 *   signature altérés, une valeur mal formée ;
 * - `canOpenFrom` : rien ne s'ouvre d'un expéditeur à la clé changée ou
 *   illisible ;
 * - `createTitleRevisionMemory` (D5) : jamais de retour en arrière, valeur
 *   stockée illisible → 1, stockage absent ou qui lève toléré (la copie en
 *   mémoire garde la protection pendant la session), révision invalide
 *   ignorée, entrées séparées par compte et par calendrier.
 */
import { base64UrlToBytes, bytesToBase64Url } from '@lueur/core';
import { CryptoError, loadLueurCrypto, type LueurCrypto, type UserKeyPairs } from '@lueur/crypto';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  canOpenFrom,
  canSealFor,
  createTitleRevisionMemory,
  openOwnerTitle,
  openRecipientTitle,
  sealTitleCopies,
  type KeyValueStorage,
  type OwnerTitleCopy,
  type RecipientTitleCopy,
  type SealedTitleCopies,
  type SealTitleCopiesInput,
  ITEM_REVISION_PREFIX,
  TITLE_REVISION_PREFIX,
} from './title-copies';

/** Comptes et calendriers de test. */
const OWNER_ID = '0190f0f0-0000-7000-8000-000000000001';
const BEA_ID = '0190f0f0-0000-7000-8000-0000000000c2';
const MARC_ID = '0190f0f0-0000-7000-8000-0000000000c3';
const CALENDAR_ID = '0190f0f0-0000-7000-8000-0000000000d1';
const OTHER_CALENDAR_ID = '0190f0f0-0000-7000-8000-0000000000d2';
/** Titre de test (accents, émoji composé par U+200D, écrit en échappements). */
const TITLE = 'Avent 2026 · Zoé \u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}';

let crypto: LueurCrypto;
let owner: UserKeyPairs;
let bea: UserKeyPairs;
let marc: UserKeyPairs;
let attacker: UserKeyPairs;

beforeAll(async () => {
  crypto = await loadLueurCrypto();
  owner = crypto.generateUserKeyPairs();
  bea = crypto.generateUserKeyPairs();
  marc = crypto.generateUserKeyPairs();
  attacker = crypto.generateUserKeyPairs();
});

/**
 * Saisie de scellement par défaut, avec deux destinataires.
 *
 * @param overrides - Champs à remplacer.
 * @returns La saisie.
 */
function sealInput(overrides: Partial<SealTitleCopiesInput> = {}): SealTitleCopiesInput {
  return {
    calendarId: CALENDAR_ID,
    ownerId: OWNER_ID,
    titleRevision: 2,
    title: TITLE,
    ownerKeys: owner,
    recipients: [
      { userId: BEA_ID, publicKeys: crypto.getPublicKeys(bea) },
      { userId: MARC_ID, publicKeys: crypto.getPublicKeys(marc) },
    ],
    ...overrides,
  };
}

/**
 * Copie du propriétaire telle que la page la transmet.
 *
 * @param copies - Copies scellées.
 * @param calendarId - Identifiant annoncé par le serveur.
 * @param titleRevision - Révision annoncée par le serveur.
 * @returns La copie.
 */
function ownerCopy(
  copies: SealedTitleCopies,
  calendarId = CALENDAR_ID,
  titleRevision = 2,
): OwnerTitleCopy {
  return { id: calendarId, titleRevision, ...copies.owner };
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
 * Ouvre, comme le ferait le destinataire, sa copie du titre.
 *
 * @param copies - Copies scellées.
 * @param memberId - Destinataire.
 * @param keys - Paire du destinataire.
 * @returns Le titre.
 */
function openAsRecipient(copies: SealedTitleCopies, memberId: string, keys: UserKeyPairs): string {
  const copy = copies.recipients.find((candidate) => candidate.recipientId === memberId);
  if (copy === undefined) {
    throw new Error('copie absente');
  }
  return crypto.openCalendarTitle({
    expected: { calendarId: CALENDAR_ID, ownerId: OWNER_ID },
    titleRevision: 2,
    copy: {
      memberId,
      sealedTitle: base64UrlToBytes(copy.sealedTitle) ?? new Uint8Array(),
      signature: base64UrlToBytes(copy.titleSignature) ?? new Uint8Array(),
    },
    memberId,
    memberEncryptionKeyPair: keys.encryption,
    ownerSigningPublicKey: owner.signing.publicKey,
    minimumTitleRevision: 1,
  });
}

describe('sealTitleCopies puis ouverture', () => {
  it('rouvre le titre du propriétaire à l’identique', () => {
    // Arrange
    const copies = sealTitleCopies(crypto, sealInput());

    // Act
    const title = openOwnerTitle(crypto, ownerCopy(copies), OWNER_ID, owner, 1);

    // Assert
    expect(title).toBe(TITLE);
  });

  it('produit des copies de 304 octets et des signatures de 64 octets, en base64url', () => {
    // Act
    const copies = sealTitleCopies(crypto, sealInput());

    // Assert
    for (const copy of [copies.owner, ...copies.recipients]) {
      expect(copy.sealedTitle).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(base64UrlToBytes(copy.sealedTitle)).toHaveLength(304);
      expect(base64UrlToBytes(copy.titleSignature)).toHaveLength(64);
    }
  });

  it('donne à chaque destinataire une copie qu’il ouvre avec sa propre paire', () => {
    // Act
    const copies = sealTitleCopies(crypto, sealInput());

    // Assert : une copie par destinataire, dans l'ordre reçu.
    expect(copies.recipients.map((copy) => copy.recipientId)).toEqual([BEA_ID, MARC_ID]);
    expect(openAsRecipient(copies, BEA_ID, bea)).toBe(TITLE);
    expect(openAsRecipient(copies, MARC_ID, marc)).toBe(TITLE);
  });

  it('ne laisse pas un destinataire ouvrir la copie d’un autre', () => {
    // Arrange : le serveur sert à MARC la copie de BEA, présentée comme la sienne.
    const copies = sealTitleCopies(crypto, sealInput());
    const [beaCopy] = copies.recipients;
    if (beaCopy === undefined) {
      throw new Error('copie de BEA absente');
    }
    const swapped: SealedTitleCopies = {
      owner: copies.owner,
      recipients: [{ ...beaCopy, recipientId: MARC_ID }],
    };

    // Act + Assert
    expect(() => openAsRecipient(swapped, MARC_ID, marc)).toThrow(CryptoError);
  });

  it('ne laisse pas un destinataire ouvrir la copie du propriétaire', () => {
    // Arrange
    const copies = sealTitleCopies(crypto, sealInput());

    // Act
    const title = openOwnerTitle(crypto, ownerCopy(copies), OWNER_ID, bea, 1);

    // Assert
    expect(title).toBeNull();
  });

  it('scelle à la création sans destinataire (révision 1)', () => {
    // Act
    const copies = sealTitleCopies(crypto, sealInput({ titleRevision: 1, recipients: [] }));

    // Assert
    expect(copies.recipients).toEqual([]);
    expect(openOwnerTitle(crypto, ownerCopy(copies, CALENDAR_ID, 1), OWNER_ID, owner, 1)).toBe(
      TITLE,
    );
  });

  it.each([
    ['titre de plus de 254 octets', { title: '😀'.repeat(64) }],
    ['titre vide', { title: '' }],
    ['identifiant de calendrier mal formé', { calendarId: 'pas-un-uuid' }],
  ])('refuse de sceller un %s (CryptoError)', (_label, override) => {
    expect(() => sealTitleCopies(crypto, sealInput(override))).toThrow(CryptoError);
  });

  it('refuse un destinataire en double ou égal au propriétaire', () => {
    // Arrange
    const beaKeys = { userId: BEA_ID, publicKeys: crypto.getPublicKeys(bea) };
    const self = { userId: OWNER_ID, publicKeys: crypto.getPublicKeys(owner) };

    // Act + Assert
    expect(() => sealTitleCopies(crypto, sealInput({ recipients: [beaKeys, beaKeys] }))).toThrow(
      CryptoError,
    );
    expect(() => sealTitleCopies(crypto, sealInput({ recipients: [self] }))).toThrow(CryptoError);
  });
});

describe('openOwnerTitle : échec fermé', () => {
  let copies: SealedTitleCopies;

  beforeAll(() => {
    copies = sealTitleCopies(crypto, sealInput());
  });

  it('renvoie null pour la copie d’un autre calendrier', () => {
    expect(
      openOwnerTitle(crypto, ownerCopy(copies, OTHER_CALENDAR_ID), OWNER_ID, owner, 1),
    ).toBeNull();
  });

  it('renvoie null pour une révision inférieure à la plus haute vue (rejeu)', () => {
    // Act + Assert : révision 2, plancher 3.
    expect(openOwnerTitle(crypto, ownerCopy(copies), OWNER_ID, owner, 3)).toBeNull();
    // Témoin : plancher égal à la révision.
    expect(openOwnerTitle(crypto, ownerCopy(copies), OWNER_ID, owner, 2)).toBe(TITLE);
  });

  it('renvoie null si le serveur annonce une révision différente de celle signée', () => {
    // Act + Assert : rehausser la révision pour passer le plancher ne marche pas.
    expect(
      openOwnerTitle(crypto, ownerCopy(copies, CALENDAR_ID, 3), OWNER_ID, owner, 3),
    ).toBeNull();
  });

  it('renvoie null pour une signature altérée d’un seul bit', () => {
    // Arrange
    const tampered = { ...ownerCopy(copies), titleSignature: flipBit(copies.owner.titleSignature) };

    // Act + Assert
    expect(openOwnerTitle(crypto, tampered, OWNER_ID, owner, 1)).toBeNull();
  });

  it('renvoie null pour un scellé altéré d’un seul bit', () => {
    // Arrange
    const tampered = { ...ownerCopy(copies), sealedTitle: flipBit(copies.owner.sealedTitle, 100) };

    // Act + Assert
    expect(openOwnerTitle(crypto, tampered, OWNER_ID, owner, 1)).toBeNull();
  });

  it('renvoie null pour une copie scellée pour le propriétaire mais signée par un autre compte', () => {
    // Arrange : le serveur fabrique une copie avec sa propre clé de signature.
    const forged = sealTitleCopies(
      crypto,
      sealInput({
        ownerKeys: { encryption: owner.encryption, signing: attacker.signing },
        recipients: [],
      }),
    );

    // Act + Assert
    expect(openOwnerTitle(crypto, ownerCopy(forged), OWNER_ID, owner, 1)).toBeNull();
  });

  it.each([
    ['copie en base64 classique', { sealedTitle: '+/+/' }],
    ['copie vide', { sealedTitle: '' }],
    ['signature non base64url', { titleSignature: '***' }],
    ['signature tronquée', { titleSignature: 'AAAA' }],
  ])('renvoie null pour une valeur mal formée (%s), sans lever', (_label, override) => {
    expect(
      openOwnerTitle(crypto, { ...ownerCopy(copies), ...override }, OWNER_ID, owner, 1),
    ).toBeNull();
  });

  it('renvoie null pour un identifiant de calendrier mal formé venu du serveur', () => {
    expect(openOwnerTitle(crypto, ownerCopy(copies, 'pas-un-uuid'), OWNER_ID, owner, 1)).toBeNull();
  });

  it('renvoie null pour une révision minimale invalide plutôt que de lever', () => {
    expect(openOwnerTitle(crypto, ownerCopy(copies), OWNER_ID, owner, 0)).toBeNull();
  });
});

describe('canSealFor', () => {
  it.each([
    ['verified', true],
    ['unverified', true],
    ['changed', false],
    ['unavailable', false],
  ] as const)('pour un contact %s → %s', (status, expected) => {
    expect(canSealFor(status)).toBe(expected);
  });
});

/**
 * Copie d'un destinataire telle que la page « calendrier reçu » la transmet
 * (étape 7a).
 *
 * @param copies - Copies scellées.
 * @param memberId - Destinataire dont on prend la copie.
 * @param overrides - Champs annoncés par le serveur à remplacer.
 * @returns La copie.
 */
function recipientCopy(
  copies: SealedTitleCopies,
  memberId: string,
  overrides: Partial<RecipientTitleCopy> = {},
): RecipientTitleCopy {
  const copy = copies.recipients.find((candidate) => candidate.recipientId === memberId);
  if (copy === undefined) {
    throw new Error('copie absente');
  }
  return {
    id: CALENDAR_ID,
    ownerId: OWNER_ID,
    titleRevision: 2,
    sealedTitle: copy.sealedTitle,
    titleSignature: copy.titleSignature,
    ...overrides,
  };
}

describe('openRecipientTitle (étape 7a, ADR 0019, D2)', () => {
  let copies: SealedTitleCopies;

  beforeAll(() => {
    copies = sealTitleCopies(crypto, sealInput());
  });

  it('ouvre la copie du destinataire avec ses clés et la clé de signature du propriétaire', () => {
    // Act
    const title = openRecipientTitle(
      crypto,
      recipientCopy(copies, BEA_ID),
      BEA_ID,
      bea,
      owner.signing.publicKey,
      1,
    );

    // Assert
    expect(title).toBe(TITLE);
  });

  it('accepte un plancher égal à la révision signée', () => {
    expect(
      openRecipientTitle(
        crypto,
        recipientCopy(copies, BEA_ID),
        BEA_ID,
        bea,
        owner.signing.publicKey,
        2,
      ),
    ).toBe(TITLE);
  });

  it('renvoie null pour la copie d’un autre membre, même ouverte avec les clés de ce membre', () => {
    // Arrange : le serveur sert à Béa la copie de Marc.
    const marcCopy = recipientCopy(copies, MARC_ID);

    // Act + Assert : Béa ne peut ni la déchiffrer, ni la faire passer pour sienne.
    expect(
      openRecipientTitle(crypto, marcCopy, BEA_ID, bea, owner.signing.publicKey, 1),
    ).toBeNull();
    expect(
      openRecipientTitle(crypto, marcCopy, BEA_ID, marc, owner.signing.publicKey, 1),
    ).toBeNull();
  });

  it('renvoie null pour une copie signée par un autre que le propriétaire', () => {
    // Arrange : copie scellée pour Béa, signée avec la clé d'un attaquant.
    const forged = sealTitleCopies(
      crypto,
      sealInput({ ownerKeys: { encryption: owner.encryption, signing: attacker.signing } }),
    );

    // Act + Assert : vérifiée avec la clé du propriétaire → refus.
    expect(
      openRecipientTitle(
        crypto,
        recipientCopy(forged, BEA_ID),
        BEA_ID,
        bea,
        owner.signing.publicKey,
        1,
      ),
    ).toBeNull();
  });

  it('renvoie null si la clé de signature fournie n’est pas celle du propriétaire (clé substituée)', () => {
    expect(
      openRecipientTitle(
        crypto,
        recipientCopy(copies, BEA_ID),
        BEA_ID,
        bea,
        attacker.signing.publicKey,
        1,
      ),
    ).toBeNull();
  });

  it('renvoie null si le serveur annonce un autre propriétaire que le signataire', () => {
    expect(
      openRecipientTitle(
        crypto,
        recipientCopy(copies, BEA_ID, { ownerId: MARC_ID }),
        BEA_ID,
        bea,
        owner.signing.publicKey,
        1,
      ),
    ).toBeNull();
  });

  it.each([
    ['un autre calendrier', { id: OTHER_CALENDAR_ID }],
    ['une révision différente de celle signée', { titleRevision: 3 }],
    ['un scellé altéré d’un seul bit', 'sealed'],
    ['une signature altérée d’un seul bit', 'signature'],
    ['un scellé non base64url', { sealedTitle: '+/+/' }],
    ['une signature tronquée', { titleSignature: 'AAAA' }],
  ] as const)('renvoie null pour %s, sans lever', (_label, change) => {
    // Arrange
    const base = recipientCopy(copies, BEA_ID);
    const copy =
      change === 'sealed'
        ? { ...base, sealedTitle: flipBit(base.sealedTitle, 100) }
        : change === 'signature'
          ? { ...base, titleSignature: flipBit(base.titleSignature) }
          : { ...base, ...change };

    // Act + Assert
    expect(openRecipientTitle(crypto, copy, BEA_ID, bea, owner.signing.publicKey, 1)).toBeNull();
  });

  it('renvoie null pour une révision inférieure au plancher (rejeu)', () => {
    expect(
      openRecipientTitle(
        crypto,
        recipientCopy(copies, BEA_ID),
        BEA_ID,
        bea,
        owner.signing.publicKey,
        3,
      ),
    ).toBeNull();
  });
});

describe('canOpenFrom (étape 7a, ADR 0019, D2)', () => {
  it.each([
    ['verified', true],
    ['unverified', true],
    ['changed', false],
    ['unavailable', false],
  ] as const)('pour un expéditeur %s → %s', (status, expected) => {
    expect(canOpenFrom(status)).toBe(expected);
  });
});

/**
 * Stockage en mémoire, sous-ensemble de `Storage`.
 *
 * @returns Le stockage et ses entrées.
 */
function memoryStorage(): { storage: KeyValueStorage; entries: Map<string, string> } {
  const entries = new Map<string, string>();
  return {
    entries,
    storage: {
      getItem: (key) => entries.get(key) ?? null,
      setItem: (key, value) => {
        entries.set(key, value);
      },
    },
  };
}

describe('createTitleRevisionMemory', () => {
  it('renvoie 1 pour un calendrier jamais vu', () => {
    expect(createTitleRevisionMemory(memoryStorage().storage).get(OWNER_ID, CALENDAR_ID)).toBe(1);
  });

  it('retient la plus haute révision et ne revient jamais en arrière', () => {
    // Arrange
    const memory = createTitleRevisionMemory(memoryStorage().storage);

    // Act
    memory.remember(OWNER_ID, CALENDAR_ID, 5);
    memory.remember(OWNER_ID, CALENDAR_ID, 3);

    // Assert
    expect(memory.get(OWNER_ID, CALENDAR_ID)).toBe(5);
  });

  it('persiste dans le stockage, relu par une nouvelle mémoire (rechargement de page)', () => {
    // Arrange
    const { storage, entries } = memoryStorage();
    createTitleRevisionMemory(storage).remember(OWNER_ID, CALENDAR_ID, 4);

    // Act
    const reloaded = createTitleRevisionMemory(storage);

    // Assert : clé versionnée, par compte et par calendrier ; aucune autre donnée.
    expect(reloaded.get(OWNER_ID, CALENDAR_ID)).toBe(4);
    expect([...entries]).toEqual([[`${TITLE_REVISION_PREFIX}:${OWNER_ID}:${CALENDAR_ID}`, '4']]);
  });

  it('sépare les entrées par compte et par calendrier', () => {
    // Arrange
    const memory = createTitleRevisionMemory(memoryStorage().storage);

    // Act
    memory.remember(OWNER_ID, CALENDAR_ID, 7);

    // Assert
    expect(memory.get(OWNER_ID, OTHER_CALENDAR_ID)).toBe(1);
    expect(memory.get(BEA_ID, CALENDAR_ID)).toBe(1);
  });

  it.each([
    ['texte', 'abc'],
    ['zéro', '0'],
    ['négatif', '-3'],
    ['non entier', '2.5'],
    ['démesuré', '1e400'],
    ['vide', ''],
  ])('lit une valeur stockée illisible (%s) comme 1', (_label, raw) => {
    // Arrange
    const { storage, entries } = memoryStorage();
    entries.set(`${TITLE_REVISION_PREFIX}:${OWNER_ID}:${CALENDAR_ID}`, raw);

    // Act + Assert
    expect(createTitleRevisionMemory(storage).get(OWNER_ID, CALENDAR_ID)).toBe(1);
  });

  it('remplace une valeur stockée illisible par la révision vue', () => {
    // Arrange
    const { storage, entries } = memoryStorage();
    const key = `${TITLE_REVISION_PREFIX}:${OWNER_ID}:${CALENDAR_ID}`;
    entries.set(key, 'abc');

    // Act
    createTitleRevisionMemory(storage).remember(OWNER_ID, CALENDAR_ID, 2);

    // Assert
    expect(entries.get(key)).toBe('2');
  });

  it('garde la plus haute des deux valeurs si le stockage est plus haut que la session', () => {
    // Arrange : un autre onglet a vu la révision 9.
    const { storage, entries } = memoryStorage();
    const memory = createTitleRevisionMemory(storage);
    memory.remember(OWNER_ID, CALENDAR_ID, 3);
    entries.set(`${TITLE_REVISION_PREFIX}:${OWNER_ID}:${CALENDAR_ID}`, '9');

    // Act
    memory.remember(OWNER_ID, CALENDAR_ID, 4);

    // Assert
    expect(memory.get(OWNER_ID, CALENDAR_ID)).toBe(9);
  });

  it.each([
    ['zéro', 0],
    ['négative', -1],
    ['non entière', 2.5],
    ['NaN', Number.NaN],
    ['au-delà des entiers sûrs', 2 ** 53],
  ])('ignore une révision invalide (%s)', (_label, revision) => {
    // Arrange
    const { storage, entries } = memoryStorage();
    const memory = createTitleRevisionMemory(storage);
    memory.remember(OWNER_ID, CALENDAR_ID, 2);

    // Act
    memory.remember(OWNER_ID, CALENDAR_ID, revision);

    // Assert
    expect(memory.get(OWNER_ID, CALENDAR_ID)).toBe(2);
    expect([...entries.values()]).toEqual(['2']);
  });

  it('fonctionne sans stockage (null) : protection limitée à la session', () => {
    // Arrange
    const memory = createTitleRevisionMemory(null);

    // Act
    memory.remember(OWNER_ID, CALENDAR_ID, 6);

    // Assert
    expect(memory.get(OWNER_ID, CALENDAR_ID)).toBe(6);
    expect(createTitleRevisionMemory(null).get(OWNER_ID, CALENDAR_ID)).toBe(1);
  });

  it('tolère un stockage qui lève à la lecture et à l’écriture (navigation privée stricte)', () => {
    // Arrange
    const throwing: KeyValueStorage = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    const memory = createTitleRevisionMemory(throwing);

    // Act + Assert : aucune exception, la copie en mémoire garde le plancher.
    expect(memory.get(OWNER_ID, CALENDAR_ID)).toBe(1);
    expect(() => {
      memory.remember(OWNER_ID, CALENDAR_ID, 4);
    }).not.toThrow();
    expect(memory.get(OWNER_ID, CALENDAR_ID)).toBe(4);
    memory.remember(OWNER_ID, CALENDAR_ID, 2);
    expect(memory.get(OWNER_ID, CALENDAR_ID)).toBe(4);
  });

  it('tolère un stockage qui refuse seulement l’écriture (stockage plein)', () => {
    // Arrange
    const entries = new Map<string, string>();
    const full: KeyValueStorage = {
      getItem: (key) => entries.get(key) ?? null,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    const memory = createTitleRevisionMemory(full);

    // Act
    memory.remember(OWNER_ID, CALENDAR_ID, 3);

    // Assert
    expect(memory.get(OWNER_ID, CALENDAR_ID)).toBe(3);
    expect(entries.size).toBe(0);
  });
});

describe('createTitleRevisionMemory avec ITEM_REVISION_PREFIX (étape 5c-2)', () => {
  /** Item de test. */
  const ITEM_ID = '0190f0f0-0000-7000-8000-0000000000e1';

  it('range la révision d’un item sous sa propre clé versionnée, par compte et par item', () => {
    // Arrange
    const { storage, entries } = memoryStorage();

    // Act
    createTitleRevisionMemory(storage, ITEM_REVISION_PREFIX).remember(OWNER_ID, ITEM_ID, 3);

    // Assert
    expect(ITEM_REVISION_PREFIX).toBe('lueur:item-revision:v1');
    expect([...entries]).toEqual([[`lueur:item-revision:v1:${OWNER_ID}:${ITEM_ID}`, '3']]);
  });

  it('ne mélange pas les révisions des items et celles des titres', () => {
    // Arrange : même stockage, même identifiant passé aux deux mémoires.
    const { storage } = memoryStorage();
    const items = createTitleRevisionMemory(storage, ITEM_REVISION_PREFIX);
    const titles = createTitleRevisionMemory(storage);

    // Act
    items.remember(OWNER_ID, CALENDAR_ID, 9);

    // Assert
    expect(titles.get(OWNER_ID, CALENDAR_ID)).toBe(1);
    expect(items.get(OWNER_ID, CALENDAR_ID)).toBe(9);
  });

  it('relit la révision d’un item après rechargement et ne revient jamais en arrière', () => {
    // Arrange
    const { storage } = memoryStorage();
    createTitleRevisionMemory(storage, ITEM_REVISION_PREFIX).remember(OWNER_ID, ITEM_ID, 4);

    // Act
    const reloaded = createTitleRevisionMemory(storage, ITEM_REVISION_PREFIX);
    reloaded.remember(OWNER_ID, ITEM_ID, 2);

    // Assert
    expect(reloaded.get(OWNER_ID, ITEM_ID)).toBe(4);
  });

  it('retient le plancher d’un item retiré (2^31 − 1, relecture 5c-2, N3)', () => {
    // Arrange
    const { storage } = memoryStorage();
    const memory = createTitleRevisionMemory(storage, ITEM_REVISION_PREFIX);

    // Act
    memory.remember(OWNER_ID, ITEM_ID, 2_147_483_647);

    // Assert : la valeur survit au rechargement.
    expect(createTitleRevisionMemory(storage, ITEM_REVISION_PREFIX).get(OWNER_ID, ITEM_ID)).toBe(
      2_147_483_647,
    );
  });
});
