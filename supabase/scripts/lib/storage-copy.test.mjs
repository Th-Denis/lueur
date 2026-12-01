/**
 * Tests des fonctions pures de la copie des fichiers chiffrés entre deux
 * projets Supabase (lib/storage-copy.mjs, déménagement vers la région Paris).
 *
 * Aucun réseau : l'API de liste de Storage est remplacée par une fausse API
 * en mémoire, paginée comme la vraie (LIST_PAGE_SIZE entrées par page, un
 * dossier n'a pas d'`id`).
 */
import { describe, expect, it } from 'vitest';

import {
  LIST_PAGE_SIZE,
  isItemMediaObjectName,
  listAllObjects,
  matchInventories,
  readCopyConfiguration,
  sameBytes,
  selectMediaObjects,
} from './storage-copy.mjs';

/** UUID v7 de calendrier et d'item, en minuscules, comme les produit Postgres. */
const CALENDAR_ID = '0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const ITEM_ID = '0193a1b2-c3d4-7e5f-9a9b-0c1d2e3f4a5c';

/**
 * Construit un nom d'objet de média.
 *
 * @param {string} revision Révision (texte, pour tester les cas invalides).
 * @param {string} part Partie du média.
 * @returns {string} Nom complet de l'objet.
 */
function mediaName(revision = '1', part = 'photo') {
  return `${CALENDAR_ID}/${ITEM_ID}/${revision}/${part}`;
}

/**
 * Fausse API de liste de Storage : chaque préfixe a ses entrées, servies par
 * pages de LIST_PAGE_SIZE. Les appels sont journalisés pour vérifier la
 * pagination.
 *
 * @param {Record<string, Array<{ name: string, id: string | null, metadata?: { size?: number } | null }>>} tree
 *   Entrées par préfixe (le préfixe racine est '').
 * @returns {{ listPage: (prefix: string, offset: number) => Promise<unknown[]>,
 *   calls: Array<{ prefix: string, offset: number }> }} API et journal.
 */
function fakeStorage(tree) {
  /** @type {Array<{ prefix: string, offset: number }>} */
  const calls = [];
  const listPage = async (prefix, offset) => {
    calls.push({ prefix, offset });
    const entries = tree[prefix] ?? [];
    return entries.slice(offset, offset + LIST_PAGE_SIZE);
  };
  return { listPage, calls };
}

/** Entrée « dossier » (pas d'id). */
const folder = (name) => ({ name, id: null });
/** Entrée « fichier » avec une taille. */
const file = (name, size = 10) => ({ name, id: `id-${name}`, metadata: { size } });

/** Configuration minimale valide, sur deux projets distants distincts. */
const SOURCE_KEY = 'source-service-role-key-ne-doit-jamais-fuiter';
const TARGET_KEY = 'target-service-role-key-ne-doit-jamais-fuiter';
const validEnvironment = () => ({
  LUEUR_SOURCE_SUPABASE_URL: 'https://source.example.supabase.co',
  LUEUR_SOURCE_SERVICE_ROLE_KEY: SOURCE_KEY,
  LUEUR_TARGET_SUPABASE_URL: 'https://target.example.supabase.co',
  LUEUR_TARGET_SERVICE_ROLE_KEY: TARGET_KEY,
});

/**
 * Exécute une fonction censée lever et renvoie l'erreur.
 *
 * @param {() => unknown} action Fonction à exécuter.
 * @returns {Error} Erreur levée.
 */
function captureError(action) {
  try {
    action();
  } catch (error) {
    return /** @type {Error} */ (error);
  }
  throw new Error('Aucune erreur levée.');
}

