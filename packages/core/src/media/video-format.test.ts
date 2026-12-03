/**
 * Tests de la préparation d'une vidéo courte avant chiffrement (ADR 0037, D2 ;
 * relecture de sécurité vidéos, B1 et N1 à N3).
 *
 * Règles protégées :
 * - `detectVideoFormat` : format décidé par la SIGNATURE BINAIRE (boîte
 *   `ftyp` en tête et marque principale) : MP4 (`isom`, `mp42`…) et MOV
 *   (`qt  `) acceptés ; images HEIF et AVIF (`heic`, `mif1`, `avif`), contenu
 *   sans `ftyp` et octets trop courts refusés ;
 * - `prepareVideo` refuse : au-delà de 50 Mio (`too_large`, avant toute
 *   lecture) ; un format non vidéo, fragmenté (`moof`, `mvex`) ou sans piste
 *   vidéo (`unsupported_format`) ; au-delà de 30 s (`too_long`, 30 s
 *   exactement accepté) ; toute structure incohérente (`malformed`) ;
 * - LISTE D'AUTORISATION (N1, N2) : à la racine, seules `ftyp`, `moov`,
 *   `mdat`, `free`, `skip`, `wide` sont gardées, le contenu des trois
 *   dernières mis à zéro ; toute autre boîte (racine, ou enfant de `moov`,
 *   `trak`, `mdia`, `minf` hors de la liste) est renommée `free` SANS
 *   changer de taille et son contenu mis à zéro ; `stbl`, `edts`, `dinf`,
 *   `vmhd` gardés tels quels ; seules les pistes `vide` et `soun` sont
 *   gardées, toute autre (meta, tmcd, text, camm…) est neutralisée, même mal
 *   formée ; dans `mdat`, tout octet hors des échantillons des pistes gardées
 *   est mis à zéro, les échantillons gardés sont intacts ; dates de `mvhd`
 *   (v0 et v1), `tkhd`, `mdhd` à zéro ; taille du fichier inchangée ; tampon
 *   reçu jamais modifié ;
 * - N3 : tables `stco`, `co64`, `stsc`, `stsz` d'une piste gardée lues dans
 *   les seules limites de leur boîte ; table incohérente, échantillon hors
 *   du fichier, échantillon annoncé mais non situé, ou plus d'échantillons
 *   que le fichier ne peut en contenir → `malformed`.
 *
 * Les fichiers sont synthétiques, construits en mémoire par les aides
 * ci-dessous (aucun fichier réel, aucune donnée personnelle).
 */
import { describe, expect, it } from 'vitest';

import { MAX_VIDEO_MEDIA_BYTES } from '../items/schemas';
import {
  detectVideoFormat,
  MAX_VIDEO_DURATION_SECONDS,
  prepareVideo,
  VIDEO_SIGNATURE_BYTES,
} from './video-format';

// ---------------------------------------------------------------------------
// Octets et boîtes ISO BMFF (gros-boutiste)
// ---------------------------------------------------------------------------

/** Octets d'une partie de fichier. */
type Bytes = Uint8Array | readonly number[];

/** Dates factices, non nulles et reconnaissables, à effacer. */
const CREATION = 0xc1c2c3c4;
const MODIFICATION = 0xd1d2d3d4;

/** Octet de remplissage des champs non interprétés : doit rester intact. */
const FILLER = 0xab;

/**
 * Concatène des parties de fichier.
 *
 * @param parts - Parties.
 * @returns Les octets assemblés.
 */
