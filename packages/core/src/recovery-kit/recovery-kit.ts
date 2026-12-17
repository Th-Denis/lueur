/**
 * Kit de secours de Lueur (ADR 0046) : un document PDF d'une page qui contient
 * la phrase de récupération (12 mots), un QR code qui la reprend, et les
 * consignes pour s'en servir.
 *
 * Pourquoi un PDF écrit ici, sans bibliothèque : le document est simple (du
 * texte en Helvetica et des carrés noirs), le format est stable, et une
 * bibliothèque PDF généraliste pèserait des centaines de kilo-octets dans le
 * navigateur pour une seule page. Le PDF n'est ni compressé ni chiffré : son
 * texte reste lisible par tout lecteur et par les tests.
 *
 * Pourquoi dans `@lueur/core` : le mobile créera le même kit. Aucune API de
 * plateforme ici : l'appelant fournit la date déjà mise en forme, et reçoit
 * les octets du fichier à proposer à l'utilisateur.
 *
 * Règle 1 : ce module ne transmet rien ; le kit est créé en mémoire, sur
 * l'appareil, et c'est l'appelant qui le confie à l'utilisateur (partage ou
 * téléchargement). Le QR code ne contient que les 12 mots séparés par des
 * espaces : aucune adresse, rien qui ferait partir la phrase vers un site.
 */
import { encode } from 'uqr';

import { encodeWindows1252 } from './cp1252';

/** Nom du fichier proposé à l'utilisateur. */
export const RECOVERY_KIT_FILENAME = 'kit-de-secours-lueur.pdf';

/** Nombre de mots de la phrase de récupération. */
const PHRASE_WORDS = 12;

/** Dimensions d'une page A4, en points PDF (1/72 de pouce). */
const PAGE_WIDTH = 595;
const PAGE_HEIGHT = 842;
/** Marge gauche. */
const MARGIN = 56;
/** Côté du QR code imprimé, en points (environ 6 cm). */
const QR_SIDE = 170;

/** Contenu variable du kit. */
export interface RecoveryKitContent {
  /** Pseudo du compte (aide à reconnaître le kit ; pas un secret). */
  readonly pseudo: string;
  /** Date de création, déjà mise en forme par l'appelant (ex. « 17 décembre 2026 »). */
  readonly createdOn: string;
  /** Les 12 mots de la phrase, dans l'ordre. */
  readonly words: readonly string[];
}

/**
 * Texte porté par le QR code du kit : les 12 mots séparés par une espace.
 *
 * @param words - Les 12 mots.
 * @returns Le texte du QR code.
 * @example
 * ```ts
 * recoveryKitQrText(['abaisser', 'abandon', …]); // 'abaisser abandon …'
 * ```
 */
export function recoveryKitQrText(words: readonly string[]): string {
  return words.map((word) => word.normalize('NFC')).join(' ');
}

/**
 * Matrice du QR code du kit (`true` = module noir), sans marge.
 *
 * Correction d'erreur « M » (15 %) : un kit imprimé un peu abîmé ou plié se
 * lit encore, et le QR reste petit (une quarantaine de modules de côté).
 *
 * @param words - Les 12 mots.
 * @returns La matrice carrée.
 */
export function recoveryKitQrMatrix(words: readonly string[]): boolean[][] {
  return encode(recoveryKitQrText(words), { ecc: 'M', border: 0 }).data;
}

/**
 * Échappe une chaîne littérale PDF (entre parenthèses) : `\`, `(` et `)`,
 * et met le texte sur une seule ligne.
 *
 * @param text - Texte brut.
 * @returns Texte échappé.
 */
function escapePdfText(text: string): string {
  // Caractères de contrôle (saut de ligne compris) remplacés par une espace :
  // un texte fourni (le pseudo) reste sur une seule ligne du document.
  const singleLine = Array.from(text, (character) =>
    (character.codePointAt(0) ?? 0) < 0x20 ? ' ' : character,
  ).join('');
  return singleLine.replaceAll('\\', '\\\\').replaceAll('(', '\\(').replaceAll(')', '\\)');
}

/**
 * Instruction PDF qui écrit une ligne de texte.
 *
 * @param font - `F1` (Helvetica) ou `F2` (Helvetica gras).
 * @param size - Corps, en points.
 * @param x - Abscisse.
 * @param y - Ordonnée (depuis le bas de la page).
 * @param text - Texte.
 * @returns L'instruction.
 */
function textLine(font: 'F1' | 'F2', size: number, x: number, y: number, text: string): string {
  return `BT /${font} ${String(size)} Tf ${String(x)} ${String(y)} Td (${escapePdfText(text)}) Tj ET`;
}

/**
 * Instructions PDF qui dessinent le QR code (un rectangle plein par module).
 *
 * @param matrix - Matrice du QR code.
 * @param x - Abscisse du coin inférieur gauche.
 * @param y - Ordonnée du coin inférieur gauche.
 * @returns Les instructions.
 */
function qrDrawing(matrix: readonly (readonly boolean[])[], x: number, y: number): string {
  const module = QR_SIDE / matrix.length;
  const rectangles: string[] = [];
  matrix.forEach((row, rowIndex) => {
    row.forEach((dark, columnIndex) => {
      if (dark) {
        // Ligne 0 en haut du QR : l'axe vertical du PDF monte depuis le bas.
        const left = x + columnIndex * module;
        const bottom = y + QR_SIDE - (rowIndex + 1) * module;
        rectangles.push(
          `${left.toFixed(3)} ${bottom.toFixed(3)} ${module.toFixed(3)} ${module.toFixed(3)} re`,
        );
      }
    });
  });
  return `0 g\n${rectangles.join('\n')}\nf`;
}

