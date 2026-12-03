/**
 * Préparation d'une vidéo courte avant chiffrement (ADR 0037, D2) :
 * reconnaissance du format réel (MP4 ou MOV), durée, et neutralisation des
 * métadonnées, sans réencodage.
 *
 * Structure d'un fichier MP4/MOV (ISO/IEC 14496-12, QuickTime) : une suite
 * de « boîtes » : taille sur 4 octets (gros-boutiste), type sur 4 caractères,
 * puis le contenu. Une taille 1 annonce une taille sur 8 octets juste après
 * le type ; une taille 0 signifie « jusqu'à la fin du fichier ». Certaines
 * boîtes (`moov`, `trak`, `mdia`…) contiennent d'autres boîtes.
 *
 * Liste d'AUTORISATION, pas de refus (relecture de sécurité vidéos, N1 et
 * N2) : règle 1, lieu, appareil, logiciel et dates sont des données privées,
 * et chaque fabricant les range ailleurs (`udta/©xyz`, `moov/meta` d'Apple,
 * pistes `mebx`, `camm` des caméras 360, sous-titres GPS des drones, timecode
 * `tmcd` qui date le tournage, XMP en `uuid`…). Seul ce qui sert à lire la
 * vidéo est gardé :
 * - à la racine : `ftyp`, `moov`, `mdat` ; le contenu des boîtes de
 *   remplissage (`free`, `skip`, `wide`) est mis à zéro ; toute autre boîte
 *   est neutralisée ;
 * - sous `moov`, `trak`, `mdia` et `minf` : les seules boîtes nécessaires à
 *   la lecture (`KEPT_CHILDREN`) ; toute autre est neutralisée ;
 * - les seules pistes vidéo (`vide`) et son (`soun`) ; toute autre piste est
 *   neutralisée ;
 * - dans `mdat`, les seuls octets des échantillons des pistes gardées : tout
 *   le reste (échantillons des pistes retirées, données Exif ou XMP
 *   désignées par une `meta`, octets orphelins) est mis à zéro ;
 * - les dates de création et de modification de `mvhd`, `tkhd` et `mdhd`
 *   sont mises à zéro ; le nom libre des `hdlr` (marque de l'appareil) aussi ;
 * - les références de données (`dinf/dref`), qui peuvent porter un chemin
 *   ou une adresse, sont réduites à « données dans ce fichier ».
 *
 * Pourquoi renommer en `free` plutôt que supprimer : une boîte `free` de même
 * taille est ignorée par tous les lecteurs, et les positions des
 * échantillons (`stco`, `co64`) restent exactes ; supprimer obligerait à
 * réécrire ces tables. Le contenu des boîtes renommées est mis à zéro.
 *
 * Fonctions pures, sans API de plateforme : le web les utilise aujourd'hui,
 * le mobile les réutilisera. La structure est toujours lue dans le fichier
 * d'origine, les modifications écrites dans une copie. Toute lecture est
 * bornée par la boîte lue, et le travail par la taille du fichier, pour
 * toutes les pistes ensemble (`WorkBudget`) : un fichier falsifié est refusé
 * (`malformed`), jamais lu hors limites, et ne peut pas faire tourner
 * l'onglet sans fin (N3, et N2 de la 2e passe de la relecture).
 */
import { MAX_VIDEO_MEDIA_BYTES } from '../items/schemas';

/** Formats de vidéo acceptés (ADR 0037). */
export type VideoFormat = 'mp4' | 'mov';

/** Durée maximale d'une vidéo, en secondes (ADR 0037). */
export const MAX_VIDEO_DURATION_SECONDS = 30;

/** Nombre d'octets à lire au début du fichier pour reconnaître son format. */
export const VIDEO_SIGNATURE_BYTES = 64;

