/**
 * Outils de texte partagés par les contenus chiffrés courts (titre d'un
 * calendrier, ADR 0015 ; réaction sur une photo, ADR 0036).
 *
 * Rôle : compter, valider et décoder du texte de la même façon sur le web et
 * sur mobile (Hermes), sans dépendre de `TextDecoder` ni d'`Intl.Segmenter`.
 * Aucune cryptographie ici : seulement de l'encodage.
 */

/**
 * Compte les points de code d'un texte.
 *
 * Pourquoi des points de code, et non des unités UTF-16 (`length`) ni des
 * graphèmes (`Intl.Segmenter`) : un émoji simple compte pour un caractère, et
 * le résultat ne dépend ni de la version d'Unicode ni du moteur JavaScript
 * (le mobile et le web doivent compter pareil).
 *
 * @param text - Texte à mesurer.
 * @returns Le nombre de points de code.
 */
export function countCodePoints(text: string): number {
  // `Array.from` sur une chaîne parcourt ses points de code.
  return Array.from(text).length;
}

/**
 * Indique si un texte contient une moitié de paire de substitution isolée.
 *
 * L'itération d'une chaîne parcourt ses points de code : une paire complète
 * donne un point de code hors de la plage U+D800–U+DFFF, une moitié isolée
 * une seule unité UTF-16 dans cette plage.
 *
 * @param text - Texte à vérifier.
 * @returns `true` si une moitié isolée est présente.
 */
export function hasLoneSurrogate(text: string): boolean {
  for (const character of text) {
    // Une paire complète fait 2 unités UTF-16 ; une moitié isolée, 1.
    const unit = character.charCodeAt(0);
    if (character.length === 1 && unit >= 0xd800 && unit <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Décode des octets UTF-8 en refusant toute séquence invalide.
 *
 * Pourquoi pas `TextDecoder` : il n'est garanti ni par les types ni à
 * l'exécution dans React Native (Hermes), où ce paquet doit tourner à
 * l'identique (ADR 0007). `decodeURIComponent` est standard partout et lève
 * une `URIError` sur toute séquence UTF-8 invalide (octet de continuation
 * isolé, séquence tronquée, forme trop longue, moitié de paire encodée,
 * point de code au-delà de U+10FFFF : ECMAScript, opération Decode ; chaque
 * cas est couvert par calendar-title.test.ts).
 *
 * @param bytes - Octets à décoder.
 * @returns Le texte, ou `undefined` si les octets ne sont pas de l'UTF-8 valide.
 */
export function decodeUtf8Strict(bytes: Uint8Array): string | undefined {
  let escaped = '';
  for (const byte of bytes) {
    // Chaque octet sous la forme %XX : decodeURIComponent reconstitue les
    // séquences UTF-8 et vérifie leur validité.
    escaped += `%${byte.toString(16).padStart(2, '0')}`;
  }
  try {
    return decodeURIComponent(escaped);
  } catch {
    return undefined;
  }
}
