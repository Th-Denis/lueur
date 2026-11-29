/**
 * Durées minimales des réponses d'authentification, contre l'énumération de
 * comptes par le temps de réponse (relecture de sécurité 3b, B1 ; règle 12).
 *
 * Problème : GoTrue ne fait pas le même travail selon que le compte existe ou
 * non (envoi d'un email par SMTP, calcul bcrypt). Même avec des messages
 * identiques, la DURÉE de la réponse trahirait l'existence du compte.
 *
 * Décision de Thibaut (2026-11-29) : une durée plancher fixe, supérieure au
 * temps normal des deux chemins :
 * - 1 s pour tout refus de connexion (bcrypt seulement si le compte existe) ;
 * - 2,5 s pour l'inscription, le lien magique et la réinitialisation (envoi
 *   SMTP seulement si le compte existe ou est nouveau).
 * Pourquoi pas un envoi après la réponse (`after()`) : le flux PKCE pose son
 * cookie vérificateur pendant l'appel à GoTrue ; après la réponse, ce cookie
 * ne pourrait plus être posé et le lien reçu ne s'ouvrirait jamais.
 *
 * Limites assumées (ADR 0009, SECURITY.md) :
 * - un envoi SMTP plus lent que le plancher de 2,5 s redevient mesurable ;
 *   l'événement technique `auth_timing_floor_exceeded` le signale ;
 * - seuls les refus de connexion attendent : une connexion réussie exige le
 *   bon mot de passe et ne révèle donc rien de plus ;
 * - une exception inattendue attend aussi le plancher avant de remonter.
 */

import { reportTechnicalEvent } from '../../../server/observability/technical-events';

/** Plancher des refus de connexion, en millisecondes. */
export const SIGN_IN_REFUSAL_MINIMUM_MS = 1000;

/** Plancher des demandes par email (inscription, lien, réinitialisation). */
export const EMAIL_REQUEST_MINIMUM_MS = 2500;

/** Port : horloge et attente (injectables pour les tests unitaires). */
export interface Timing {
  /** Heure courante, en millisecondes (horloge monotone de préférence). */
  now(): number;
  /** Attend la durée donnée, en millisecondes. */
  sleep(milliseconds: number): Promise<void>;
  /**
   * Signale qu'un traitement a dépassé son plancher : la durée redevient
   * alors mesurable (relecture 3b, 2e passe, N2). Aucun argument : on ne
   * transmet ni la durée ni l'opération, pour ne rien révéler.
   */
  reportFloorExceeded(): void;
}

/**
 * Horloge réelle du serveur.
 * Pourquoi `performance.now()` : horloge monotone, insensible aux corrections
 * de l'heure système qui fausseraient la durée mesurée.
 */
export const SYSTEM_TIMING: Timing = {
  now: () => performance.now(),
  sleep: (milliseconds) =>
    new Promise((resolve) => {
      setTimeout(resolve, milliseconds);
    }),
  reportFloorExceeded: () => {
    reportTechnicalEvent('warn', 'auth_timing_floor_exceeded');
  },
};

/**
 * Attend que la durée minimale se soit écoulée depuis le début du traitement.
 *
 * @param timing - Horloge.
 * @param startedAt - Début du traitement (`timing.now()`).
 * @param minimumMs - Durée minimale de la réponse.
 * @example
 * ```ts
 * const startedAt = timing.now();
 * // … traitement …
 * await waitForMinimumDuration(timing, startedAt, SIGN_IN_REFUSAL_MINIMUM_MS);
 * ```
 */
export async function waitForMinimumDuration(
  timing: Timing,
  startedAt: number,
  minimumMs: number,
): Promise<void> {
  const remaining = minimumMs - (timing.now() - startedAt);
  if (remaining > 0) {
    await timing.sleep(remaining);
  } else {
    timing.reportFloorExceeded();
  }
}