function concat(...parts: Bytes[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/**
 * Entier de 32 bits, gros-boutiste.
 *
 * @param value - Valeur (0 à 2^32 − 1).
 * @returns Les 4 octets.
 */
function u32(value: number): number[] {
  return [
    Math.floor(value / 0x1000000) & 0xff,
    Math.floor(value / 0x10000) & 0xff,
    Math.floor(value / 0x100) & 0xff,
    value & 0xff,
  ];
}

/**
 * Entier de 64 bits, gros-boutiste.
 *
 * @param value - Valeur (jusqu'à 2^53 − 1).
 * @returns Les 8 octets.
 */
function u64(value: number): number[] {
  return [...u32(Math.floor(value / 0x100000000)), ...u32(value % 0x100000000)];
}

/**
 * Octets d'un texte d'un octet par caractère (ASCII et `©`).
 *
 * @param text - Texte.
 * @returns Les octets.
 */
function ascii(text: string): number[] {
  return Array.from({ length: text.length }, (_value, index) => text.charCodeAt(index) & 0xff);
}

/**
 * Suite d'octets identiques.
 *
 * @param length - Nombre d'octets.
 * @param value - Valeur (par défaut, le remplissage reconnaissable).
 * @returns Les octets.
 */
function filler(length: number, value = FILLER): number[] {
  return Array.from({ length }, () => value);
}

/**
 * Boîte à taille sur 32 bits.
 *
 * @param type - Type sur 4 caractères.
 * @param children - Contenu.
 * @returns La boîte.
 */
function box(type: string, ...children: Bytes[]): Uint8Array {
  const content = concat(...children);
  return concat(u32(8 + content.length), ascii(type), content);
}

/**
 * Boîte à taille sur 64 bits (champ taille à 1, en-tête de 16 octets).
 *
 * @param type - Type.
 * @param children - Contenu.
 * @returns La boîte.
 */
function largeBox(type: string, ...children: Bytes[]): Uint8Array {
  const content = concat(...children);
  return concat(u32(1), ascii(type), u64(16 + content.length), content);
}

/**
 * Boîte de taille 0 (« jusqu'à la fin du fichier »).
 *
 * @param type - Type.
 * @param children - Contenu.
 * @returns La boîte.
 */
function openEndedBox(type: string, ...children: Bytes[]): Uint8Array {
  return concat(u32(0), ascii(type), ...children);
}

/**
 * Boîte « pleine » : version, drapeaux nuls, puis le corps.
 *
 * @param type - Type.
 * @param version - Version.
 * @param body - Corps.
 * @returns La boîte.
 */
function fullBox(type: string, version: number, ...body: Bytes[]): Uint8Array {
  return box(type, [version, 0, 0, 0], ...body);
}

/**
 * Boîte `ftyp` avec une marque principale.
 *
 * @param brand - Marque principale (4 caractères).
 * @returns La boîte (20 octets).
 */
function ftyp(brand: string): Uint8Array {
  return box('ftyp', ascii(brand), u32(0), ascii(brand));
}

/** Taille de `ftyp(…)`, début de la boîte qui la suit. */
const FTYP_BYTES = 20;

/**
 * En-tête de film, version 0.
 *
 * @param timescale - Unités par seconde.
 * @param duration - Durée en unités.
 * @returns La boîte `mvhd`.
 */
function mvhd(timescale = 600, duration = 6_000): Uint8Array {
  return fullBox(
    'mvhd',
    0,
    u32(CREATION),
    u32(MODIFICATION),
    u32(timescale),
    u32(duration),
    filler(80),
  );
}

/**
 * En-tête de film, version 1 (dates et durée sur 64 bits).
 *
 * @param timescale - Unités par seconde.
 * @param duration - Durée en unités.
 * @returns La boîte `mvhd`.
 */
function mvhdV1(timescale: number, duration: number): Uint8Array {
  return fullBox(
    'mvhd',
    1,
    u64(CREATION),
    u64(MODIFICATION),
    u32(timescale),
    u64(duration),
    filler(80),
  );
}

/** En-tête de piste, version 0. */
function tkhd(): Uint8Array {
  return fullBox('tkhd', 0, u32(CREATION), u32(MODIFICATION), filler(72));
}

/** En-tête de média, version 0. */
function mdhd(): Uint8Array {
  return fullBox('mdhd', 0, u32(CREATION), u32(MODIFICATION), u32(600), u32(6_000), filler(4));
}

/**
 * Gestionnaire d'une piste : version et drapeaux, champ prédéfini, type,
 * 12 octets réservés, puis un nom libre terminé par un zéro.
 *
 * @param handler - `vide`, `soun`, `meta`…
 * @param name - Nom libre (parfois la marque de l'appareil).
 * @returns La boîte `hdlr`.
 */
function hdlr(handler: string, name = ''): Uint8Array {
  return fullBox('hdlr', 0, u32(0), ascii(handler.padEnd(4, ' ')), filler(12), ascii(name), [0]);
}

/** Début du nom libre d'un `hdlr`, depuis le début de la boîte. */
const HDLR_NAME_OFFSET = 8 + 24;

/** Table d'échantillons d'une piste. */
interface SampleTable {
  /** Positions absolues des morceaux dans le fichier. */
  readonly chunkOffsets: readonly number[];
  /** Positions sur 64 bits (`co64`) plutôt que 32 (`stco`). */
  readonly co64?: boolean;
  /** Entrées `stsc` : [premier morceau, échantillons par morceau]. */
  readonly stsc: readonly (readonly [number, number])[];
  /** Taille commune (`stsz`), 0 pour des tailles individuelles. */
  readonly commonSize?: number;
  /** Nombre d'échantillons. */
  readonly sampleCount: number;
  /** Tailles individuelles (si `commonSize` vaut 0). */
  readonly sizes?: readonly number[];
}

/**
 * Table `stco` ou `co64`.
 *
 * @param table - Table d'échantillons.
 * @returns La boîte.
 */
function offsetsBox(table: SampleTable): Uint8Array {
  return table.co64 === true
    ? fullBox('co64', 0, u32(table.chunkOffsets.length), ...table.chunkOffsets.map(u64))
    : fullBox('stco', 0, u32(table.chunkOffsets.length), ...table.chunkOffsets.map(u32));
}

/**
 * Boîte `stbl` d'après une table d'échantillons.
 *
 * @param table - Table.
 * @returns La boîte.
 */
function stbl(table: SampleTable): Uint8Array {
  const stsc = fullBox(
    'stsc',
    0,
    u32(table.stsc.length),
    ...table.stsc.map(([first, perChunk]) => [...u32(first), ...u32(perChunk), ...u32(1)]),
  );
  const stsz = fullBox(
    'stsz',
    0,
    u32(table.commonSize ?? 0),
    u32(table.sampleCount),
    ...(table.sizes ?? []).map(u32),
  );
  return box('stbl', offsetsBox(table), stsc, stsz);
}

/**
 * Table d'un seul échantillon couvrant un morceau entier.
 *
 * @param offset - Position absolue du morceau.
 * @param length - Taille de l'échantillon.
 * @returns La table.
 */
function singleSample(offset: number, length: number): SampleTable {
  return { chunkOffsets: [offset], stsc: [[1, 1]], sampleCount: 1, sizes: [length] };
}

// ---------------------------------------------------------------------------
// Mise en page : arbre de boîtes dont chaque position est notée
// ---------------------------------------------------------------------------

/** Boîte de l'arbre, éventuellement nommée pour retrouver sa position. */
interface Tree {
  /** Nom de la position à noter. */
  readonly label?: string;
  /** Boîte déjà assemblée. */
  readonly raw?: Uint8Array;
  /** Taille de l'en-tête de `raw` (16 pour une taille 64 bits). */
  readonly rawHeader?: number;
  /** Type d'une boîte construite à partir de `body`. */
  readonly type?: string;
  /** Contenu d'une boîte construite. */
  readonly body?: readonly Part[];
}

/** Partie d'un fichier : octets bruts ou boîte de l'arbre. */
type Part = Bytes | Tree;

/** Position d'une boîte nommée dans le fichier. */
interface Placed {
  readonly start: number;
  readonly end: number;
  readonly header: number;
}

/** Fichier mis en page et positions de ses boîtes nommées. */
interface Laid {
  readonly bytes: Uint8Array;
  readonly at: Readonly<Record<string, Placed>>;
}

/**
 * Boîte construite (taille calculée d'après le contenu).
 *
 * @param type - Type.
 * @param body - Contenu.
 * @returns La boîte de l'arbre.
 */
function t(type: string, ...body: Part[]): Tree {
  return { type, body };
}

/**
 * Nomme une boîte pour retrouver sa position.
 *
 * @param label - Nom.
 * @param tree - Boîte.
 * @returns La boîte nommée.
 */
function named(label: string, tree: Tree): Tree {
  return { ...tree, label };
}

/**
 * Boîte déjà assemblée, nommée.
 *
 * @param bytes - Boîte.
 * @param label - Nom.
 * @param header - Taille de son en-tête.
 * @returns La boîte de l'arbre.
 */
function raw(bytes: Uint8Array, label: string, header = 8): Tree {
  return { raw: bytes, label, rawHeader: header };
}

/**
 * Indique si une partie est faite d'octets bruts.
 *
 * @param part - Partie.
 * @returns `true` pour des octets.
 */
function isBytes(part: Part): part is Bytes {
  return part instanceof Uint8Array || Array.isArray(part);
}

/**
 * Assemble une suite de parties à partir d'une position.
 *
 * @param parts - Parties.
 * @param offset - Position absolue de la première.
 * @param at - Positions notées.
 * @returns Les octets.
 */
function serializeAll(
  parts: readonly Part[],
  offset: number,
  at: Record<string, Placed>,
): Uint8Array {
  const chunks: Uint8Array[] = [];
  let position = offset;
  for (const part of parts) {
    const bytes = serialize(part, position, at);
    chunks.push(bytes);
    position += bytes.length;
  }
  return concat(...chunks);
}

/**
 * Assemble une partie.
 *
 * @param part - Partie.
 * @param offset - Position absolue.
 * @param at - Positions notées.
 * @returns Les octets.
 */
function serialize(part: Part, offset: number, at: Record<string, Placed>): Uint8Array {
  if (isBytes(part)) {
    return Uint8Array.from(part);
  }
  const bytes = part.raw ?? box(part.type ?? '????', serializeAll(part.body ?? [], offset + 8, at));
  if (part.label !== undefined) {
    at[part.label] = { start: offset, end: offset + bytes.length, header: part.rawHeader ?? 8 };
  }
  return bytes;
}

/**
 * Met en page un fichier.
 *
 * @param parts - Boîtes de premier niveau.
 * @returns Les octets et les positions.
 */
function layout(parts: readonly Part[]): Laid {
  const at: Record<string, Placed> = {};
  return { bytes: serializeAll(parts, 0, at), at };
}

/**
 * Position d'une boîte nommée.
 *
 * @param laid - Fichier mis en page.
 * @param label - Nom.
 * @returns Sa position.
 */
function pos(laid: Laid, label: string): Placed {
  const placed = laid.at[label];
  if (placed === undefined) {
    throw new Error(`boîte « ${label} » introuvable`);
  }
  return placed;
}

/** Options d'une piste. */
interface TrackOptions {
  /** Nom de la piste (positions `<nom>`, `<nom>.tkhd`, `<nom>.mdhd`). */
  readonly label?: string;
  /** Boîtes ajoutées sous `trak`. */
  readonly trakExtra?: readonly Part[];
  /** Boîtes ajoutées sous `mdia`. */
  readonly mdiaExtra?: readonly Part[];
  /** Boîtes ajoutées sous `minf`. */
  readonly minfExtra?: readonly Part[];
  /** `tkhd` à la place de celui par défaut. */
  readonly tkhd?: Uint8Array;
  /** `mdhd` à la place de celui par défaut. */
  readonly mdhd?: Uint8Array;
  /** `hdlr` de `mdia` à la place de celui par défaut (position `<nom>.hdlr`). */
  readonly hdlr?: Uint8Array;
}

/**
 * Piste complète : `tkhd`, `mdia` (`mdhd`, `hdlr`, `minf` avec `vmhd` ou
 * `smhd` et `stbl`).
 *
 * @param handler - Type de gestionnaire.
 * @param table - Table d'échantillons, `stbl` déjà assemblée, ou rien.
 * @param options - Nom et boîtes ajoutées.
 * @returns La piste.
 */
function track(
  handler: string,
  table: SampleTable | Uint8Array | undefined,
  options: TrackOptions = {},
): Tree {
  const label = options.label ?? handler;
  const sampleTable =
    table === undefined ? box('stbl') : table instanceof Uint8Array ? table : stbl(table);
  const mediaHeader =
    handler === 'soun' ? fullBox('smhd', 0, filler(4)) : fullBox('vmhd', 0, filler(8));
  return named(
    label,
    t(
      'trak',
      raw(options.tkhd ?? tkhd(), `${label}.tkhd`),
      t(
        'mdia',
        raw(options.mdhd ?? mdhd(), `${label}.mdhd`),
        raw(options.hdlr ?? hdlr(handler), `${label}.hdlr`),
        ...(options.mdiaExtra ?? []),
        t('minf', mediaHeader, ...(options.minfExtra ?? []), sampleTable),
      ),
      ...(options.trakExtra ?? []),
    ),
  );
}

/** Contenu par défaut de `mdat` : un seul échantillon vidéo. */
const VIDEO_SAMPLE = filler(16, 0x11);

/** Options d'un fichier vidéo de test. */
interface VideoFileOptions {
  readonly brand?: string;
  /** Boîte `mvhd`. */
  readonly header?: Uint8Array;
  /** Boîtes de premier niveau entre `ftyp` et `mdat`. */
  readonly before?: readonly Part[];
  /** Contenu de `mdat`. */
  readonly payload?: readonly number[];
  /** Pistes, selon la position absolue du contenu de `mdat`. */
  readonly tracks?: (data: number) => readonly Part[];
  /** Boîtes ajoutées sous `moov`, après les pistes. */
  readonly moovExtra?: readonly Part[];
  /** Boîtes de premier niveau après `moov`. */
  readonly after?: readonly Part[];
}

/**
 * Fichier vidéo de test : `ftyp | before… | mdat | moov(mvhd, pistes…) |
 * after…`. Par défaut, une piste vidéo dont l'unique échantillon occupe tout
 * `mdat`.
 *
 * @param options - Variantes.
 * @returns Le fichier mis en page (positions `mdat`, `moov`, `mvhd`…).
 */
function videoFile(options: VideoFileOptions = {}): Laid {
  const before = options.before ?? [];
  const payload = options.payload ?? VIDEO_SAMPLE;
  const data = FTYP_BYTES + layout(before).bytes.length + 8;
  const tracks = options.tracks?.(data) ?? [
    track('vide', singleSample(data, payload.length), { label: 'video' }),
  ];
  return layout([
    ftyp(options.brand ?? 'isom'),
    ...before,
    named('mdat', t('mdat', payload)),
    named(
      'moov',
      t('moov', raw(options.header ?? mvhd(), 'mvhd'), ...tracks, ...(options.moovExtra ?? [])),
    ),
    ...(options.after ?? []),
  ]);
}

/**
 * Prépare une vidéo qui doit être acceptée.
 *
 * @param source - Fichier.
 * @returns Les octets préparés.
 */
function prepareOk(source: Uint8Array): Uint8Array {
  const prepared = prepareVideo(source);
  if (!prepared.ok) {
    throw new Error(`Vidéo refusée : ${prepared.reason}`);
  }
  return prepared.bytes;
}

/**
 * Lit 4 caractères à une position.
 *
 * @param bytes - Fichier.
 * @param offset - Position.
 * @returns Le texte.
 */
function typeAt(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + 4));
}