/** Raisons d'un refus, en liste fermée (messages choisis par l'interface). */
export type VideoRejection =
  /** Ni MP4 ni MOV, ou variante non prise en charge (fragmentée…). */
  | 'unsupported_format'
  /**
   * Plus de 50 Mio (`MAX_VIDEO_MEDIA_BYTES`) : sans réencodage, c'est aussi
   * le plafond chiffré de `@lueur/crypto`.
   */
  | 'too_large'
  /** Plus de 30 secondes. */
  | 'too_long'
  /** Structure incohérente ou tronquée. */
  | 'malformed';

/** Résultat de `prepareVideo`. */
export type PreparedVideo =
  | {
      readonly ok: true;
      /** Format reconnu. */
      readonly format: VideoFormat;
      /** Durée annoncée par `mvhd`, en secondes. */
      readonly durationSeconds: number;
      /** Copie du fichier, métadonnées neutralisées, de même taille. */
      readonly bytes: Uint8Array;
    }
  | { readonly ok: false; readonly reason: VideoRejection };

/** Marque principale d'un fichier QuickTime (MOV). */
const MOV_BRAND = 'qt  ';

/**
 * Marques principales d'un MP4 vidéo : ISO de base (`isom`, `iso2`…`iso6`),
 * MP4 v1 et v2, H.264 (`avc1`) et iTunes (`M4V `). Les marques d'images HEIF
 * ou AVIF (`heic`, `mif1`, `avif`…) ne sont pas des vidéos acceptées.
 */
const MP4_BRANDS = new Set([
  'isom',
  'iso2',
  'iso3',
  'iso4',
  'iso5',
  'iso6',
  'mp41',
  'mp42',
  'avc1',
  'M4V ',
]);

/** Boîtes gardées à la racine ; toute autre y est neutralisée. */
const ROOT_KEPT = new Set(['ftyp', 'moov', 'mdat', 'free', 'skip', 'wide']);

/** Boîtes de remplissage : gardées, mais leur contenu est mis à zéro. */
const PADDING_BOXES = new Set(['free', 'skip', 'wide']);

/**
 * Enfants gardés de chaque conteneur parcouru, les seuls utiles à la
 * lecture : en-têtes (`mvhd`, `tkhd`, `mdhd`, `vmhd`, `smhd`), pistes,
 * listes de montage (`edts`), références et ouverture d'image (`tref`,
 * `tapt`), gestionnaire (`hdlr`), langue (`elng`), références de données
 * (`dinf`) et tables d'échantillons (`stbl`, gardée telle quelle : elle ne
 * porte ni lieu ni identité). Tout autre enfant est neutralisé.
 */
const KEPT_CHILDREN: Readonly<Record<string, ReadonlySet<string>>> = {
  moov: new Set(['mvhd', 'trak']),
  trak: new Set(['tkhd', 'edts', 'tref', 'tapt', 'mdia']),
  mdia: new Set(['mdhd', 'hdlr', 'elng', 'minf']),
  minf: new Set(['vmhd', 'smhd', 'hdlr', 'dinf', 'stbl']),
};

/** Gestionnaires des pistes gardées : vidéo et son. */
const KEPT_HANDLERS = new Set(['vide', 'soun']);

/** Boîtes dont les dates de création et de modification sont effacées. */
const TIMESTAMP_BOXES = new Set(['mvhd', 'tkhd', 'mdhd']);

/** Erreur interne : structure incohérente. */
class MalformedVideoError extends Error {}

/** Boîte lue : position du contenu et fin, dans le tampon. */
interface Box {
  /** Type sur 4 caractères. */
  readonly type: string;
  /** Début de la boîte (champ taille). */
  readonly start: number;
  /** Début du contenu, après l'en-tête. */
  readonly contentStart: number;
  /** Fin de la boîte (exclue). */
  readonly end: number;
}

/**
 * Lit un entier non signé de 32 bits, gros-boutiste.
 *
 * @param bytes - Tampon.
 * @param offset - Position.
 * @returns La valeur.
 * @throws {MalformedVideoError} si les octets manquent.
 */
