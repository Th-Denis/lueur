/**
 * Effacement, dans ce navigateur, de tout ce que Lueur y garde pour un
 * compte : coffre local des clés (IndexedDB) et traces locales
 * (localStorage : épingles des clés des contacts, révisions des titres, des
 * photos et des réactions, cases déjà vues).
 *
 * Utilisé par la déconnexion d'un appareil partagé (relecture 5c-1, N5) et
 * après la suppression du compte (ADR 0049, D2). Pourquoi un module commun :
 * la liste des traces s'allonge avec les fonctionnalités ; une seule liste
 * évite qu'un des deux parcours en oublie une (la revue ASVS 8d-3 avait
 * relevé l'oubli des révisions de réaction, exigence 14.3.1).
 */
import { openBrowserKeyVault } from '@lueur/crypto/web';

import {
  ITEM_REVISION_PREFIX,
  TITLE_REVISION_PREFIX,
} from '../../calendars/interface/title-copies';
import { ITEM_SEEN_PREFIX } from '../../calendars/interface/seen-items';
import { clearAccountTraces, KEY_PIN_PREFIX } from '../../contacts/interface/key-pins';
import { REACTION_REVISION_PREFIX } from '../../reactions/interface/reaction-copies';

/**
 * Préfixes des entrées de localStorage propres à un compte (clé
 * `<préfixe>:<compte>` ou `<préfixe>:<compte>:…`). À compléter à chaque
 * nouvelle trace locale.
 */
export const ACCOUNT_TRACE_PREFIXES: readonly string[] = [
  KEY_PIN_PREFIX,
  TITLE_REVISION_PREFIX,
  ITEM_REVISION_PREFIX,
  // Cases découvertes (étape 7a) : ce que l'utilisateur a déjà vu.
  ITEM_SEEN_PREFIX,
  // Révisions de réaction vues (ADR 0036) : anti-rejeu des réactions.
  REACTION_REVISION_PREFIX,
];

/**
 * Résultat de l'effacement :
 * - `wiped` : coffre et traces effacés ;
 * - `keys_not_wiped` : le coffre n'a pas pu être effacé (rien d'autre n'a été
 *   tenté : l'appelant ne doit pas faire comme si l'appareil était propre) ;
 * - `traces_not_wiped` : clés effacées, mais pas toutes les traces.
 */
export type LocalAccountWipeResult = 'wiped' | 'keys_not_wiped' | 'traces_not_wiped';

/**
 * Efface le coffre des clés puis les traces locales du compte dans ce
 * navigateur ; ne lève jamais.
 *
 * @param userId - Compte dont les données locales sont effacées.
 * @returns Le résultat (voir `LocalAccountWipeResult`).
 * @example
 * ```ts
 * if ((await wipeAccountFromThisBrowser(userId)) !== 'wiped') showManualWipeHelp();
 * ```
 */
export async function wipeAccountFromThisBrowser(userId: string): Promise<LocalAccountWipeResult> {
  try {
    await (await openBrowserKeyVault()).remove(userId);
  } catch {
    return 'keys_not_wiped';
  }
  try {
    clearAccountTraces(window.localStorage, userId, ACCOUNT_TRACE_PREFIXES);
  } catch {
    return 'traces_not_wiped';
  }
  return 'wiped';
}
