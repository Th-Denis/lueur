/**
 * Lancer une lecture de page AVANT la fin de sa garde (ADR 0034).
 *
 * Une page attendait sa garde (session, MFA, clés : un aller-retour) avant
 * de demander ses données (un ou deux allers-retours de plus). Les données
 * sont maintenant demandées en même temps que la garde, et n'en sont lues
 * qu'APRÈS elle : si la garde redirige, la page n'affiche rien de ce qui a
 * été lu.
 *
 * Pourquoi c'est sûr :
 * - les cas d'usage revérifient eux-mêmes la session et la MFA (lectures
 *   partagées avec la garde le temps du rendu, `memoizeDuringRender`) et ne
 *   lisent qu'à travers la RLS, avec le jeton de l'utilisateur : une lecture
 *   lancée tôt ne voit jamais plus que ce que la base accorde à la session ;
 * - aucune écriture n'est lancée ainsi : seulement des lectures.
 *
 * Si la garde redirige ou échoue avant que la lecture soit attendue, son
 * éventuel rejet est déjà suivi : jamais de « rejet non géré » dans les
 * journaux du serveur.
 */
import 'server-only';

/**
 * Marque une promesse comme suivie, et la rend telle quelle.
 *
 * @param pending - Lecture déjà lancée.
 * @returns La même promesse, à attendre après la garde.
 * @example
 * ```ts
 * const overview = startEarly(readOverview(dependencies));
 * await requireReadyPage();
 * const result = await overview;
 * ```
 */
export function startEarly<T>(pending: Promise<T>): Promise<T> {
  pending.catch(() => undefined);
  return pending;
}