function readU32(bytes: Uint8Array, offset: number): number {
  if (offset < 0 || offset + 4 > bytes.length) {
    throw new MalformedVideoError();
  }
  // Multiplications plutôt que décalages : `<<` produirait un entier signé.
  return (
    (bytes[offset] ?? 0) * 0x1000000 +
    (bytes[offset + 1] ?? 0) * 0x10000 +
    (bytes[offset + 2] ?? 0) * 0x100 +
    (bytes[offset + 3] ?? 0)
  );
}

/**
 * Lit un entier non signé de 64 bits, gros-boutiste, s'il tient exactement
 * dans un `number` (2^53 − 1) ; sinon le fichier est refusé.
 *
 * @param bytes - Tampon.
 * @param offset - Position.
 * @returns La valeur.
 * @throws {MalformedVideoError} si les octets manquent ou si la valeur dépasse 2^53 − 1.
 */
function readU64(bytes: Uint8Array, offset: number): number {
  const high = readU32(bytes, offset);
  const low = readU32(bytes, offset + 4);
  if (high > 0x1fffff) {
    throw new MalformedVideoError();
  }
  return high * 0x100000000 + low;
}

/**
 * Lit 4 caractères ASCII.
 *
 * @param bytes - Tampon.
 * @param offset - Position.
 * @returns Le texte.
 * @throws {MalformedVideoError} si les octets manquent.
 */
function readType(bytes: Uint8Array, offset: number): string {
  if (offset < 0 || offset + 4 > bytes.length) {
    throw new MalformedVideoError();
  }
  return String.fromCharCode(
    bytes[offset] ?? 0,
    bytes[offset + 1] ?? 0,
    bytes[offset + 2] ?? 0,
    bytes[offset + 3] ?? 0,
  );
}

/**
 * Lit les boîtes consécutives d'une zone du tampon.
 *
 * @param bytes - Tampon.
 * @param start - Début de la zone.
 * @param end - Fin de la zone (exclue).
 * @returns Les boîtes, dans l'ordre.
 * @throws {MalformedVideoError} si une taille déborde de la zone ou est trop petite.
 */
function readBoxes(bytes: Uint8Array, start: number, end: number): Box[] {
  const boxes: Box[] = [];
  let offset = start;
  while (offset < end) {
    if (end - offset < 8) {
      throw new MalformedVideoError();
    }
    const size32 = readU32(bytes, offset);
    const type = readType(bytes, offset + 4);
    let headerSize = 8;
    let size: number;
    if (size32 === 1) {
      // Taille sur 8 octets, juste après le type.
      size = readU64(bytes, offset + 8);
      headerSize = 16;
    } else if (size32 === 0) {
      // « Jusqu'à la fin » : seulement permis pour la dernière boîte.
      size = end - offset;
    } else {
      size = size32;
    }
    if (size < headerSize || offset + size > end) {
      throw new MalformedVideoError();
    }
    boxes.push({ type, start: offset, contentStart: offset + headerSize, end: offset + size });
    offset += size;
  }
  return boxes;
}

/**
 * Cherche la première boîte enfant d'un type donné.
 *
 * @param bytes - Tampon.
 * @param parent - Boîte parente.
 * @param type - Type cherché.
 * @returns La boîte, ou `undefined`.
 * @throws {MalformedVideoError} si le contenu du parent est incohérent.
 */
function findChild(bytes: Uint8Array, parent: Box, type: string): Box | undefined {
  return readBoxes(bytes, parent.contentStart, parent.end).find((box) => box.type === type);
}

/**
 * Renomme une boîte en `free` et met son contenu à zéro, sans changer sa
 * taille. Pour une boîte à taille sur 8 octets, l'en-tête de 16 octets est
 * gardé (le champ taille reste valide).
 *
 * @param bytes - Copie modifiable du fichier.
 * @param box - Boîte à neutraliser.
 */
function neutralize(bytes: Uint8Array, box: Box): void {
  // « free » en ASCII, à la place du type.
  bytes.set([0x66, 0x72, 0x65, 0x65], box.start + 4);
  bytes.fill(0, box.contentStart, box.end);
}