describe('isItemMediaObjectName', () => {
  it.each([
    ['photo de révision 1', mediaName('1', 'photo')],
    ['miniature de révision 1', mediaName('1', 'thumbnail')],
    ['révision à plusieurs chiffres', mediaName('42', 'photo')],
    ['révision maximale d’un integer Postgres', mediaName('2147483647', 'photo')],
  ])('accepte un nom valide : %s', (_label, name) => {
    expect(isItemMediaObjectName(name)).toBe(true);
  });

  it.each([
    ['chaîne vide', ''],
    [
      'UUID de calendrier en majuscules',
      mediaName().replace(CALENDAR_ID, CALENDAR_ID.toUpperCase()),
    ],
    ['UUID d’item en majuscules', mediaName().replace(ITEM_ID, ITEM_ID.toUpperCase())],
    ['révision 0', mediaName('0')],
    ['révision avec zéro initial', mediaName('01')],
    ['révision négative', mediaName('-1')],
    ['révision non numérique', mediaName('x')],
    ['révision de plus de dix chiffres', mediaName('12345678901')],
    ['partie inconnue', mediaName('1', 'original')],
    ['partie en majuscules', mediaName('1', 'Photo')],
    ['partie absente', `${CALENDAR_ID}/${ITEM_ID}/1/`],
    ['segment en trop à la fin', `${mediaName()}/extra`],
    ['segment en trop au début', `prefix/${mediaName()}`],
    ['barre initiale', `/${mediaName()}`],
    ['segment manquant (pas d’item)', `${CALENDAR_ID}/1/photo`],
    ['traversée .. à la place d’un UUID', `${CALENDAR_ID}/../1/photo`],
    ['traversée .. en préfixe', `../${mediaName()}`],
    ['traversée .. en suffixe', `${mediaName()}/..`],
    ['UUID sans tirets', mediaName().replace(CALENDAR_ID, CALENDAR_ID.replaceAll('-', ''))],
    ['UUID tronqué', mediaName().replace(CALENDAR_ID, CALENDAR_ID.slice(0, -1))],
    ['retour à la ligne final', `${mediaName()}\n`],
    ['retour à la ligne avant un autre nom', `${mediaName()}\n${mediaName()}`],
    ['séparateur Windows', mediaName().replaceAll('/', '\\')],
  ])('refuse un nom invalide : %s', (_label, name) => {
    expect(isItemMediaObjectName(name)).toBe(false);
  });
});

