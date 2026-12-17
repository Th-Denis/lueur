/**
 * Raison d'afficher la phrase de récupération juste après la création d'une
 * passkey à l'inscription (ADR 0045).
 *
 * L'inscription envoie vers « /espace/phrase?raison=… » quand la passkey ne
 * suffit pas à elle seule : la page explique alors pourquoi la phrase est
 * demandée malgré la passkey. Le paramètre vient de l'adresse, donc de
 * n'importe qui : il est validé par Zod contre une liste fermée (règle 13),
 * et une valeur inconnue est simplement ignorée. Il ne change qu'un texte
 * d'explication, jamais un accès.
 */
import { z } from 'zod';

/** Page de la phrase notée plus tard (ADR 0027). */
const RECOVERY_PHRASE_PAGE = '/espace/phrase';

/**
 * Raisons reconnues :
 * - `passkey-locale` : passkey liée à l'appareil, non synchronisée ;
 * - `passkey-echec` : passkey créée, mais son enregistrement a échoué.
 */
const phraseAfterPasskeyReasonSchema = z.enum(['passkey-locale', 'passkey-echec']);

/** Raison d'afficher la phrase après la passkey. */
export type PhraseAfterPasskeyReason = z.infer<typeof phraseAfterPasskeyReasonSchema>;

/**
 * Lit la raison depuis un paramètre d'adresse.
 *
 * @param value - Valeur brute du paramètre `raison` (chaîne, liste ou absent).
 * @returns La raison, ou `null` si elle est absente ou inconnue.
 * @example
 * ```ts
 * parsePhraseAfterPasskeyReason('passkey-locale'); // 'passkey-locale'
 * parsePhraseAfterPasskeyReason(['x']); // null
 * ```
 */
export function parsePhraseAfterPasskeyReason(value: unknown): PhraseAfterPasskeyReason | null {
  const parsed = phraseAfterPasskeyReasonSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * Adresse de la page de la phrase, avec la raison de l'y envoyer.
 *
 * @param reason - Raison (liste fermée).
 * @returns L'adresse relative.
 * @example
 * ```ts
 * phrasePageFor('passkey-echec'); // '/espace/phrase?raison=passkey-echec'
 * ```
 */
export function phrasePageFor(reason: PhraseAfterPasskeyReason): string {
  return `${RECOVERY_PHRASE_PAGE}?raison=${reason}`;
}
