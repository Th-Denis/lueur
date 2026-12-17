/**
 * Encodage Windows-1252 des textes du kit de secours (ADR 0046).
 *
 * Pourquoi : le PDF du kit utilise les polices standard Helvetica (présentes
 * dans tout lecteur PDF, rien à embarquer) avec l'encodage `WinAnsiEncoding`,
 * c'est-à-dire Windows-1252. Il couvre tout le français, y compris les mots
 * accentués de la liste BIP39 française, « », ’ et œ.
 *
 * Pourquoi un tableau écrit ici plutôt que `TextEncoder` : `TextEncoder` ne
 * produit que de l'UTF-8, et `@lueur/core` n'utilise aucune API propre à une
 * plateforme (le mobile la partagera). Ce n'est pas de la cryptographie.
 */

/**
 * Caractères de Windows-1252 hors Latin-1 (plage 0x80-0x9F), par octet.
 * Les autres caractères de 0xA0 à 0xFF sont identiques à Latin-1.
 */
const WINDOWS_1252_EXTRAS: Readonly<Record<string, number>> = {
  '€': 0x80,
  '‚': 0x82,
  ƒ: 0x83,
  '„': 0x84,
  '…': 0x85,
  '†': 0x86,
  '‡': 0x87,
  ˆ: 0x88,
  '‰': 0x89,
  Š: 0x8a,
  '‹': 0x8b,
  Œ: 0x8c,
  Ž: 0x8e,
  '‘': 0x91,
  '’': 0x92,
  '“': 0x93,
  '”': 0x94,
  '•': 0x95,
  '–': 0x96,
  '—': 0x97,
  '˜': 0x98,
  '™': 0x99,
  š: 0x9a,
  '›': 0x9b,
  œ: 0x9c,
  ž: 0x9e,
  Ÿ: 0x9f,
};

/** Saut de ligne, gardé : il sépare les instructions du PDF. */
const LINE_FEED = 0x0a;

/** Octet de remplacement d'un caractère non représentable : « ? ». */
const REPLACEMENT = 0x3f;

/**
 * Encode un texte en Windows-1252.
 *
 * Le texte est d'abord normalisé en NFC (accents composés : la liste BIP39
 * est parfois fournie décomposée). Un caractère non représentable (emoji,
 * alphabet non latin, caractère de contrôle autre que le saut de ligne)
 * devient « ? ».
 *
 * @param text - Texte à encoder.
 * @returns Un octet par caractère.
 * @example
 * ```ts
 * encodeWindows1252('Créé'); // Uint8Array [0x43, 0x72, 0xe9, 0xe9]
 * ```
 */
export function encodeWindows1252(text: string): Uint8Array {
  const characters = Array.from(text.normalize('NFC'));
  const bytes = new Uint8Array(characters.length);
  characters.forEach((character, index) => {
    const code = character.codePointAt(0) ?? REPLACEMENT;
    const extra = WINDOWS_1252_EXTRAS[character];
    if (extra !== undefined) {
      bytes[index] = extra;
    } else if (
      code === LINE_FEED ||
      (code >= 0x20 && code <= 0x7e) ||
      (code >= 0xa0 && code <= 0xff)
    ) {
      bytes[index] = code;
    } else {
      bytes[index] = REPLACEMENT;
    }
  });
  return bytes;
}
