/**
 * Tests de l'épinglage local des clés des contacts (étape 5c-1, relecture de
 * sécurité 5c-1, B1 et N5 ; ADR 0016, D4).
 *
 * Règles protégées :
 * - `applyKeyPin` : le serveur ne peut ni effacer une vérification ni
 *   substituer une clé en silence. Vérification valide → épingle « vérifiée »
 *   (seul moyen de lever un `changed`) ; `changed` ou `unavailable` du
 *   serveur conservés sans toucher à l'épingle ; première utilisation →
 *   épingle « non vérifiée » ; vérification effacée par le serveur (épingle
 *   vérifiée, plus de vérification) → `changed` ; clés différentes de
 *   l'épingle (jeu, clé de chiffrement OU clé de signature) → `changed` ;
 *   clés identiques → `unverified` sans réécriture ;
 * - `createKeyPinStore` : une épingle par contact et par compte, persistée ;
 *   valeur illisible ou de forme inattendue ignorée (jamais une épingle
 *   partielle) ; stockage absent ou qui lève toléré ;
 * - `clearAccountTraces` : n'efface que les entrées du compte visé, pour les
 *   préfixes donnés ; jamais celles d'un autre compte, même si son
 *   identifiant commence de la même façon.
 */
import { describe, expect, it } from 'vitest';

import { TITLE_REVISION_PREFIX } from '../../calendars/interface/title-copies';
import type { ContactKeySet } from '../application/ports';
import {
  applyKeyPin,
  clearAccountTraces,
  createKeyPinStore,
  KEY_PIN_PREFIX,
  type KeyPin,
  type PinStorage,
} from './key-pins';

/** Comptes de test. */
const OWNER_ID = '0190f0f0-0000-7000-8000-000000000001';
const OTHER_OWNER_ID = '0190f0f0-0000-7000-8000-000000000002';
const BEA_ID = '0190f0f0-0000-7000-8000-0000000000c2';
const MARC_ID = '0190f0f0-0000-7000-8000-0000000000c3';
const CALENDAR_ID = '0190f0f0-0000-7000-8000-0000000000d1';

/** Jeu de clés actif de BEA (valeurs base64url factices, jamais décodées ici). */
const KEYS: ContactKeySet = {
  keyId: '0190f0f0-0000-7000-8000-0000000000f2',
  encryptionPublicKey: 'ZW5jcnlwdGlvbi1iZWE',
  signingPublicKey: 'c2lnbmluZy1iZWE',
};
const VERIFIED_PIN: KeyPin = { keys: KEYS, verified: true };
const UNVERIFIED_PIN: KeyPin = { keys: KEYS, verified: false };