/**
 * Applique à une copie la neutralisation d'une boîte : type `free`, contenu
 * à zéro, champ taille intact.
 *
 * @param expected - Copie attendue.
 * @param placed - Position de la boîte.
 */
function freeAt(expected: Uint8Array, placed: Placed): void {
  expected.set(ascii('free'), placed.start + 4);
  expected.fill(0, placed.start + placed.header, placed.end);
}

/**
 * Applique à une copie la mise à zéro du contenu d'une boîte gardée.
 *
 * @param expected - Copie attendue.
 * @param placed - Position de la boîte.
 */
function zeroContentAt(expected: Uint8Array, placed: Placed): void {
  expected.fill(0, placed.start + placed.header, placed.end);
}

/**
 * Applique à une copie l'effacement des deux dates d'une boîte pleine.
 *
 * @param expected - Copie attendue.
 * @param placed - Position de la boîte.
 * @param dateBytes - 4 (version 0) ou 8 (version 1).
 */
function datesClearedAt(expected: Uint8Array, placed: Placed, dateBytes = 4): void {
  expected.fill(0, placed.start + 12, placed.start + 12 + 2 * dateBytes);
}

/**
 * Applique à une copie l'effacement du nom libre d'un `hdlr`.
 *
 * @param expected - Copie attendue.
 * @param placed - Position de la boîte.
 */
function nameClearedAt(expected: Uint8Array, placed: Placed): void {
  expected.fill(0, Math.min(placed.start + HDLR_NAME_OFFSET, placed.end), placed.end);
}

/**
 * Applique à une copie la réduction d'une entrée de `dref` à « données dans
 * ce fichier » : version 0, drapeaux 0x000001, contenu à zéro, taille et
 * type intacts.
 *
 * @param expected - Copie attendue.
 * @param placed - Position de l'entrée.
 */
function selfContainedAt(expected: Uint8Array, placed: Placed): void {
  expected.set([0, 0, 0, 1], placed.start + 8);
  expected.fill(0, placed.start + 12, placed.end);
}

/**
 * Résultat attendu par défaut : dates de `mvhd` et de la piste `video`
 * effacées, rien d'autre.
 *
 * @param laid - Fichier mis en page.
 * @returns La copie attendue.
 */
function expectedWithDatesCleared(laid: Laid): Uint8Array {
  const expected = laid.bytes.slice();
  datesClearedAt(expected, pos(laid, 'mvhd'));
  datesClearedAt(expected, pos(laid, 'video.tkhd'));
  datesClearedAt(expected, pos(laid, 'video.mdhd'));
  return expected;
}

/**
 * Contenu de `mdat` après préparation.
 *
 * @param laid - Fichier mis en page.
 * @param bytes - Fichier préparé.
 * @param label - Nom de la boîte `mdat`.
 * @returns Les octets du contenu.
 */
function mdatOf(laid: Laid, bytes: Uint8Array, label = 'mdat'): number[] {
  const placed = pos(laid, label);
  return Array.from(bytes.subarray(placed.start + 8, placed.end));
}

// ---------------------------------------------------------------------------
// Reconnaissance du format
// ---------------------------------------------------------------------------

describe('detectVideoFormat', () => {
  it.each(['isom', 'iso2', 'iso6', 'mp41', 'mp42', 'avc1', 'M4V '])(
    'reconnaît un MP4 de marque « %s »',
    (brand) => {
      expect(detectVideoFormat(ftyp(brand))).toBe('mp4');
    },
  );

  it('reconnaît un MOV (marque « qt  »)', () => {
    expect(detectVideoFormat(ftyp('qt  '))).toBe('mov');
  });

  it.each(['heic', 'heix', 'mif1', 'msf1', 'avif', 'iso7', 'ISOM', 'qt\0\0'])(
    'refuse la marque « %s » (image HEIF ou AVIF, ou marque inconnue)',
    (brand) => {
      expect(detectVideoFormat(ftyp(brand))).toBeNull();
    },
  );

  it.each([
    ['sans boîte ftyp en tête', box('moov', mvhd())],
    ['ftyp après une autre boîte', concat(box('free'), ftyp('isom'))],
    ['JPEG', Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])],
    ['11 octets seulement', ftyp('isom').subarray(0, 11)],
    ['vide', new Uint8Array(0)],
  ])('refuse un contenu %s', (_label, bytes) => {
    expect(detectVideoFormat(bytes)).toBeNull();
  });

  it('se contente des premiers octets annoncés par VIDEO_SIGNATURE_BYTES', () => {
    // Arrange : seul le début du fichier est lu par l'interface.
    const head = videoFile({ brand: 'qt  ' }).bytes.subarray(0, VIDEO_SIGNATURE_BYTES);

    // Act + Assert
    expect(detectVideoFormat(head)).toBe('mov');
  });
});