/**
 * Met à zéro les dates de création et de modification d'une boîte « pleine »
 * (`mvhd`, `tkhd`, `mdhd`) : version (1 octet) et drapeaux (3 octets), puis
 * deux dates de 4 octets (version 0) ou de 8 octets (version 1).
 *
 * @param source - Fichier d'origine (lecture).
 * @param bytes - Copie modifiable du fichier (écriture).
 * @param box - Boîte à traiter.
 * @throws {MalformedVideoError} si la boîte est trop courte ou d'une version inconnue.
 */
function clearTimestamps(source: Uint8Array, bytes: Uint8Array, box: Box): void {
  const version = within(source, box)[box.contentStart];
  const dateBytes = version === 1 ? 8 : version === 0 ? 4 : -1;
  const datesStart = box.contentStart + 4;
  if (dateBytes < 0 || datesStart + 2 * dateBytes > box.end) {
    throw new MalformedVideoError();
  }
  bytes.fill(0, datesStart, datesStart + 2 * dateBytes);
}

/**
 * Efface le nom d'un gestionnaire (`hdlr`) : après version et drapeaux (4),
 * champ prédéfini (4), type (4) et réservé (12), le reste est un nom libre
 * où certains fabricants écrivent leur marque (« GoPro AVC… »). Mis à zéro,
 * il devient une chaîne vide, valide en MP4 (terminée par zéro) comme en
 * QuickTime (longueur nulle).
 *
 * @param bytes - Copie modifiable du fichier.
 * @param hdlr - Boîte `hdlr`.
 */
function clearHandlerName(bytes: Uint8Array, hdlr: Box): void {
  const nameStart = Math.min(hdlr.contentStart + 24, hdlr.end);
  bytes.fill(0, nameStart, hdlr.end);
}

/**
 * Réduit les références de données (`dinf/dref`) à « données dans ce
 * fichier ». Pourquoi : une entrée `url `, `urn ` ou `alis` peut porter un
 * chemin ou une adresse (nom de volume, d'utilisateur) ; or une vidéo
 * acceptée ici est autonome, ses échantillons étant dans son `mdat`. Chaque
 * entrée garde sa taille, prend le drapeau 1 (« autonome ») et voit son
 * contenu mis à zéro ; toute autre boîte de `dinf` est neutralisée.
 *
 * @param source - Fichier d'origine (lecture).
 * @param bytes - Copie modifiable (écriture).
 * @param dinf - Boîte `dinf`.
 * @throws {MalformedVideoError} si une entrée est trop courte.
 */
function scrubDataReferences(source: Uint8Array, bytes: Uint8Array, dinf: Box): void {
  for (const box of readBoxes(source, dinf.contentStart, dinf.end)) {
    if (box.type !== 'dref') {
      neutralize(bytes, box);
      continue;
    }
    // dref : version et drapeaux (4), nombre d'entrées (4), puis les entrées,
    // elles-mêmes des boîtes « pleines » (version et drapeaux sur 4 octets).
    const entriesStart = box.contentStart + 8;
    if (entriesStart > box.end) {
      throw new MalformedVideoError();
    }
    for (const entry of readBoxes(source, entriesStart, box.end)) {
      if (entry.contentStart + 4 > entry.end) {
        throw new MalformedVideoError();
      }
      // Version 0, drapeaux 0x000001 : données dans le fichier même.
      bytes.set([0, 0, 0, 1], entry.contentStart);
      bytes.fill(0, entry.contentStart + 4, entry.end);
    }
  }
}

/**
 * Vue du tampon qui s'arrête à la fin d'une boîte : les lecteurs (`readU32`,
 * `readType`…) refusent alors tout octet situé au-delà, au lieu de lire la
 * boîte suivante. Vue sans copie : mêmes positions que le tampon.
 *
 * @param bytes - Tampon.
 * @param box - Boîte dont le contenu est lu.
 * @returns La vue bornée.
 */