describe('applyKeyPin', () => {
  it('vérifié par le serveur → vérifié, et épingle vérifiée des clés actuelles', () => {
    expect(applyKeyPin('verified', KEYS, undefined)).toEqual({
      status: 'verified',
      pin: VERIFIED_PIN,
    });
  });

  it('vérifié de nouveau après une alerte → vérifié, épingle remplacée par les nouvelles clés', () => {
    // Arrange : épingle « non vérifiée » d'anciennes clés.
    const newKeys = { ...KEYS, keyId: '0190f0f0-0000-7000-8000-0000000000f3' };

    // Act + Assert
    expect(applyKeyPin('verified', newKeys, UNVERIFIED_PIN)).toEqual({
      status: 'verified',
      pin: { keys: newKeys, verified: true },
    });
  });

  it.each([
    ['sans épingle', undefined],
    ['épingle vérifiée', VERIFIED_PIN],
    ['épingle non vérifiée', UNVERIFIED_PIN],
  ])('changed par le serveur → changed, sans épingle à écrire (%s)', (_label, pin) => {
    expect(applyKeyPin('changed', KEYS, pin)).toEqual({ status: 'changed' });
  });

  it.each([
    ['clés illisibles', 'unavailable', KEYS],
    ['jeu absent (null) malgré un état unverified', 'unverified', null],
    ['jeu absent (null) malgré un état verified', 'verified', null],
  ] as const)('%s → unavailable, sans épingle', (_label, status, keys) => {
    expect(applyKeyPin(status, keys, VERIFIED_PIN)).toEqual({ status: 'unavailable' });
  });

  it('première utilisation (aucune vérification, aucune épingle) → non vérifié, épingle non vérifiée', () => {
    expect(applyKeyPin('unverified', KEYS, undefined)).toEqual({
      status: 'unverified',
      pin: UNVERIFIED_PIN,
    });
  });

  it('vérification effacée par le serveur (épingle vérifiée) → changed, épingle conservée', () => {
    expect(applyKeyPin('unverified', KEYS, VERIFIED_PIN)).toEqual({ status: 'changed' });
  });

  it.each([
    ['autre jeu', { ...KEYS, keyId: '0190f0f0-0000-7000-8000-0000000000f9' }],
    ['autre clé de chiffrement', { ...KEYS, encryptionPublicKey: 'YXR0YXF1YW50' }],
    ['autre clé de signature', { ...KEYS, signingPublicKey: 'YXR0YXF1YW50' }],
  ])(
    'clé changée en silence (%s) sur une épingle non vérifiée → changed, épingle conservée',
    (_label, serverKeys) => {
      expect(applyKeyPin('unverified', serverKeys, UNVERIFIED_PIN)).toEqual({
        status: 'changed',
      });
    },
  );

  it('clés identiques à l’épingle non vérifiée → non vérifié, sans réécriture', () => {
    expect(applyKeyPin('unverified', { ...KEYS }, UNVERIFIED_PIN)).toEqual({
      status: 'unverified',
    });
  });

  it('parcours complet : première vue, effacement, clé changée, nouvelle vérification', () => {
    // Arrange
    const store = createKeyPinStore(memoryStorage().storage, OWNER_ID);
    const step = (status: Parameters<typeof applyKeyPin>[0], keys: ContactKeySet) => {
      const result = applyKeyPin(status, keys, store.get(BEA_ID));
      if (result.pin !== undefined) {
        store.set(BEA_ID, result.pin);
      }
      return result.status;
    };
    const substituted = { ...KEYS, encryptionPublicKey: 'YXR0YXF1YW50' };

    // Act + Assert
    expect(step('verified', KEYS)).toBe('verified');
    // Le serveur efface la vérification : alerte, et elle persiste.
    expect(step('unverified', KEYS)).toBe('changed');
    expect(step('unverified', KEYS)).toBe('changed');
    // Puis substitue une clé : toujours l'alerte.
    expect(step('unverified', substituted)).toBe('changed');
    // Nouvelle vérification en personne des clés actuelles : levée de l'alerte.
    expect(step('verified', substituted)).toBe('verified');
    expect(store.get(BEA_ID)).toEqual({ keys: substituted, verified: true });
  });
});

/**
 * Stockage en mémoire, sous-ensemble de `Storage` (avec `length` et `key`).
 *
 * @returns Le stockage et ses entrées.
 */
function memoryStorage() {
  const entries = new Map<string, string>();
  const storage: PinStorage & { readonly length: number; key(index: number): string | null } = {
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => {
      entries.set(key, value);
    },
    removeItem: (key) => {
      entries.delete(key);
    },
    get length() {
      return entries.size;
    },
    key: (index) => [...entries.keys()][index] ?? null,
  };
  return { storage, entries };
}