// ---------------------------------------------------------------------------
// Refus : taille, format, durée
// ---------------------------------------------------------------------------

describe('prepareVideo : taille et format', () => {
  /**
   * Vidéo valide de la taille demandée : `ftyp | mdat (complète) | moov`.
   *
   * @param total - Taille du fichier.
   * @returns Le fichier.
   */
  function videoOfSize(total: number): Uint8Array {
    const moov = box('moov', mvhd(), serialize(track('vide', singleSample(28, 16)), 0, {}));
    const mdatSize = total - FTYP_BYTES - moov.length;
    const source = new Uint8Array(total);
    source.set(ftyp('isom'));
    source.set(u32(mdatSize), FTYP_BYTES);
    source.set(ascii('mdat'), FTYP_BYTES + 4);
    source.set(VIDEO_SAMPLE, FTYP_BYTES + 8);
    source.set(moov, FTYP_BYTES + mdatSize);
    return source;
  }

  it('accepte une vidéo de 50 Mio exactement', () => {
    expect(prepareVideo(videoOfSize(MAX_VIDEO_MEDIA_BYTES)).ok).toBe(true);
  });

  it('refuse 50 Mio + 1 octet avant toute lecture (too_large)', () => {
    expect(prepareVideo(videoOfSize(MAX_VIDEO_MEDIA_BYTES + 1))).toEqual({
      ok: false,
      reason: 'too_large',
    });
  });

  it.each([
    ['mp4', 'isom'],
    ['mov', 'qt  '],
  ])('accepte un %s et le signale', (format, brand) => {
    expect(prepareVideo(videoFile({ brand }).bytes)).toMatchObject({ ok: true, format });
  });

  it.each(['heic', 'mif1', 'avif'])('refuse une image de marque « %s »', (brand) => {
    expect(prepareVideo(videoFile({ brand }).bytes)).toEqual({
      ok: false,
      reason: 'unsupported_format',
    });
  });

  it('refuse un fichier sans ftyp', () => {
    expect(prepareVideo(videoFile().bytes.subarray(FTYP_BYTES))).toEqual({
      ok: false,
      reason: 'unsupported_format',
    });
  });

  it('refuse un MP4 fragmenté (moof de premier niveau)', () => {
    const { bytes } = videoFile({ after: [box('moof', box('mfhd'))] });

    expect(prepareVideo(bytes)).toEqual({ ok: false, reason: 'unsupported_format' });
  });

  it('refuse un MP4 fragmenté (mvex sous moov)', () => {
    const { bytes } = videoFile({ moovExtra: [box('mvex', box('trex'))] });

    expect(prepareVideo(bytes)).toEqual({ ok: false, reason: 'unsupported_format' });
  });

  it.each<[string, (data: number) => Part[]]>([
    ['aucune piste', () => []],
    ['une seule piste son', (data) => [track('soun', singleSample(data, 16))]],
    ['une seule piste de métadonnées', (data) => [track('meta', singleSample(data, 16))]],
    ['une piste sans mdia (sans gestionnaire)', () => [box('trak', tkhd())]],
  ])('refuse un fichier sans piste vidéo (%s)', (_label, tracks) => {
    expect(prepareVideo(videoFile({ tracks }).bytes)).toEqual({
      ok: false,
      reason: 'unsupported_format',
    });
  });

  it('propage une erreur inattendue (entrée qui n’est pas un Uint8Array) au lieu de la masquer', () => {
    // Arrange : tableau ordinaire passé par du JavaScript non typé.
    const notBytes = Array.from(videoFile().bytes) as unknown as Uint8Array;

    // Act + Assert : une erreur de programmation n'est pas un fichier « malformé ».
    expect(() => prepareVideo(notBytes)).toThrow(TypeError);
  });
});