describe('listAllObjects', () => {
  it('descend dans les dossiers imbriqués et renvoie les noms complets', async () => {
    // Arrange : calendrier / item / révision / fichiers, plus un fichier racine.
    const { listPage } = fakeStorage({
      '': [folder(CALENDAR_ID), file('racine.txt', 3)],
      [`${CALENDAR_ID}/`]: [folder(ITEM_ID)],
      [`${CALENDAR_ID}/${ITEM_ID}/`]: [folder('1'), folder('2')],
      [`${CALENDAR_ID}/${ITEM_ID}/1/`]: [file('photo', 100), file('thumbnail', 20)],
      [`${CALENDAR_ID}/${ITEM_ID}/2/`]: [file('photo', 200)],
    });

    // Act
    const objects = await listAllObjects(listPage);

    // Assert
    expect(objects).toEqual([
      { name: mediaName('1', 'photo'), size: 100 },
      { name: mediaName('1', 'thumbnail'), size: 20 },
      { name: mediaName('2', 'photo'), size: 200 },
      { name: 'racine.txt', size: 3 },
    ]);
  });

  it('renvoie un inventaire vide pour un bucket vide', async () => {
    const { listPage, calls } = fakeStorage({});

    expect(await listAllObjects(listPage)).toEqual([]);
    expect(calls).toEqual([{ prefix: '', offset: 0 }]);
  });

  it('demande une page de plus quand une page est pleine, et s’arrête sur une dernière page vide', async () => {
    // Arrange : exactement LIST_PAGE_SIZE fichiers à la racine.
    const entries = Array.from({ length: LIST_PAGE_SIZE }, (_, index) =>
      file(`f${String(index).padStart(3, '0')}`),
    );
    const { listPage, calls } = fakeStorage({ '': entries });

    // Act
    const objects = await listAllObjects(listPage);

    // Assert : deux appels, le second (offset = LIST_PAGE_SIZE) renvoie [].
    expect(objects).toHaveLength(LIST_PAGE_SIZE);
    expect(calls).toEqual([
      { prefix: '', offset: 0 },
      { prefix: '', offset: LIST_PAGE_SIZE },
    ]);
  });

  it('lit toutes les pages d’un dossier dépassant LIST_PAGE_SIZE', async () => {
    // Arrange : 2,5 pages dans un sous-dossier.
    const count = LIST_PAGE_SIZE * 2 + LIST_PAGE_SIZE / 2;
    const entries = Array.from({ length: count }, (_, index) =>
      file(`f${String(index).padStart(4, '0')}`),
    );
    const { listPage, calls } = fakeStorage({ '': [folder('d')], 'd/': entries });

    // Act
    const objects = await listAllObjects(listPage);

    // Assert : aucun doublon, aucune perte, trois pages pour le dossier.
    expect(objects).toHaveLength(count);
    expect(new Set(objects.map((object) => object.name)).size).toBe(count);
    expect(calls.filter((call) => call.prefix === 'd/').map((call) => call.offset)).toEqual([
      0,
      LIST_PAGE_SIZE,
      LIST_PAGE_SIZE * 2,
    ]);
  });

  it('suit les dossiers présents sur une page suivante', async () => {
    // Arrange : le dossier n'apparaît qu'en seconde page de la racine.
    const entries = [
      ...Array.from({ length: LIST_PAGE_SIZE }, (_, index) =>
        file(`f${String(index).padStart(3, '0')}`),
      ),
      folder('zz'),
    ];
    const { listPage } = fakeStorage({ '': entries, 'zz/': [file('dedans', 7)] });

    // Act
    const objects = await listAllObjects(listPage);

    // Assert
    expect(objects).toContainEqual({ name: 'zz/dedans', size: 7 });
    expect(objects).toHaveLength(LIST_PAGE_SIZE + 1);
  });

  it('trie les objets par nom, quel que soit l’ordre de l’API', async () => {
    const { listPage } = fakeStorage({
      '': [file('c'), folder('b'), file('a')],
      'b/': [file('z'), file('a')],
    });

    const objects = await listAllObjects(listPage);

    expect(objects.map((object) => object.name)).toEqual(['a', 'b/a', 'b/z', 'c']);
  });

  it('trie en ordre binaire (majuscules avant minuscules), indépendant de la locale', async () => {
    const { listPage } = fakeStorage({ '': [file('b'), file('a'), file('B')] });

    const objects = await listAllObjects(listPage);

    expect(objects.map((object) => object.name)).toEqual(['B', 'a', 'b']);
  });

  it.each([
    ['métadonnées absentes', { name: 'x', id: 'id-x' }],
    ['métadonnées nulles', { name: 'x', id: 'id-x', metadata: null }],
    ['taille absente', { name: 'x', id: 'id-x', metadata: {} }],
    ['taille non numérique', { name: 'x', id: 'id-x', metadata: { size: '12' } }],
  ])('renvoie une taille null quand elle est inconnue : %s', async (_label, entry) => {
    const { listPage } = fakeStorage({ '': [entry] });

    expect(await listAllObjects(listPage)).toEqual([{ name: 'x', size: null }]);
  });

  it('conserve une taille nulle (fichier vide) comme 0', async () => {
    const { listPage } = fakeStorage({ '': [file('vide', 0)] });

    expect(await listAllObjects(listPage)).toEqual([{ name: 'vide', size: 0 }]);
  });

  it('propage une erreur de l’API de liste au lieu de rendre un inventaire partiel', async () => {
    const listPage = async (prefix) => {
      if (prefix === 'd/') {
        throw new Error('Échec de liste');
      }
      return [folder('d'), file('a')];
    };

    await expect(listAllObjects(listPage)).rejects.toThrow('Échec de liste');
  });
});