describe('createKeyPinStore', () => {
  it('persiste les épingles par compte, relues par un nouveau magasin', () => {
    // Arrange
    const { storage, entries } = memoryStorage();
    const store = createKeyPinStore(storage, OWNER_ID);

    // Act
    store.set(BEA_ID, VERIFIED_PIN);
    store.set(MARC_ID, UNVERIFIED_PIN);
    const reloaded = createKeyPinStore(storage, OWNER_ID);

    // Assert : une entrée par contact, sous la clé du compte ; clés publiques seulement.
    expect(reloaded.get(BEA_ID)).toEqual(VERIFIED_PIN);
    expect(reloaded.get(MARC_ID)).toEqual(UNVERIFIED_PIN);
    expect([...entries.keys()].sort()).toEqual(
      [
        `${KEY_PIN_PREFIX}:${OWNER_ID}:${BEA_ID}`,
        `${KEY_PIN_PREFIX}:${OWNER_ID}:${MARC_ID}`,
      ].sort(),
    );
    expect(KEY_PIN_PREFIX).toBe('lueur:contact-key-pins:v1');
  });

  it('deux onglets qui épinglent chacun un contact ne s’écrasent pas (contre-relecture 5c-1, N2)', () => {
    // Arrange : deux magasins créés avant toute écriture, comme deux onglets.
    const { storage } = memoryStorage();
    const firstTab = createKeyPinStore(storage, OWNER_ID);
    const secondTab = createKeyPinStore(storage, OWNER_ID);

    // Act
    firstTab.set(BEA_ID, VERIFIED_PIN);
    secondTab.set(MARC_ID, UNVERIFIED_PIN);

    // Assert : chaque onglet voit aussi l'épingle écrite par l'autre.
    expect(secondTab.get(BEA_ID)).toEqual(VERIFIED_PIN);
    expect(firstTab.get(MARC_ID)).toEqual(UNVERIFIED_PIN);
    expect(createKeyPinStore(storage, OWNER_ID).get(BEA_ID)).toEqual(VERIFIED_PIN);
  });

  it('sépare les épingles de deux comptes du même navigateur', () => {
    // Arrange
    const { storage } = memoryStorage();
    createKeyPinStore(storage, OWNER_ID).set(BEA_ID, VERIFIED_PIN);

    // Act
    const other = createKeyPinStore(storage, OTHER_OWNER_ID);

    // Assert
    expect(other.get(BEA_ID)).toBeUndefined();
    other.set(BEA_ID, UNVERIFIED_PIN);
    expect(createKeyPinStore(storage, OWNER_ID).get(BEA_ID)).toEqual(VERIFIED_PIN);
  });

  it.each([
    ['JSON illisible', '{pas du json'],
    ['tableau', '[1,2]'],
    ['nombre', '42'],
    ['null', 'null'],
  ])('ignore une valeur stockée illisible (%s)', (_label, raw) => {
    // Arrange
    const { storage, entries } = memoryStorage();
    entries.set(`${KEY_PIN_PREFIX}:${OWNER_ID}:${BEA_ID}`, raw);

    // Act
    const store = createKeyPinStore(storage, OWNER_ID);

    // Assert
    expect(store.get(BEA_ID)).toBeUndefined();
    expect(store.get('0')).toBeUndefined();
  });

  it.each([
    ['verified non booléen', { keys: KEYS, verified: 'true' }],
    ['verified absent', { keys: KEYS }],
    ['keys absent', { verified: true }],
    ['keys null', { keys: null, verified: true }],
    ['keyId non textuel', { keys: { ...KEYS, keyId: 7 }, verified: true }],
    [
      'clé de chiffrement absente',
      { keys: { ...KEYS, encryptionPublicKey: undefined }, verified: false },
    ],
    ['clé de signature null', { keys: { ...KEYS, signingPublicKey: null }, verified: false }],
    ['épingle non objet', 'vérifié'],
  ])('ignore une épingle de forme inattendue (%s) et garde les autres', (_label, pin) => {
    // Arrange
    const { storage, entries } = memoryStorage();
    entries.set(`${KEY_PIN_PREFIX}:${OWNER_ID}:${BEA_ID}`, JSON.stringify(pin));
    entries.set(`${KEY_PIN_PREFIX}:${OWNER_ID}:${MARC_ID}`, JSON.stringify(VERIFIED_PIN));

    // Act
    const store = createKeyPinStore(storage, OWNER_ID);

    // Assert
    expect(store.get(BEA_ID)).toBeUndefined();
    expect(store.get(MARC_ID)).toEqual(VERIFIED_PIN);
  });

  it('ne garde que les champs attendus d’une épingle stockée', () => {
    // Arrange : champs en trop dans le stockage.
    const { storage, entries } = memoryStorage();
    entries.set(
      `${KEY_PIN_PREFIX}:${OWNER_ID}:${BEA_ID}`,
      JSON.stringify({ keys: { ...KEYS, extra: 'x' }, verified: true, note: 'y' }),
    );

    // Act + Assert
    expect(createKeyPinStore(storage, OWNER_ID).get(BEA_ID)).toEqual(VERIFIED_PIN);
  });

  it('fonctionne sans stockage (null) : épingles valables pour la session', () => {
    // Arrange
    const store = createKeyPinStore(null, OWNER_ID);

    // Act
    store.set(BEA_ID, VERIFIED_PIN);

    // Assert
    expect(store.get(BEA_ID)).toEqual(VERIFIED_PIN);
  });

  it('tolère un stockage qui lève à la lecture et à l’écriture', () => {
    // Arrange
    const throwing: PinStorage = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {
        throw new Error('SecurityError');
      },
    };

    // Act
    const store = createKeyPinStore(throwing, OWNER_ID);
    store.set(BEA_ID, UNVERIFIED_PIN);

    // Assert : aucune exception, l'épingle vaut pour la session.
    expect(store.get(BEA_ID)).toEqual(UNVERIFIED_PIN);
  });
});

