/**
 * Vérification d'un nouveau mot de passe contre les fuites connues (Have I
 * Been Pwned, k-anonymité ; specs 7 bis).
 *
 * Décision de Thibaut (2026-11-29, ADR 0009) : refus OUVERT. Si le service ne
 * répond pas en 2 secondes ou répond en erreur, le mot de passe est accepté
 * (le minimum de 12 caractères reste imposé) et l'indisponibilité est comptée
 * par un événement technique anonyme. Pourquoi : une panne d'un service tiers
 * ne doit pas empêcher toute inscription.
 *
 * Confidentialité : seuls les 5 premiers caractères du SHA-1 quittent le
 * serveur (calculés par `@lueur/crypto/server`) ; l'en-tête `Add-Padding`
 * masque la taille de la réponse ; ni le mot de passe, ni son empreinte, ni
 * le préfixe ne sont journalisés.
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import type { ServerCrypto } from '@lueur/crypto/server';

import { reportTechnicalEvent } from '../observability/technical-events';

/** Délai maximal d'attente du service, en millisecondes. */
export const PWNED_PASSWORDS_TIMEOUT_MS = 2000;

/** Résultat de la vérification. */
export type PwnedPasswordVerdict = 'pwned' | 'not_found' | 'unavailable';

/** Port de la couche application : vérification des fuites connues. */
export interface PwnedPasswordChecker {
  /** Indique si le mot de passe figure dans une fuite connue. */
  check(password: string): Promise<PwnedPasswordVerdict>;
}

/** Dépendances de l'adaptateur (injectables pour les tests). */
export interface PwnedPasswordCheckerDependencies {
  /** Fonctions crypto du serveur (SHA-1 k-anonyme). */
  readonly serverCrypto: Pick<ServerCrypto, 'prepareHibpRangeQuery' | 'isSuffixInHibpRange'>;
  /** Adresse de base de l'API (sans « / » final). */
  readonly apiUrl: string;
  /** Implémentation de `fetch` (par défaut celle de Node). */
  readonly fetchImplementation?: typeof fetch;
}

/**
 * Crée l'adaptateur Have I Been Pwned.
 *
 * @param dependencies - Fonctions crypto, adresse de l'API, `fetch`.
 * @returns Le port `PwnedPasswordChecker`.
 * @example
 * ```ts
 * const verdict = await checker.check(password); // 'pwned' → refuser le mot de passe
 * ```
 */
export function createPwnedPasswordChecker(
  dependencies: PwnedPasswordCheckerDependencies,
): PwnedPasswordChecker {
  const fetchImplementation = dependencies.fetchImplementation ?? fetch;
  const baseUrl = dependencies.apiUrl.replace(/\/+$/, '');

  return {
    async check(password) {
      const { prefix, suffix } = dependencies.serverCrypto.prepareHibpRangeQuery(password);
      try {
        const response = await fetchImplementation(`${baseUrl}/range/${prefix}`, {
          headers: { 'Add-Padding': 'true', 'User-Agent': 'lueur-server' },
          signal: AbortSignal.timeout(PWNED_PASSWORDS_TIMEOUT_MS),
          // Jamais de cache partagé pour cette requête.
          cache: 'no-store',
          // Le préfixe d'empreinte ne suit jamais un hôte imprévu (ASVS 15.3.2).
          redirect: 'error',
        });
        if (!response.ok) {
          reportTechnicalEvent('warn', 'pwned_passwords_unavailable');
          return 'unavailable';
        }
        const body = await response.text();
        return dependencies.serverCrypto.isSuffixInHibpRange(body, suffix) ? 'pwned' : 'not_found';
      } catch {
        // Délai dépassé ou réseau indisponible : refus ouvert (décision de Thibaut).
        reportTechnicalEvent('warn', 'pwned_passwords_unavailable');
        return 'unavailable';
      }
    },
  };
}