function within(bytes: Uint8Array, box: Box): Uint8Array {
  return bytes.subarray(0, box.end);
}

/**
 * Lit la durée d'un film dans `mvhd` : échelle de temps (unités par seconde)
 * puis durée, après les deux dates.
 *
 * @param buffer - Tampon (fichier entier ; la lecture est bornée à `mvhd`).
 * @param mvhd - Boîte `mvhd`.
 * @returns La durée en secondes.
 * @throws {MalformedVideoError} si la boîte est incohérente ou l'échelle nulle.
 */
function readMovieDuration(buffer: Uint8Array, mvhd: Box): number {
  // Lectures bornées à la fin de la boîte : un `mvhd` trop court ne lit
  // jamais sa durée dans la boîte suivante.
  const bytes = within(buffer, mvhd);
  const version = bytes[mvhd.contentStart];
  let timescale: number;
  let duration: number;
  if (version === 1) {
    // 4 (version, drapeaux) + 8 + 8 (dates) : échelle sur 4, durée sur 8.
    timescale = readU32(bytes, mvhd.contentStart + 20);
    duration = readU64(bytes, mvhd.contentStart + 24);
  } else if (version === 0) {
    // 4 (version, drapeaux) + 4 + 4 (dates) : échelle sur 4, durée sur 4.
    timescale = readU32(bytes, mvhd.contentStart + 12);
    duration = readU32(bytes, mvhd.contentStart + 16);
  } else {
    throw new MalformedVideoError();
  }
  if (timescale === 0 || duration === 0) {
    throw new MalformedVideoError();
  }
  return duration / timescale;
}

/**
 * Lit le type de gestionnaire d'une piste (`mdia/hdlr`) : `vide`, `soun`,
 * `meta`… Le type suit version et drapeaux (4 octets) et un champ réservé
 * (4 octets).
 *
 * @param bytes - Tampon.
 * @param trak - Boîte `trak`.
 * @returns Le type, ou `''` si la piste n'en déclare pas.
 * @throws {MalformedVideoError} si la structure est incohérente.
 */
function trackHandler(bytes: Uint8Array, trak: Box): string {
  const mdia = findChild(bytes, trak, 'mdia');
  const hdlr = mdia === undefined ? undefined : findChild(bytes, mdia, 'hdlr');
  if (hdlr === undefined) {
    return '';
  }
  return readType(within(bytes, hdlr), hdlr.contentStart + 8);
}

/**
 * Budget de travail commun à toutes les pistes d'un fichier. Pourquoi (2e
 * passe de la relecture, N2) : chaque table est bornée par sa boîte, mais un
 * fichier de 50 Mio peut contenir des centaines de milliers de pistes ; sans
 * budget commun, leurs boucles cumulées figeraient l'onglet.
 */
interface WorkBudget {
  /** Unités de travail restantes (morceaux, échantillons, entrées). */
  remaining: number;
}

/**
 * Consomme des unités du budget de travail, avant la boucle correspondante.
 *
 * @param work - Budget commun.
 * @param units - Nombre d'itérations annoncées par une table.
 * @throws {MalformedVideoError} si le budget est dépassé : un vrai fichier
 *   annonce bien moins d'éléments que d'octets.
 */
function spend(work: WorkBudget, units: number): void {
  work.remaining -= units;
  if (work.remaining < 0) {
    throw new MalformedVideoError();
  }
}

/**
 * Positions des échantillons d'une piste dans le fichier : elles se
 * déduisent de la table des morceaux (`stco` ou `co64`), de la répartition
 * des échantillons par morceau (`stsc`) et de leurs tailles (`stsz`). Les
 * échantillons consécutifs d'un même morceau forment une seule plage.
 *
 * Bornes du travail (N3) : chaque table est lue dans sa boîte, ce qui borne
 * le nombre de morceaux et de tailles lues ; une taille commune non nulle
 * doit tenir, multipliée par le nombre d'échantillons, dans le fichier.
 *
 * @param source - Fichier d'origine.
 * @param trak - Piste gardée.
 * @param ranges - Plages à compléter, à plat : début, fin, début, fin…
 * @param work - Budget de travail commun à toutes les pistes.
 * @throws {MalformedVideoError} si une table manque, est incohérente, ou
 *   désigne des octets hors du fichier.
 */