describe('clearAccountTraces', () => {
  it('efface les épingles et les révisions du compte visé, et rien d’autre', () => {
    // Arrange : traces du compte, d'un autre compte, d'un compte au préfixe
    // identique, et entrées sans rapport.
    const { storage, entries } = memoryStorage();
    const lookalike = `${OWNER_ID}0`;
    const own = [
      `${KEY_PIN_PREFIX}:${OWNER_ID}`,
      `${TITLE_REVISION_PREFIX}:${OWNER_ID}:${CALENDAR_ID}`,
      `${TITLE_REVISION_PREFIX}:${OWNER_ID}:0190f0f0-0000-7000-8000-0000000000d2`,
    ];
    const kept = [
      `${KEY_PIN_PREFIX}:${OTHER_OWNER_ID}`,
      `${TITLE_REVISION_PREFIX}:${OTHER_OWNER_ID}:${CALENDAR_ID}`,
      `${KEY_PIN_PREFIX}:${lookalike}`,
      `${TITLE_REVISION_PREFIX}:${lookalike}:${CALENDAR_ID}`,
      KEY_PIN_PREFIX,
      `autre-application:${OWNER_ID}`,
      'theme',
    ];
    for (const key of [...own, ...kept]) {
      entries.set(key, '1');
    }

    // Act
    clearAccountTraces(storage, OWNER_ID, [KEY_PIN_PREFIX, TITLE_REVISION_PREFIX]);

    // Assert
    expect([...entries.keys()].sort()).toEqual([...kept].sort());
  });

  it('n’efface que pour les préfixes donnés', () => {
    // Arrange
    const { storage, entries } = memoryStorage();
    entries.set(`${KEY_PIN_PREFIX}:${OWNER_ID}`, '{}');
    entries.set(`${TITLE_REVISION_PREFIX}:${OWNER_ID}:${CALENDAR_ID}`, '2');

    // Act
    clearAccountTraces(storage, OWNER_ID, [KEY_PIN_PREFIX]);

    // Assert
    expect([...entries.keys()]).toEqual([`${TITLE_REVISION_PREFIX}:${OWNER_ID}:${CALENDAR_ID}`]);
  });

  it('ne fait rien sur un stockage vide', () => {
    // Arrange
    const { storage, entries } = memoryStorage();

    // Act
    clearAccountTraces(storage, OWNER_ID, [KEY_PIN_PREFIX, TITLE_REVISION_PREFIX]);

    // Assert
    expect(entries.size).toBe(0);
  });
});
