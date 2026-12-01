/**
 * Logique pure de la navigation principale (ADR 0028, D1) : quelle rubrique
 * est active pour une adresse donnée. Séparée du composant pour être testée
 * sans navigateur.
 */

/**
 * Vrai si l'adresse courante appartient à la rubrique (la rubrique elle-même
 * ou une de ses sous-pages, jamais un simple début de mot).
 *
 * @param pathname - Adresse courante.
 * @param prefixes - Préfixes de la rubrique.
 * @returns `true` si la rubrique est active.
 */
export function isActiveSection(pathname: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}
