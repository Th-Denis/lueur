/**
 * Lecture du texte d'un QR code de kit de secours (ADR 0046).
 *
 * Le QR du kit ne contient que les 12 mots séparés par des espaces. Ce module
 * ne fait que reconnaître un texte qui a cette forme, pour arrêter la caméra
 * au bon QR ; la vraie vérification (mots de la liste, somme de contrôle,
 * correspondance avec la sauvegarde) reste celle du Worker de restauration,
 * comme pour une phrase saisie.
 *
 * Pourquoi refuser tôt un autre QR : un QR quelconque (publicité, lien) ne
 * doit pas être pris pour une phrase, ni affiché, ni gardé en mémoire.
 *
 * Validation par un schéma Zod (règle 13), même pour cette entrée purement
 * locale : le texte lu par la caméra est une entrée non fiable.
 */
import { z } from 'zod';

/** Nombre de mots d'une phrase de récupération. */
const PHRASE_WORDS = 12;

/**
 * Un mot de la liste française : lettres minuscules, accents compris (la liste
 * BIP39 française n'a ni chiffre, ni tiret, ni majuscule). Longueur bornée.
 */
const WORD = /^\p{Ll}{2,16}$/u;

/**
 * Schéma du texte d'un QR de kit : chaîne bornée, puis normalisée (NFC,
 * espaces), puis 12 mots de la forme attendue ; rend les mots joints par une
 * espace.
 */
const kitQrSchema = z
  .string()
  .max(400)
  .transform((text) => text.normalize('NFC').trim().split(/\s+/u))
  .pipe(z.array(z.string().regex(WORD)).length(PHRASE_WORDS))
  .transform((words) => words.join(' '));

/**
 * Reconnaît le texte d'un QR de kit et rend la phrase normalisée.
 *
 * @param text - Texte lu dans le QR code (ou `null` si aucun QR lu).
 * @returns Les 12 mots séparés par une espace, ou `null` si le texte n'a pas
 *   la forme d'une phrase de Lueur.
 * @example
 * ```ts
 * phraseFromKitQr('abaisser élève …'); // 'abaisser élève …'
 * phraseFromKitQr('https://exemple.test'); // null
 * ```
 */
export function phraseFromKitQr(text: string | null): string | null {
  const parsed = kitQrSchema.safeParse(text);
  return parsed.success ? parsed.data : null;
}