function collectSampleRanges(
  source: Uint8Array,
  trak: Box,
  ranges: number[],
  work: WorkBudget,
): void {
  const mdia = findChild(source, trak, 'mdia');
  const minf = mdia === undefined ? undefined : findChild(source, mdia, 'minf');
  const stbl = minf === undefined ? undefined : findChild(source, minf, 'stbl');
  if (stbl === undefined) {
    throw new MalformedVideoError();
  }
  const stco = findChild(source, stbl, 'stco');
  const co64 = findChild(source, stbl, 'co64');
  const stsc = findChild(source, stbl, 'stsc');
  const stsz = findChild(source, stbl, 'stsz');
  const offsetsBox = stco ?? co64;
  if (offsetsBox === undefined || stsc === undefined || stsz === undefined) {
    throw new MalformedVideoError();
  }
  // Positions des morceaux : nombre (4 octets) après version et drapeaux,
  // puis une position sur 4 (stco) ou 8 (co64) octets chacune. Chaque table
  // est lue dans les seules limites de sa boîte.
  const offsetsTable = within(source, offsetsBox);
  const chunkCount = readU32(offsetsTable, offsetsBox.contentStart + 4);
  spend(work, chunkCount);
  const chunkOffsets: number[] = [];
  for (let index = 0; index < chunkCount; index += 1) {
    const at = offsetsBox.contentStart + 8 + index * (stco === undefined ? 8 : 4);
    chunkOffsets.push(stco === undefined ? readU64(offsetsTable, at) : readU32(offsetsTable, at));
  }
  // Tailles : taille commune (4 octets) puis nombre ; si la taille commune
  // est nulle, une taille par échantillon suit.
  const sizesTable = within(source, stsz);
  const commonSize = readU32(sizesTable, stsz.contentStart + 4);
  const sampleCount = readU32(sizesTable, stsz.contentStart + 8);
  spend(work, sampleCount);
  if (commonSize !== 0 && sampleCount * commonSize > source.length) {
    throw new MalformedVideoError();
  }
  const sampleSize = (index: number): number =>
    commonSize !== 0 ? commonSize : readU32(sizesTable, stsz.contentStart + 12 + index * 4);
  // Répartition : entrées (premier morceau, échantillons par morceau,
  // description), la dernière valant jusqu'au dernier morceau. Les entrées
  // se suivent : le total des morceaux parcourus reste borné par chunkCount.
  const chunksTable = within(source, stsc);
  const entryCount = readU32(chunksTable, stsc.contentStart + 4);
  spend(work, entryCount);
  let sample = 0;
  for (let entry = 0; entry < entryCount; entry += 1) {
    const at = stsc.contentStart + 8 + entry * 12;
    const firstChunk = readU32(chunksTable, at);
    const perChunk = readU32(chunksTable, at + 4);
    const nextFirst =
      entry + 1 < entryCount ? readU32(chunksTable, at + 12) : chunkOffsets.length + 1;
    if (firstChunk < 1 || nextFirst < firstChunk) {
      throw new MalformedVideoError();
    }
    for (let chunk = firstChunk; chunk < nextFirst && sample < sampleCount; chunk += 1) {
      const start = chunkOffsets[chunk - 1];
      if (start === undefined) {
        throw new MalformedVideoError();
      }
      let position = start;
      for (let inChunk = 0; inChunk < perChunk && sample < sampleCount; inChunk += 1) {
        position += sampleSize(sample);
        sample += 1;
      }
      if (position > source.length) {
        throw new MalformedVideoError();
      }
      if (position > start) {
        ranges.push(start, position);
      }
    }
  }
  // Tous les échantillons annoncés doivent être situés : sinon une table
  // incohérente ferait effacer des octets de la vidéo, ou en garder d'autres.
  if (sample !== sampleCount) {
    throw new MalformedVideoError();
  }
}

