/**
 * Ressaisie de mots de la phrase de récupération (logique pure, ADR 0011 et
 * ADR 0027).
 *
 * Rôle : vérifier que les mots ressaisis aux positions demandées sont bien
 * ceux de la phrase affichée. Partagée par la création des clés
 * (« /bienvenue/cles ») et par la page de la phrase gardée « plus tard »
 * (« /espace/phrase », comptes créés avant l'ADR 0046), pour qu'elles
 * appliquent exactement la même règle.
 *
 * Aucune cryptographie (règle 2) : simple comparaison de texte, faite dans le
 * navigateur ; rien n'est envoyé au serveur ni journalisé (règles 1 et 5).
 */

/**
 * Normalise un mot pour la comparaison (casse, accents, espaces).
 *
 * Pourquoi pas `normalizeRecoveryPhrase` de `@lueur/crypto` : elle valide une
 * phrase complète de 12 mots ; ici, on compare un mot isolé à celui affiché,
 * sans charger libsodium.
 *
 * @param word - Mot saisi ou affiché.
 * @returns Le mot comparable (sans accents, en minuscules, sans espaces autour).
 * @example
 * ```ts
 * comparableWord('  ÉLÈVE '); // 'eleve'
 * ```
 */
export function comparableWord(word: string): string {
  return word
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .trim()
    .toLowerCase();
}

/**
 * Vérifie les mots ressaisis aux positions demandées.
 *
 * Refus fermé : sans aucune position demandée, ou pour une position hors de
 * la phrase, la vérification échoue (jamais une confirmation « vide »).
 *
 * @param words - Mots de la phrase affichée, dans l'ordre.
 * @param positions - Positions demandées (index à partir de 0).
 * @param typedAt - Valeur saisie pour une position (`FormData.get`, par
 *   exemple) ; toute valeur qui n'est pas du texte est refusée.
 * @returns `true` si chaque mot demandé correspond.
 * @example
 * ```ts
 * checkedWordsMatch(words, [1, 6, 10], (position) => formData.get(`word-${position}`));
 * ```
 */
export function checkedWordsMatch(
  words: readonly string[],
  positions: readonly number[],
  typedAt: (position: number) => unknown,
): boolean {
  if (positions.length === 0) {
    return false;
  }
  return positions.every((position) => {
    const expected = words[position];
    const typed = typedAt(position);
    return (
      expected !== undefined &&
      typeof typed === 'string' &&
      comparableWord(typed) === comparableWord(expected)
    );
  });
}