/**
 * Flux de contenu de la page : textes, mots numérotés et QR code.
 *
 * @param content - Contenu variable du kit.
 * @returns Le flux (texte d'instructions PDF).
 */
function pageContent(content: RecoveryKitContent): string {
  const lines: string[] = [
    textLine('F2', 24, MARGIN, 770, 'Kit de secours Lueur'),
    textLine('F1', 11, MARGIN, 744, `Compte : ${content.pseudo}`),
    textLine('F1', 11, MARGIN, 728, `Créé le ${content.createdOn}`),
    textLine(
      'F1',
      11,
      MARGIN,
      696,
      'Ce document permet de retrouver vos photos sur un nouvel appareil.',
    ),
    textLine(
      'F1',
      11,
      MARGIN,
      680,
      'Lueur ne le connaît pas et ne pourra jamais vous le redonner.',
    ),
    textLine('F2', 14, MARGIN, 640, 'Votre phrase de récupération'),
  ];
  // 12 mots en 3 colonnes de 4, numérotés pour garder l'ordre.
  content.words.forEach((word, index) => {
    const column = Math.floor(index / 4);
    const row = index % 4;
    lines.push(
      textLine('F1', 14, MARGIN + column * 165, 608 - row * 26, `${String(index + 1)}. ${word}`),
    );
  });
  const qrBottom = 270;
  lines.push(qrDrawing(recoveryKitQrMatrix(content.words), MARGIN, qrBottom));
  const notes = [
    'Le QR code reprend les 12 mots.',
    'Sur un nouvel appareil :',
    '1. connectez-vous à Lueur ;',
    '2. choisissez « Scanner mon kit »,',
    '    ou saisissez les 12 mots.',
  ];
  notes.forEach((note, index) => {
    lines.push(textLine('F1', 11, MARGIN + QR_SIDE + 24, qrBottom + 140 - index * 18, note));
  });
  const advice = [
    'Gardez ce document en lieu sûr : imprimé chez vous, ou dans vos fichiers.',
    'Ne le partagez avec personne : il donne accès à vos photos, avec votre compte.',
    'Lueur ne vous demandera jamais ces mots, ni par email, ni par message.',
  ];
  advice.forEach((line, index) => {
    lines.push(textLine('F1', 10.5, MARGIN, 220 - index * 17, line));
  });
  return lines.join('\n');
}

/**
 * Assemble un fichier PDF à partir de ses objets, avec la table des
 * renvois (`xref`) qui donne la position de chacun, en octets.
 *
 * @param objects - Corps des objets 1…n, encodés.
 * @returns Le fichier complet.
 */
function assemblePdf(objects: readonly Uint8Array[]): Uint8Array {
  const ascii = (text: string): Uint8Array => encodeWindows1252(text);
  const chunks: Uint8Array[] = [];
  let length = 0;
  const push = (chunk: Uint8Array): void => {
    chunks.push(chunk);
    length += chunk.length;
  };
  // En-tête ; la seconde ligne (octets > 127) signale un fichier binaire.
  push(ascii('%PDF-1.4\n'));
  push(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(length);
    push(ascii(`${String(index + 1)} 0 obj\n`));
    push(body);
    push(ascii('\nendobj\n'));
  });
  const xrefOffset = length;
  const entries = offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`);
  push(
    ascii(
      `xref\n0 ${String(objects.length + 1)}\n0000000000 65535 f \n${entries.join('')}` +
        `trailer\n<< /Size ${String(objects.length + 1)} /Root 1 0 R >>\n` +
        `startxref\n${String(xrefOffset)}\n%%EOF\n`,
    ),
  );
  const file = new Uint8Array(length);
  let position = 0;
  for (const chunk of chunks) {
    file.set(chunk, position);
    position += chunk.length;
    // Les morceaux intermédiaires (dont celui des 12 mots) sont effacés dès
    // leur copie : seule la copie finale, rendue à l'appelant, reste
    // (relecture ADR 0046, N1).
    chunk.fill(0);
  }
  return file;
}

/**
 * Crée le PDF du kit de secours.
 *
 * @param content - Pseudo, date mise en forme et les 12 mots.
 * @returns Les octets du fichier PDF (à effacer par l'appelant après usage
 *   s'il le peut : ils contiennent la phrase).
 * @throws {RangeError} si la phrase ne compte pas exactement 12 mots.
 * @example
 * ```ts
 * const pdf = buildRecoveryKitPdf({ pseudo: 'alice', createdOn: '17 décembre 2026', words });
 * ```
 */
export function buildRecoveryKitPdf(content: RecoveryKitContent): Uint8Array {
  if (content.words.length !== PHRASE_WORDS) {
    throw new RangeError('La phrase de récupération compte 12 mots.');
  }
  const stream = encodeWindows1252(pageContent(content));
  const ascii = (text: string): Uint8Array => encodeWindows1252(text);
  const streamObject = new Uint8Array([
    ...ascii(`<< /Length ${String(stream.length)} >>\nstream\n`),
    ...stream,
    ...ascii('\nendstream'),
  ]);
  // Le flux en clair est recopié dans l'objet : effacé aussitôt (l'objet,
  // lui, est effacé par `assemblePdf` après sa copie dans le fichier).
  stream.fill(0);
  return assemblePdf([
    ascii('<< /Type /Catalog /Pages 2 0 R >>'),
    ascii('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
    ascii(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${String(PAGE_WIDTH)} ${String(PAGE_HEIGHT)}] ` +
        '/Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>',
    ),
    ascii('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'),
    ascii('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>'),
    streamObject,
  ]);
}