/**
 * Parcourt un conteneur (`moov`, `trak`, `mdia`, `minf`) : garde les seuls
 * enfants autorisés, neutralise les autres et les pistes qui ne sont ni
 * vidéo ni son, efface les dates, et relève les plages des échantillons des
 * pistes gardées.
 *
 * Profondeur fixe (quatre niveaux, `KEPT_CHILDREN`) : aucune récursion
 * pilotée par le fichier.
 *
 * @param source - Fichier d'origine (lecture).
 * @param bytes - Copie modifiable (écriture).
 * @param container - Conteneur parcouru.
 * @param ranges - Plages des échantillons gardés, à compléter.
 * @param work - Budget de travail commun à toutes les pistes.
 * @returns Le nombre de pistes vidéo gardées dans ce conteneur.
 * @throws {MalformedVideoError} si la structure est incohérente.
 */
function scrubChildren(
  source: Uint8Array,
  bytes: Uint8Array,
  container: Box,
  ranges: number[],
  work: WorkBudget,
): number {
  const kept = KEPT_CHILDREN[container.type] ?? new Set<string>();
  let videoTracks = 0;
  for (const box of readBoxes(source, container.contentStart, container.end)) {
    if (!kept.has(box.type)) {
      neutralize(bytes, box);
      continue;
    }
    if (box.type === 'trak') {
      const handler = trackHandler(source, box);
      if (!KEPT_HANDLERS.has(handler)) {
        // Piste de métadonnées, de timecode, de sous-titres… : retirée ; ses
        // échantillons, absents des plages gardées, seront mis à zéro.
        neutralize(bytes, box);
        continue;
      }
      if (handler === 'vide') {
        videoTracks += 1;
      }
      collectSampleRanges(source, box, ranges, work);
    }
    if (TIMESTAMP_BOXES.has(box.type)) {
      clearTimestamps(source, bytes, box);
    }
    if (box.type === 'hdlr') {
      clearHandlerName(bytes, box);
    }
    if (box.type === 'dinf') {
      scrubDataReferences(source, bytes, box);
    }
    if (KEPT_CHILDREN[box.type] !== undefined) {
      videoTracks += scrubChildren(source, bytes, box, ranges, work);
    }
  }
  return videoTracks;
}

/**
 * Met à zéro, dans une boîte `mdat`, tout octet qui n'appartient à aucun
 * échantillon d'une piste gardée.
 *
 * @param bytes - Copie modifiable.
 * @param mdat - Boîte de données.
 * @param sorted - Plages gardées, triées par début : [début, fin][].
 */
function clearOutsideSamples(
  bytes: Uint8Array,
  mdat: Box,
  sorted: readonly (readonly [number, number])[],
): void {
  let cursor = mdat.contentStart;
  for (const [start, end] of sorted) {
    if (end <= cursor) {
      continue;
    }
    if (start >= mdat.end) {
      break;
    }
    if (start > cursor) {
      bytes.fill(0, cursor, Math.min(start, mdat.end));
    }
    cursor = Math.max(cursor, end);
  }
  if (cursor < mdat.end) {
    bytes.fill(0, cursor, mdat.end);
  }
}

/**
 * Reconnaît le format d'une vidéo à ses premiers octets : boîte `ftyp` en
 * tête, et marque principale MP4 ou QuickTime.
 *
 * @param bytes - Début du fichier (`VIDEO_SIGNATURE_BYTES` suffisent).
 * @returns `mp4`, `mov`, ou `null` pour tout autre contenu (images HEIF et
 *   AVIF comprises).
 * @example
 * ```ts
 * detectVideoFormat(head); // 'mov' pour une vidéo d'iPhone
 * ```
 */