describe('selectMediaObjects', () => {
  it('garde les médias et compte les noms inattendus sans les renvoyer', () => {
    // Arrange
    const objects = [
      { name: mediaName('1', 'photo'), size: 10 },
      { name: 'racine.txt', size: 3 },
      { name: mediaName('1', 'thumbnail'), size: 5 },
      { name: `../${mediaName()}`, size: 1 },
      { name: mediaName('0', 'photo'), size: 1 },
    ];

    // Act
    const { media, unexpected } = selectMediaObjects(objects);

    // Assert
    expect(media).toEqual([
      { name: mediaName('1', 'photo'), size: 10 },
      { name: mediaName('1', 'thumbnail'), size: 5 },
    ]);
    expect(unexpected).toBe(3);
  });

  it('renvoie zéro inattendu quand tout est conforme', () => {
    const objects = [{ name: mediaName(), size: 1 }];

    expect(selectMediaObjects(objects)).toEqual({ media: objects, unexpected: 0 });
  });

  it('gère un inventaire vide', () => {
    expect(selectMediaObjects([])).toEqual({ media: [], unexpected: 0 });
  });

  it('compte tout comme inattendu quand aucun nom n’est conforme', () => {
    const objects = [
      { name: 'a', size: 1 },
      { name: 'b', size: 2 },
    ];

    expect(selectMediaObjects(objects)).toEqual({ media: [], unexpected: 2 });
  });
});

describe('matchInventories', () => {
  it('signale les communs, les absents de la cible et les noms en trop', () => {
    // Arrange
    const source = ['a', 'b', 'c'];
    const target = ['b', 'c', 'd', 'e'];

    // Act
    const result = matchInventories(source, target);

    // Assert
    expect(result).toEqual({ common: ['b', 'c'], missing: 1, extra: 2 });
  });

  it('reconnaît des inventaires identiques', () => {
    expect(matchInventories(['a', 'b'], ['b', 'a'])).toEqual({
      common: ['a', 'b'],
      missing: 0,
      extra: 0,
    });
  });

  it('compte tout comme absent quand la cible est vide', () => {
    expect(matchInventories(['a', 'b'], [])).toEqual({ common: [], missing: 2, extra: 0 });
  });

  it('compte tout comme en trop quand la source est vide', () => {
    expect(matchInventories([], ['a', 'b'])).toEqual({ common: [], missing: 0, extra: 2 });
  });

  it('renvoie des comptes nuls pour deux inventaires vides', () => {
    expect(matchInventories([], [])).toEqual({ common: [], missing: 0, extra: 0 });
  });

  it('compare les noms à l’octet près (casse comprise)', () => {
    expect(matchInventories(['a/photo'], ['A/photo'])).toEqual({
      common: [],
      missing: 1,
      extra: 1,
    });
  });

  it('conserve l’ordre de la source pour les communs', () => {
    expect(matchInventories(['c', 'a', 'b'], ['a', 'b', 'c']).common).toEqual(['c', 'a', 'b']);
  });
});

describe('sameBytes', () => {
  it('reconnaît deux contenus identiques', () => {
    expect(sameBytes(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3]))).toBe(true);
  });

  it('reconnaît deux contenus vides', () => {
    expect(sameBytes(new Uint8Array(), new Uint8Array())).toBe(true);
  });

  it('refuse des longueurs différentes même avec un préfixe commun', () => {
    expect(sameBytes(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2]))).toBe(false);
    expect(sameBytes(new Uint8Array([1, 2]), new Uint8Array([1, 2, 3]))).toBe(false);
  });

  it('refuse un contenu vide face à un contenu non vide', () => {
    expect(sameBytes(new Uint8Array(), new Uint8Array([0]))).toBe(false);
  });

  it('détecte une différence sur le premier octet', () => {
    expect(sameBytes(new Uint8Array([0, 2, 3]), new Uint8Array([1, 2, 3]))).toBe(false);
  });

  it('détecte une différence sur le dernier octet d’un gros contenu', () => {
    // Arrange : 1 Mio identique sauf le dernier octet.
    const left = new Uint8Array(1024 * 1024).fill(0xab);
    const right = left.slice();
    right[right.length - 1] = 0xac;

    // Act et Assert
    expect(sameBytes(left, right)).toBe(false);
    expect(sameBytes(left, left.slice())).toBe(true);
  });

  it('détecte un seul bit inversé', () => {
    const left = new Uint8Array([0b1010_1010, 0xff]);
    const right = new Uint8Array([0b1010_1011, 0xff]);

    expect(sameBytes(left, right)).toBe(false);
  });
});