describe('prepareVideo : durée', () => {
  it('fixe la durée maximale à 30 secondes', () => {
    expect(MAX_VIDEO_DURATION_SECONDS).toBe(30);
  });

  it('accepte 30 s exactement (mvhd v0) et rend la durée', () => {
    expect(prepareVideo(videoFile({ header: mvhd(600, 18_000) }).bytes)).toMatchObject({
      ok: true,
      durationSeconds: 30,
    });
  });

  it('refuse 30,01 s (mvhd v0)', () => {
    expect(prepareVideo(videoFile({ header: mvhd(600, 18_006) }).bytes)).toEqual({
      ok: false,
      reason: 'too_long',
    });
  });

  it('accepte 30 s exactement et refuse 30,001 s (mvhd v1, durée sur 64 bits)', () => {
    expect(prepareVideo(videoFile({ header: mvhdV1(1_000, 30_000) }).bytes)).toMatchObject({
      ok: true,
      durationSeconds: 30,
    });
    expect(prepareVideo(videoFile({ header: mvhdV1(1_000, 30_001) }).bytes)).toEqual({
      ok: false,
      reason: 'too_long',
    });
  });

  it('refuse une durée v1 démesurée (au-delà de 2^32) comme trop longue', () => {
    expect(prepareVideo(videoFile({ header: mvhdV1(1_000, 2 ** 40) }).bytes)).toEqual({
      ok: false,
      reason: 'too_long',
    });
  });

  it.each([
    ['une échelle de temps nulle', mvhd(0, 6_000)],
    ['une durée nulle', mvhd(600, 0)],
    ['une échelle nulle en v1', mvhdV1(0, 6_000)],
    [
      'une durée v1 au-delà de 2^53',
      fullBox('mvhd', 1, u64(0), u64(0), u32(600), [0x00, 0x20, 0, 0, 0, 0, 0, 0], filler(80)),
    ],
    ['une version de mvhd inconnue', fullBox('mvhd', 2, filler(96))],
  ])('refuse %s comme malformée', (_label, header) => {
    expect(prepareVideo(videoFile({ header }).bytes)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuse un mvhd de 12 octets suivi d’une autre boîte (durée jamais lue au-delà de mvhd)', () => {
    // Arrange : la boîte suivante contient ce qui ressemblerait à une
    // échelle et à une durée.
    const header = fullBox('mvhd', 0, u32(0), u32(0));
    const { bytes } = videoFile({ header, moovExtra: [box('free', u32(1), u32(600))] });

    // Act + Assert
    expect(prepareVideo(bytes)).toEqual({ ok: false, reason: 'malformed' });
  });
});

// ---------------------------------------------------------------------------
// Refus : structure incohérente
// ---------------------------------------------------------------------------

describe('prepareVideo : structure incohérente', () => {
  const valid = (): Uint8Array => videoFile().bytes;

  it.each<[string, () => Uint8Array]>([
    ['sans moov', () => concat(ftyp('isom'), box('mdat', filler(8)))],
    ['avec moov sans mvhd', () => concat(ftyp('isom'), box('moov', box('free')), box('mdat'))],
    ['avec deux moov', () => concat(valid(), box('moov', mvhd()))],
    [
      'dont la taille déclarée du moov déborde du fichier',
      () => concat(ftyp('isom'), u32(10_000), ascii('moov'), mvhd()),
    ],
    [
      'dont une boîte enfant déborde de son moov',
      () =>
        concat(
          ftyp('isom'),
          u32(8 + mvhd().length),
          ascii('moov'),
          u32(500),
          ascii('trak'),
          mvhd().subarray(8),
        ),
    ],
    [
      'qui se termine par une boîte tronquée (moins de 8 octets)',
      () => concat(valid(), [0, 0, 0, 9, 0x66]),
    ],
    ['dont une boîte déclare 7 octets', () => concat(valid(), u32(7), ascii('free'))],
    [
      'dont une boîte 64 bits déclare moins que ses 16 octets d’en-tête',
      () => concat(valid(), u32(1), ascii('free'), u64(15)),
    ],
    [
      'dont une boîte 64 bits déclare plus de 2^53 octets',
      () => concat(valid(), u32(1), ascii('free'), [0x00, 0x20, 0, 0, 0, 0, 0, 0]),
    ],
    [
      'dont la boîte 64 bits est tronquée avant sa taille',
      () => concat(valid(), u32(1), ascii('free'), [0, 0, 0]),
    ],
    [
      'dont le mvhd s’arrête avant l’échelle de temps',
      () => concat(ftyp('isom'), box('moov', fullBox('mvhd', 0, u32(0)))),
    ],
  ])('refuse un fichier %s', (_label, build) => {
    expect(prepareVideo(build())).toEqual({ ok: false, reason: 'malformed' });
  });

  it.each<[string, TrackOptions]>([
    ['dont le tkhd est trop court pour ses deux dates', { tkhd: fullBox('tkhd', 0, u32(0)) }],
    ['dont le tkhd v1 est trop court pour ses deux dates', { tkhd: fullBox('tkhd', 1, u64(0)) }],
    ['dont le mdhd a une version inconnue', { mdhd: fullBox('mdhd', 3, filler(24)) }],
  ])('refuse une piste vidéo %s', (_label, options) => {
    // Arrange : piste vidéo par ailleurs valide.
    const { bytes } = videoFile({
      tracks: (data) => [track('vide', singleSample(data, 16), options)],
    });

    // Act + Assert
    expect(prepareVideo(bytes)).toEqual({ ok: false, reason: 'malformed' });
  });

  it.each<[string, Tree]>([
    [
      'dont le hdlr est tronqué et suivi d’une autre boîte',
      t('trak', tkhd(), t('mdia', fullBox('hdlr', 0), box('minf', box('stbl')))),
    ],
  ])('refuse une piste %s', (_label, trak) => {
    expect(prepareVideo(videoFile({ tracks: () => [trak] }).bytes)).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });

  it('accepte une dernière boîte mdat de taille 0 (jusqu’à la fin du fichier)', () => {
    // Arrange : ftyp | moov | mdat sans taille ; l'échantillon est à la
    // position du contenu de mdat, connue une fois moov assemblé.
    const moovFor = (data: number): Uint8Array =>
      box('moov', mvhd(), serialize(track('vide', singleSample(data, 16)), 0, {}));
    const data = FTYP_BYTES + moovFor(0).length + 8;
    const source = concat(ftyp('isom'), moovFor(data), openEndedBox('mdat', VIDEO_SAMPLE));

    // Act + Assert : échantillon intact.
    expect(Array.from(prepareOk(source).subarray(data))).toEqual(VIDEO_SAMPLE);
  });

  it('accepte un moov de taille 0 en dernière position', () => {
    // Arrange
    const { bytes } = videoFile();
    const moovStart = FTYP_BYTES + 8 + VIDEO_SAMPLE.length;
    const source = bytes.slice();
    source.set(u32(0), moovStart);

    // Act + Assert
    expect(prepareVideo(source).ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Liste d'autorisation des boîtes
// ---------------------------------------------------------------------------

describe('prepareVideo : liste d’autorisation des boîtes (N1, N2)', () => {
  // Arrange commun : métadonnées partout où les fabricants les rangent.
  const laid = videoFile({
    before: [
      raw(box('uuid', filler(16), ascii('<x:xmpmeta>Paris</x:xmpmeta>')), 'rootUuid'),
      raw(box('free', ascii('Ancien logiciel 1.0')), 'free'),
      raw(box('skip', ascii('Pixel 9')), 'skip'),
      raw(box('wide', ascii('wide-old')), 'wide'),
      raw(box('meta', [0, 0, 0, 0], box('ilst', ascii('iPhone 16 Pro'))), 'rootMeta'),
      raw(box('pnot', ascii('apercu-perso')), 'rootPnot'),
    ],
    tracks: (data) => [
      track('vide', singleSample(data, VIDEO_SAMPLE.length), {
        label: 'video',
        trakExtra: [
          raw(box('edts', fullBox('elst', 0, u32(1), u32(6_000), u32(0), u32(0x10000))), 'edts'),
          raw(box('udta', ascii('trak-udta')), 'trakUdta'),
          raw(box('meta', ascii('trak-meta')), 'trakMeta'),
          raw(box('uuid', filler(16), ascii('trak-uuid')), 'trakUuid'),
        ],
        hdlr: hdlr('vide', 'GoPro AVC encoder'),
        mdiaExtra: [raw(box('udta', ascii('mdia-udta')), 'mdiaUdta')],
        minfExtra: [
          t(
            'dinf',
            t(
              'dref',
              [0, 0, 0, 0],
              u32(1),
              raw(fullBox('url ', 0, ascii('/Users/thibaut/Films/vacances.mov'), [0]), 'urlEntry'),
            ),
          ),
          raw(hdlr('alis', 'Apple Alias Data Handler'), 'minfHdlr'),
          raw(box('udta', ascii('minf-udta')), 'minfUdta'),
        ],
      }),
    ],
    moovExtra: [
      raw(largeBox('udta', box('©xyz', ascii('+48.8566+002.3522/'))), 'location', 16),
      raw(box('meta', [0, 0, 0, 0], box('keys', ascii('com.apple.quicktime.make'))), 'moovMeta'),
      raw(box('uuid', filler(16), ascii('logiciel')), 'moovUuid'),
      raw(box('abcd', ascii('boite-inconnue')), 'moovUnknown'),
    ],
  });
  const source = laid.bytes;

  it('neutralise tout ce qui n’est pas autorisé, efface les dates, et ne touche à rien d’autre', () => {
    // Arrange : résultat attendu construit boîte par boîte.
    const expected = expectedWithDatesCleared(laid);
    for (const label of [
      'rootUuid',
      'rootMeta',
      'rootPnot',
      'trakUdta',
      'trakMeta',
      'trakUuid',
      'mdiaUdta',
      'minfUdta',
      'location',
      'moovMeta',
      'moovUuid',
      'moovUnknown',
    ]) {
      freeAt(expected, pos(laid, label));
    }
    for (const label of ['free', 'skip', 'wide']) {
      zeroContentAt(expected, pos(laid, label));
    }
    nameClearedAt(expected, pos(laid, 'video.hdlr'));
    nameClearedAt(expected, pos(laid, 'minfHdlr'));
    selfContainedAt(expected, pos(laid, 'urlEntry'));

    // Act
    const bytes = prepareOk(source);

    // Assert : même taille, octet pour octet (edts, stbl, vmhd et
    // l'échantillon vidéo intacts).
    expect(bytes).toHaveLength(source.length);
    expect(bytes).toEqual(expected);
  });

  it('garde le type des boîtes de remplissage (free, skip, wide) et le champ taille 64 bits', () => {
    // Act
    const bytes = prepareOk(source);

    // Assert
    expect(typeAt(bytes, pos(laid, 'skip').start + 4)).toBe('skip');
    expect(typeAt(bytes, pos(laid, 'wide').start + 4)).toBe('wide');
    const location = pos(laid, 'location');
    expect(Array.from(bytes.subarray(location.start, location.start + 4))).toEqual(u32(1));
    expect(Array.from(bytes.subarray(location.start + 8, location.start + 16))).toEqual(
      u64(location.end - location.start),
    );
  });

  it('ne laisse aucune trace du lieu, de l’appareil ni du logiciel', () => {
    // Act
    const text = String.fromCharCode(...prepareOk(source));

    // Assert
    for (const secret of [
      '+48.8566',
      'Paris',
      'iPhone',
      'Pixel',
      'Ancien logiciel',
      'logiciel',
      'apercu-perso',
      'com.apple',
      'boite-inconnue',
      'GoPro',
      'Apple Alias',
      '/Users',
      'vacances',
      '©xyz',
      'udta',
      'uuid',
      'meta',
    ]) {
      expect(text).not.toContain(secret);
    }
  });

  it('ne modifie jamais le tampon reçu', () => {
    // Arrange
    const copy = source.slice();

    // Act
    const bytes = prepareOk(source);

    // Assert
    expect(source).toEqual(copy);
    expect(bytes.buffer).not.toBe(source.buffer);
  });

  it('efface les deux dates de 64 bits d’un mvhd v1 sans toucher à l’échelle ni à la durée', () => {
    // Arrange
    const v1 = videoFile({ header: mvhdV1(1_000, 12_000) });
    const expected = v1.bytes.slice();
    datesClearedAt(expected, pos(v1, 'mvhd'), 8);
    datesClearedAt(expected, pos(v1, 'video.tkhd'));
    datesClearedAt(expected, pos(v1, 'video.mdhd'));

    // Act + Assert
    expect(prepareOk(v1.bytes)).toEqual(expected);
  });
});

// ---------------------------------------------------------------------------
// Pistes et contenu de mdat
// ---------------------------------------------------------------------------

describe('prepareVideo : pistes gardées et mdat', () => {
  it.each(['meta', 'tmcd', 'text', 'camm', 'sbtl', 'mebx'])(
    'neutralise une piste %s entière et efface ses échantillons, sans toucher ceux de la vidéo',
    (handler) => {
      // Arrange : vidéo A (6), autre piste (4), vidéo B (4), entrelacés.
      const payload = [...filler(6, 0x11), 0x21, 0x22, 0x23, 0x24, ...filler(4, 0x12)];
      const laid = videoFile({
        payload,
        tracks: (data) => [
          track(
            'vide',
            { chunkOffsets: [data, data + 10], stsc: [[1, 1]], sampleCount: 2, sizes: [6, 4] },
            { label: 'video' },
          ),
          track(handler, singleSample(data + 6, 4), { label: 'other' }),
        ],
      });

      // Act
      const bytes = prepareOk(laid.bytes);

      // Assert
      expect(mdatOf(laid, bytes)).toEqual([...filler(6, 0x11), 0, 0, 0, 0, ...filler(4, 0x12)]);
      const other = pos(laid, 'other');
      expect(typeAt(bytes, other.start + 4)).toBe('free');
      expect(bytes.subarray(other.start + 8, other.end).every((byte) => byte === 0)).toBe(true);
      expect(typeAt(bytes, pos(laid, 'video').start + 4)).toBe('trak');
    },
  );

  it('garde une piste son, ses échantillons, et efface ses dates', () => {
    // Arrange
    const payload = [...filler(8, 0x11), ...filler(4, 0x55)];
    const laid = videoFile({
      payload,
      tracks: (data) => [
        track('vide', singleSample(data, 8), { label: 'video' }),
        track('soun', singleSample(data + 8, 4), { label: 'sound' }),
      ],
    });
    const expected = expectedWithDatesCleared(laid);
    datesClearedAt(expected, pos(laid, 'sound.tkhd'));
    datesClearedAt(expected, pos(laid, 'sound.mdhd'));

    // Act + Assert
    expect(prepareOk(laid.bytes)).toEqual(expected);
  });

  it.each<[string, (data: number) => Tree]>([
    ['sans stbl', () => named('bad', t('trak', t('mdia', hdlr('meta'), t('minf'))))],
    [
      'dont l’échantillon sort du fichier',
      (data) => track('meta', singleSample(data, 1_000_000), { label: 'bad' }),
    ],
    [
      'dont le premier morceau vaut 0',
      (data) => track('meta', { ...singleSample(data, 2), stsc: [[0, 1]] }, { label: 'bad' }),
    ],
    [
      'dont le tkhd est trop court',
      () => named('bad', t('trak', fullBox('tkhd', 0), t('mdia', hdlr('meta')))),
    ],
  ])('accepte et neutralise une piste de métadonnées mal formée (%s)', (_label, bad) => {
    // Arrange
    const laid = videoFile({
      tracks: (data) => [track('vide', singleSample(data, 16), { label: 'video' }), bad(data)],
    });
    const expected = expectedWithDatesCleared(laid);
    freeAt(expected, pos(laid, 'bad'));

    // Act + Assert
    expect(prepareOk(laid.bytes)).toEqual(expected);
  });

  it('met à zéro les octets orphelins de mdat, avant, entre et après les échantillons', () => {
    // Arrange : 2 orphelins | vidéo 4 | 3 orphelins | vidéo 4 | 2 orphelins.
    const payload = [
      0x99,
      0x99,
      ...filler(4, 0x11),
      0x98,
      0x98,
      0x98,
      ...filler(4, 0x12),
      0x97,
      0x97,
    ];
    const laid = videoFile({
      payload,
      tracks: (data) => [
        track(
          'vide',
          { chunkOffsets: [data + 2, data + 9], stsc: [[1, 1]], sampleCount: 2, sizes: [4, 4] },
          { label: 'video' },
        ),
      ],
    });

    // Act + Assert
    expect(mdatOf(laid, prepareOk(laid.bytes))).toEqual([
      0,
      0,
      ...filler(4, 0x11),
      0,
      0,
      0,
      ...filler(4, 0x12),
      0,
      0,
    ]);
  });

  it('suit un stsc à plusieurs entrées et des tailles individuelles', () => {
    // Arrange : morceau 1 = 2 échantillons (2 + 3), morceau 2 = 2 (1 + 4),
    // morceau 3 = 1 (2), avec des orphelins entre les morceaux.
    const payload = [
      ...filler(5, 0x41),
      ...filler(4, 0x99),
      ...filler(5, 0x42),
      ...filler(2, 0x99),
      ...filler(2, 0x43),
      ...filler(3, 0x99),
    ];
    const laid = videoFile({
      payload,
      tracks: (data) => [
        track(
          'vide',
          {
            chunkOffsets: [data, data + 9, data + 16],
            stsc: [
              [1, 2],
              [3, 1],
            ],
            sampleCount: 5,
            sizes: [2, 3, 1, 4, 2],
          },
          { label: 'video' },
        ),
      ],
    });

    // Act + Assert
    expect(mdatOf(laid, prepareOk(laid.bytes))).toEqual([
      ...filler(5, 0x41),
      0,
      0,
      0,
      0,
      ...filler(5, 0x42),
      0,
      0,
      ...filler(2, 0x43),
      0,
      0,
      0,
    ]);
  });

  it.each([
    ['stco', false],
    ['co64', true],
  ])('suit une taille commune (stsz) avec des positions en %s', (_label, co64) => {
    // Arrange : 2 morceaux de 2 échantillons de 3 octets, 2 orphelins entre.
    const payload = [...filler(6, 0x51), 0x99, 0x99, ...filler(6, 0x52)];
    const laid = videoFile({
      payload,
      tracks: (data) => [
        track(
          'vide',
          { chunkOffsets: [data, data + 8], co64, stsc: [[1, 2]], commonSize: 3, sampleCount: 4 },
          { label: 'video' },
        ),
      ],
    });

    // Act + Assert
    expect(mdatOf(laid, prepareOk(laid.bytes))).toEqual([
      ...filler(6, 0x51),
      0,
      0,
      ...filler(6, 0x52),
    ]);
  });

  it('ignore un morceau vide (0 échantillon) sans rien effacer de plus', () => {
    // Arrange : le morceau 1 n'a aucun échantillon, le morceau 2 en a un.
    const laid = videoFile({
      tracks: (data) => [
        track(
          'vide',
          {
            chunkOffsets: [data, data],
            stsc: [
              [1, 0],
              [2, 1],
            ],
            sampleCount: 1,
            sizes: [16],
          },
          { label: 'video' },
        ),
      ],
    });

    // Act + Assert
    expect(mdatOf(laid, prepareOk(laid.bytes))).toEqual(VIDEO_SAMPLE);
  });

  it('garde les échantillons de pistes déclarées dans le désordre, même chevauchants', () => {
    // Arrange : son (déclaré en premier) après la vidéo, et chevauchant ses
    // 2 derniers octets ; 2 orphelins à la fin.
    const payload = [...filler(6, 0x11), 0x55, 0x55, 0x99, 0x99];
    const laid = videoFile({
      payload,
      tracks: (data) => [
        track('soun', singleSample(data + 4, 4), { label: 'sound' }),
        track('vide', singleSample(data, 6), { label: 'video' }),
      ],
    });

    // Act + Assert
    expect(mdatOf(laid, prepareOk(laid.bytes))).toEqual([...filler(6, 0x11), 0x55, 0x55, 0, 0]);
  });

  it('traite chaque mdat : chacun garde ses seuls échantillons', () => {
    // Arrange : un premier mdat avant le principal ; la vidéo a un
    // échantillon dans chacun, et chaque mdat a un octet orphelin.
    const first = [0x22, 0x22, 0x22, 0x98];
    const laid = videoFile({
      before: [named('mdat0', t('mdat', first))],
      payload: [...filler(4, 0x11), 0x99, 0x99],
      tracks: (data) => [
        track(
          'vide',
          {
            chunkOffsets: [data - first.length - 8, data],
            stsc: [[1, 1]],
            sampleCount: 2,
            sizes: [3, 4],
          },
          { label: 'video' },
        ),
      ],
    });

    // Act
    const bytes = prepareOk(laid.bytes);

    // Assert
    expect(mdatOf(laid, bytes, 'mdat0')).toEqual([0x22, 0x22, 0x22, 0]);
    expect(mdatOf(laid, bytes)).toEqual([...filler(4, 0x11), 0, 0]);
  });
});

// ---------------------------------------------------------------------------
// N3 : tables d'une piste gardée
// ---------------------------------------------------------------------------

describe('prepareVideo : tables d’échantillons d’une piste gardée (N3)', () => {
  /**
   * Fichier dont la piste vidéo a la table donnée.
   *
   * @param table - Table ou `stbl` assemblée, selon la position des données.
   * @returns Le fichier.
   */
  function withVideoTable(
    table: (data: number) => SampleTable | Uint8Array | undefined,
  ): Uint8Array {
    return videoFile({ tracks: (data) => [track('vide', table(data))] }).bytes;
  }

  /**
   * `stbl` faite des tables données, suivie d'une boîte `free` : une lecture
   * qui sortirait d'une table lirait cette boîte au lieu d'échouer.
   *
   * @param tables - Tables, dans l'ordre.
   * @returns La boîte `stbl`.
   */
  function stblFollowed(...tables: Uint8Array[]): Uint8Array {
    return box('stbl', ...tables, box('free', u32(1), u32(1), u32(1), u32(1)));
  }

  const stscOne = fullBox('stsc', 0, u32(1), u32(1), u32(1), u32(1));
  const stszOne = (size: number): Uint8Array => fullBox('stsz', 0, u32(0), u32(1), u32(size));

  it.each<[string, (data: number) => SampleTable | Uint8Array | undefined]>([
    ['avec une stbl vide', () => undefined],
    ['sans table de positions', () => box('stbl', stscOne, stszOne(16))],
    ['sans stsc', (data) => box('stbl', fullBox('stco', 0, u32(1), u32(data)), stszOne(16))],
    ['sans stsz', (data) => box('stbl', fullBox('stco', 0, u32(1), u32(data)), stscOne)],
    ['dont l’échantillon sort du fichier', (data) => singleSample(data, 1_000_000)],
    ['dont le premier morceau vaut 0', (data) => ({ ...singleSample(data, 16), stsc: [[0, 1]] })],
    [
      'dont les entrées stsc reculent',
      (data) => ({
        chunkOffsets: [data, data + 8],
        stsc: [
          [2, 1],
          [1, 1],
        ],
        sampleCount: 2,
        sizes: [8, 8],
      }),
    ],
    [
      'dont stsc désigne un morceau inexistant',
      (data) => ({
        chunkOffsets: [data],
        stsc: [
          [1, 1],
          [3, 1],
        ],
        sampleCount: 2,
        sizes: [8, 8],
      }),
    ],
    [
      'dont le premier morceau de stsc vaut le nombre de morceaux + 1 (échantillon non situé)',
      (data) => ({ ...singleSample(data, 16), stsc: [[2, 1]] }),
    ],
    [
      'dont le nombre d’échantillons de stsz n’est jamais atteint',
      (data) => ({ ...singleSample(data, 8), sampleCount: 2, sizes: [8, 8] }),
    ],
    [
      'dont stsz annonce plus d’échantillons de taille commune que le fichier n’a d’octets',
      (data) => ({
        chunkOffsets: [data],
        stsc: [[1, 0xffffffff]],
        commonSize: 1,
        sampleCount: 0xffffffff,
      }),
    ],
    [
      'dont stsz annonce 2^32 − 1 tailles individuelles sans les contenir',
      (data) => ({
        chunkOffsets: [data],
        stsc: [[1, 0xffffffff]],
        sampleCount: 0xffffffff,
        sizes: [1],
      }),
    ],
    [
      'dont stco annonce 2 positions et n’en contient qu’une, suivie d’une boîte',
      (data) => stblFollowed(fullBox('stco', 0, u32(2), u32(data)), stscOne, stszOne(16)),
    ],
    [
      'dont co64 annonce 2 positions et n’en contient qu’une, suivie d’une boîte',
      (data) => stblFollowed(fullBox('co64', 0, u32(2), u64(data)), stscOne, stszOne(16)),
    ],
    [
      'dont stsz annonce 2 tailles et n’en contient qu’une, suivie d’une boîte',
      (data) =>
        stblFollowed(
          fullBox('stco', 0, u32(1), u32(data)),
          fullBox('stsc', 0, u32(1), u32(1), u32(2), u32(1)),
          fullBox('stsz', 0, u32(0), u32(2), u32(8)),
        ),
    ],
    [
      'dont stsc annonce 2 entrées et n’en contient qu’une, suivie d’une boîte',
      (data) =>
        stblFollowed(
          fullBox('stco', 0, u32(1), u32(data)),
          stszOne(16),
          fullBox('stsc', 0, u32(2), u32(1), u32(1), u32(1)),
        ),
    ],
  ])('refuse une piste vidéo %s', (_label, table) => {
    expect(prepareVideo(withVideoTable(table))).toEqual({ ok: false, reason: 'malformed' });
  });

  it.each<[string, Tree]>([
    ['sans minf', t('trak', tkhd(), t('mdia', mdhd(), hdlr('vide')))],
    ['dont le minf n’a pas de stbl', t('trak', tkhd(), t('mdia', mdhd(), hdlr('vide'), t('minf')))],
  ])('refuse une piste vidéo %s', (_label, trak) => {
    expect(prepareVideo(videoFile({ tracks: () => [trak] }).bytes)).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });
});

describe('prepareVideo : budget de travail commun à toutes les pistes (2e relecture, N2)', () => {
  /** Échantillons d'un octet : chaque piste en annonce autant que mdat a d'octets. */
  const PAYLOAD = filler(4_000, 0x11);

  /**
   * Fichier de `count` pistes vidéo valides, chacune décrivant `samples`
   * échantillons d'un octet en un seul morceau au début de mdat.
   *
   * @param count - Nombre de pistes.
   * @param samples - Échantillons par piste.
   * @returns Le fichier.
   */
  function tracksOf(count: number, samples: number): Uint8Array {
    return videoFile({
      payload: PAYLOAD,
      tracks: (data) =>
        Array.from({ length: count }, (_v, index) =>
          track(
            'vide',
            { chunkOffsets: [data], stsc: [[1, samples]], commonSize: 1, sampleCount: samples },
            { label: `video${String(index)}` },
          ),
        ),
    }).bytes;
  }

  it('accepte une seule piste qui annonce autant d’échantillons que mdat a d’octets (contrôle par piste)', () => {
    // Arrange : 4 000 échantillons pour un fichier d'environ 4,4 Ko.
    const source = tracksOf(1, PAYLOAD.length);

    // Act + Assert
    expect(PAYLOAD.length).toBeLessThanOrEqual(source.length);
    expect(prepareVideo(source).ok).toBe(true);
  });

  it('refuse plusieurs pistes dont chacune passe seule, mais dont la somme dépasse la taille du fichier', () => {
    // Arrange : 3 × 4 000 échantillons annoncés pour un fichier bien plus petit.
    const source = tracksOf(3, PAYLOAD.length);

    // Act + Assert
    expect(3 * PAYLOAD.length).toBeGreaterThan(source.length);
    expect(prepareVideo(source)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('accepte plusieurs pistes valides qui restent ensemble sous le budget, échantillons intacts', () => {
    // Arrange : 3 × 1 000 échantillons, sous la taille du fichier.
    const source = tracksOf(3, 1_000);

    // Act
    const bytes = prepareOk(source);

    // Assert : les 1 000 premiers octets de mdat sont des échantillons gardés.
    expect(Array.from(bytes.subarray(FTYP_BYTES + 8, FTYP_BYTES + 8 + 1_000))).toEqual(
      PAYLOAD.slice(0, 1_000),
    );
    expect(bytes).toHaveLength(source.length);
  });
});

// ---------------------------------------------------------------------------
// Nom des gestionnaires et références de données
// ---------------------------------------------------------------------------

describe('prepareVideo : nom des gestionnaires (hdlr)', () => {
  it('efface le nom libre « GoPro AVC encoder » des hdlr de mdia et de minf, sans rien changer d’autre', () => {
    // Arrange
    const laid = videoFile({
      tracks: (data) => [
        track('vide', singleSample(data, VIDEO_SAMPLE.length), {
          label: 'video',
          hdlr: hdlr('vide', 'GoPro AVC encoder'),
          minfExtra: [raw(hdlr('alis', 'GoPro AVC encoder'), 'minfHdlr')],
        }),
      ],
    });
    const expected = expectedWithDatesCleared(laid);
    nameClearedAt(expected, pos(laid, 'video.hdlr'));
    nameClearedAt(expected, pos(laid, 'minfHdlr'));

    // Act
    const bytes = prepareOk(laid.bytes);

    // Assert : type `vide` gardé, nom effacé, échantillon et taille intacts.
    expect(bytes).toEqual(expected);
    expect(typeAt(bytes, pos(laid, 'video.hdlr').start + 16)).toBe('vide');
    expect(String.fromCharCode(...bytes)).not.toContain('GoPro');
  });

  it.each([
    ['sans nom (24 octets de contenu)', fullBox('hdlr', 0, u32(0), ascii('vide'), filler(12))],
    ['réduit à son type (12 octets de contenu)', fullBox('hdlr', 0, u32(0), ascii('vide'))],
  ])('accepte un hdlr court %s, sans le modifier', (_label, shortHdlr) => {
    // Arrange
    const laid = videoFile({
      tracks: (data) => [
        track('vide', singleSample(data, VIDEO_SAMPLE.length), { label: 'video', hdlr: shortHdlr }),
      ],
    });

    // Act + Assert
    expect(prepareOk(laid.bytes)).toEqual(expectedWithDatesCleared(laid));
  });
});

describe('prepareVideo : références de données (dinf/dref)', () => {
  /**
   * Fichier vidéo dont `minf` contient le `dinf` donné.
   *
   * @param dinf - Boîte `dinf`.
   * @returns Le fichier mis en page.
   */
  function withDinf(dinf: Part): Laid {
    return videoFile({
      tracks: (data) => [
        track('vide', singleSample(data, VIDEO_SAMPLE.length), {
          label: 'video',
          minfExtra: [dinf],
        }),
      ],
    });
  }

  /**
   * Boîte `dref` d'après ses entrées.
   *
   * @param entries - Entrées (boîtes de l'arbre).
   * @returns La boîte.
   */
  function dref(...entries: Part[]): Tree {
    return t('dref', [0, 0, 0, 0], u32(entries.length), ...entries);
  }

  it('réduit une entrée url portant un chemin (drapeau 0) à « données dans ce fichier »', () => {
    // Arrange
    const laid = withDinf(
      t(
        'dinf',
        dref(raw(fullBox('url ', 0, ascii('file:///Users/thibaut/Films/a.mov'), [0]), 'entry')),
      ),
    );
    const expected = expectedWithDatesCleared(laid);
    selfContainedAt(expected, pos(laid, 'entry'));

    // Act
    const bytes = prepareOk(laid.bytes);

    // Assert : taille et type de l'entrée gardés, drapeau 1, chemin effacé.
    expect(bytes).toEqual(expected);
    const entry = pos(laid, 'entry');
    expect(typeAt(bytes, entry.start + 4)).toBe('url ');
    expect(Array.from(bytes.subarray(entry.start + 8, entry.start + 12))).toEqual([0, 0, 0, 1]);
    expect(String.fromCharCode(...bytes)).not.toContain('thibaut');
  });

  it('réduit une entrée alis (alias QuickTime : volume, dossier, utilisateur)', () => {
    // Arrange
    const alias = fullBox(
      'alis',
      0,
      ascii('Macintosh HD'),
      [0],
      ascii('/Users/thibaut/Desktop'),
      [0],
    );
    const laid = withDinf(t('dinf', dref(raw(alias, 'entry'))));
    const expected = expectedWithDatesCleared(laid);
    selfContainedAt(expected, pos(laid, 'entry'));

    // Act + Assert
    expect(prepareOk(laid.bytes)).toEqual(expected);
  });

  it('réduit chacune de plusieurs entrées (url, urn, alis), déjà autonome comprise', () => {
    // Arrange
    const laid = withDinf(
      t(
        'dinf',
        dref(
          raw(fullBox('url ', 0, ascii('https://exemple.test/x.mov'), [0]), 'url'),
          raw(fullBox('urn ', 0, ascii('urn:camera:serial:123'), [0], ascii('lieu'), [0]), 'urn'),
          raw(fullBox('alis', 0, ascii('Volume'), [0]), 'alis'),
          raw(box('url ', [0, 0, 0, 1]), 'selfContained'),
        ),
      ),
    );
    const expected = expectedWithDatesCleared(laid);
    for (const label of ['url', 'urn', 'alis', 'selfContained']) {
      selfContainedAt(expected, pos(laid, label));
    }

    // Act
    const bytes = prepareOk(laid.bytes);

    // Assert
    expect(bytes).toEqual(expected);
    expect(bytes).toHaveLength(laid.bytes.length);
  });

  it('neutralise une boîte étrangère rangée dans dinf, et garde la dref', () => {
    // Arrange
    const laid = withDinf(
      t(
        'dinf',
        raw(box('abcd', ascii('numero-de-serie')), 'foreign'),
        dref(raw(box('url ', [0, 0, 0, 1]), 'entry')),
      ),
    );
    const expected = expectedWithDatesCleared(laid);
    freeAt(expected, pos(laid, 'foreign'));

    // Act + Assert
    expect(prepareOk(laid.bytes)).toEqual(expected);
  });

  it.each<[string, Part]>([
    ['une dref de moins de 8 octets de contenu', t('dinf', fullBox('dref', 0))],
    ['une entrée de moins de 4 octets de contenu', t('dinf', dref(box('url ', [0, 0])))],
    ['une entrée sans contenu', t('dinf', dref(box('url ')))],
  ])('refuse %s (malformed)', (_label, dinf) => {
    expect(prepareVideo(withDinf(dinf).bytes)).toEqual({ ok: false, reason: 'malformed' });
  });
});