export function detectVideoFormat(bytes: Uint8Array): VideoFormat | null {
  if (bytes.length < 12 || readType(bytes, 4) !== 'ftyp') {
    return null;
  }
  const majorBrand = readType(bytes, 8);
  if (majorBrand === MOV_BRAND) {
    return 'mov';
  }
  return MP4_BRANDS.has(majorBrand) ? 'mp4' : null;
}

/**
 * Vérifie une vidéo et en renvoie une copie aux métadonnées neutralisées.
 *
 * Ordre : taille, format, structure (une seule boîte `moov`, pas de
 * fragments), durée, puis neutralisation sur une copie (le tampon reçu n'est
 * jamais modifié) : liste d'autorisation des boîtes et des pistes, puis mise
 * à zéro de tout octet de `mdat` qui n'est pas un échantillon gardé.
 *
 * @param source - Fichier choisi par l'expéditeur.
 * @returns La vidéo préparée, ou la raison du refus.
 * @example
 * ```ts
 * const prepared = prepareVideo(new Uint8Array(await file.arrayBuffer()));
 * if (prepared.ok) {
 *   // prepared.bytes : à chiffrer (sealItem, mediaType 'video')
 * }
 * ```
 */
export function prepareVideo(source: Uint8Array): PreparedVideo {
  if (source.length > MAX_VIDEO_MEDIA_BYTES) {
    return { ok: false, reason: 'too_large' };
  }
  const format = detectVideoFormat(source);
  if (format === null) {
    return { ok: false, reason: 'unsupported_format' };
  }
  try {
    const topLevel = readBoxes(source, 0, source.length);
    const movies = topLevel.filter((box) => box.type === 'moov');
    const [moov] = movies;
    if (moov === undefined || movies.length > 1) {
      return { ok: false, reason: 'malformed' };
    }
    // MP4 fragmenté (`moof`, ou `mvex` sous `moov`) : la durée et les
    // échantillons sont répartis dans les fragments. Les appareils ne
    // l'utilisent pas pour une vidéo filmée ; refusé plutôt que mal traité.
    if (
      topLevel.some((box) => box.type === 'moof') ||
      findChild(source, moov, 'mvex') !== undefined
    ) {
      return { ok: false, reason: 'unsupported_format' };
    }
    const mvhd = findChild(source, moov, 'mvhd');
    if (mvhd === undefined) {
      return { ok: false, reason: 'malformed' };
    }
    const durationSeconds = readMovieDuration(source, mvhd);
    if (durationSeconds > MAX_VIDEO_DURATION_SECONDS) {
      return { ok: false, reason: 'too_long' };
    }
    const bytes = source.slice();
    const ranges: number[] = [];
    // Une unité de travail par morceau, échantillon ou entrée de table, au
    // plus autant que d'octets dans le fichier, toutes pistes confondues.
    const work: WorkBudget = { remaining: source.length };
    if (scrubChildren(source, bytes, moov, ranges, work) === 0) {
      // Aucune piste vidéo : un fichier son seul n'est pas une vidéo.
      return { ok: false, reason: 'unsupported_format' };
    }
    const sorted: [number, number][] = [];
    for (let index = 0; index < ranges.length; index += 2) {
      sorted.push([ranges[index] ?? 0, ranges[index + 1] ?? 0]);
    }
    sorted.sort((a, b) => a[0] - b[0]);
    for (const box of topLevel) {
      if (box.type === 'mdat') {
        clearOutsideSamples(bytes, box, sorted);
      } else if (PADDING_BOXES.has(box.type)) {
        // Remplissage : d'anciens éditeurs y laissent des métadonnées.
        bytes.fill(0, box.contentStart, box.end);
      } else if (!ROOT_KEPT.has(box.type)) {
        // Boîte inconnue ou propriétaire (`uuid` XMP, `meta`, aperçu…).
        neutralize(bytes, box);
      }
    }
    return { ok: true, format, durationSeconds, bytes };
  } catch (caught) {
    if (caught instanceof MalformedVideoError) {
      return { ok: false, reason: 'malformed' };
    }
    throw caught;
  }
}