describe('readCopyConfiguration', () => {
  it('lit une configuration valide avec les buckets par défaut', () => {
    expect(readCopyConfiguration(validEnvironment())).toEqual({
      source: { url: 'https://source.example.supabase.co', key: SOURCE_KEY },
      target: { url: 'https://target.example.supabase.co', key: TARGET_KEY },
      sourceBucket: 'item-media',
      targetBucket: 'item-media',
    });
  });

  it('utilise les buckets personnalisés quand ils sont fournis', () => {
    const configuration = readCopyConfiguration({
      ...validEnvironment(),
      LUEUR_SOURCE_BUCKET: 'ancien',
      LUEUR_TARGET_BUCKET: 'nouveau',
    });

    expect(configuration.sourceBucket).toBe('ancien');
    expect(configuration.targetBucket).toBe('nouveau');
  });

  it('retire la barre finale des URL', () => {
    const configuration = readCopyConfiguration({
      ...validEnvironment(),
      LUEUR_SOURCE_SUPABASE_URL: 'https://source.example.supabase.co/',
      LUEUR_TARGET_SUPABASE_URL: 'https://target.example.supabase.co/',
    });

    expect(configuration.source.url).toBe('https://source.example.supabase.co');
    expect(configuration.target.url).toBe('https://target.example.supabase.co');
  });

  it.each([
    'LUEUR_SOURCE_SUPABASE_URL',
    'LUEUR_SOURCE_SERVICE_ROLE_KEY',
    'LUEUR_TARGET_SUPABASE_URL',
    'LUEUR_TARGET_SERVICE_ROLE_KEY',
  ])('refuse la variable manquante %s en la nommant', (name) => {
    // Arrange
    const environment = Object.fromEntries(
      Object.entries(validEnvironment()).filter(([key]) => key !== name),
    );

    // Act
    const error = captureError(() => readCopyConfiguration(environment));

    // Assert
    expect(error.message).toBe(`Variable manquante : ${name}`);
  });

  it.each([
    'LUEUR_SOURCE_SUPABASE_URL',
    'LUEUR_SOURCE_SERVICE_ROLE_KEY',
    'LUEUR_TARGET_SUPABASE_URL',
    'LUEUR_TARGET_SERVICE_ROLE_KEY',
  ])('refuse la variable %s vide', (name) => {
    const environment = { ...validEnvironment(), [name]: '' };

    expect(() => readCopyConfiguration(environment)).toThrow(`Variable manquante : ${name}`);
  });

  it.each(['LUEUR_SOURCE_SUPABASE_URL', 'LUEUR_TARGET_SUPABASE_URL'])(
    'refuse une URL distante en http pour %s',
    (name) => {
      const environment = { ...validEnvironment(), [name]: 'http://projet.example.supabase.co' };

      expect(() => readCopyConfiguration(environment)).toThrow(`${name} doit être en HTTPS.`);
    },
  );

  it('refuse un autre protocole que https pour une URL distante', () => {
    const environment = {
      ...validEnvironment(),
      LUEUR_TARGET_SUPABASE_URL: 'ftp://projet.example.supabase.co',
    };

    expect(() => readCopyConfiguration(environment)).toThrow(/doit être en HTTPS/);
  });

  it('refuse un hôte qui ne fait que commencer par localhost', () => {
    const environment = {
      ...validEnvironment(),
      LUEUR_TARGET_SUPABASE_URL: 'http://localhost.attaquant.example',
    };

    expect(() => readCopyConfiguration(environment)).toThrow(/doit être en HTTPS/);
  });

  it('accepte http pour deux piles locales de répétition (127.0.0.1 et localhost)', () => {
    const configuration = readCopyConfiguration({
      ...validEnvironment(),
      LUEUR_SOURCE_SUPABASE_URL: 'http://127.0.0.1:54321/',
      LUEUR_TARGET_SUPABASE_URL: 'http://localhost:55321',
    });

    expect(configuration.source.url).toBe('http://127.0.0.1:54321');
    expect(configuration.target.url).toBe('http://localhost:55321');
  });

  it('refuse une source identique à la cible (même URL, même bucket)', () => {
    const environment = {
      ...validEnvironment(),
      LUEUR_TARGET_SUPABASE_URL: 'https://source.example.supabase.co/',
    };

    expect(() => readCopyConfiguration(environment)).toThrow(
      'La source et la cible sont identiques.',
    );
  });

  it('refuse une source identique à la cible avec un même bucket personnalisé', () => {
    const environment = {
      ...validEnvironment(),
      LUEUR_TARGET_SUPABASE_URL: 'https://source.example.supabase.co',
      LUEUR_SOURCE_BUCKET: 'copie',
      LUEUR_TARGET_BUCKET: 'copie',
    };

    expect(() => readCopyConfiguration(environment)).toThrow(/identiques/);
  });

  it('accepte le même projet quand les buckets diffèrent', () => {
    const configuration = readCopyConfiguration({
      ...validEnvironment(),
      LUEUR_TARGET_SUPABASE_URL: 'https://source.example.supabase.co',
      LUEUR_TARGET_BUCKET: 'item-media-copie',
    });

    expect(configuration.source.url).toBe(configuration.target.url);
    expect(configuration.targetBucket).toBe('item-media-copie');
  });

  it.each([
    ['variable manquante', { LUEUR_TARGET_SERVICE_ROLE_KEY: undefined }],
    ['clé vide', { LUEUR_SOURCE_SERVICE_ROLE_KEY: '' }],
    ['URL en http distant', { LUEUR_SOURCE_SUPABASE_URL: 'http://projet.example.supabase.co' }],
    ['source = cible', { LUEUR_TARGET_SUPABASE_URL: 'https://source.example.supabase.co' }],
  ])('n’inclut jamais la valeur d’une clé dans le message d’erreur : %s', (_label, override) => {
    // Act
    const error = captureError(() => readCopyConfiguration({ ...validEnvironment(), ...override }));

    // Assert : ni les clés, ni un fragment reconnaissable, ni la pile.
    const exposed = `${error.message}\n${error.stack ?? ''}`;
    expect(exposed).not.toContain(SOURCE_KEY);
    expect(exposed).not.toContain(TARGET_KEY);
    expect(exposed).not.toContain('ne-doit-jamais-fuiter');
  });

  it('n’inclut pas l’URL fournie dans le message d’un refus HTTPS', () => {
    const error = captureError(() =>
      readCopyConfiguration({
        ...validEnvironment(),
        LUEUR_SOURCE_SUPABASE_URL: 'http://projet-secret.example.supabase.co',
      }),
    );

    expect(error.message).not.toContain('projet-secret');
  });
});

describe('readCopyConfiguration : bucket vide et adresse avec chemin', () => {
  it('un bucket vide vaut le bucket par défaut, comme une variable absente', () => {
    // Act
    const configuration = readCopyConfiguration({
      ...validEnvironment(),
      LUEUR_SOURCE_BUCKET: '',
      LUEUR_TARGET_BUCKET: '',
    });

    // Assert
    expect(configuration.sourceBucket).toBe('item-media');
    expect(configuration.targetBucket).toBe('item-media');
  });

  it.each([
    'https://projet.supabase.co/rest/v1',
    'https://projet.supabase.co/?x=1',
    'https://projet.supabase.co/#a',
  ])('refuse une adresse qui n’est pas celle du projet : %s', (url) => {
    // Act et Assert
    expect(() =>
      readCopyConfiguration({ ...validEnvironment(), LUEUR_TARGET_SUPABASE_URL: url }),
    ).toThrow(
      'LUEUR_TARGET_SUPABASE_URL doit être l’adresse du projet, sans chemin.'.replace('’', "'"),
    );
  });
});
