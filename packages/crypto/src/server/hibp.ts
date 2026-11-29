/**
 * Préparation de la requête Have I Been Pwned (k-anonymité) pour vérifier
 * qu'un mot de passe ne figure pas dans une fuite connue (specs, section
 * 7 bis, « Comptes et récupération »).
 *
 * Principe de la k-anonymité : on calcule le SHA-1 du mot de passe, on envoie
 * au service seulement les 5 premiers caractères hexadécimaux (le
 * « préfixe »), et le service renvoie tous les suffixes connus qui commencent
 * par ce préfixe (plusieurs centaines). La comparaison du suffixe se fait chez
 * nous : le service n'apprend ni le mot de passe ni son empreinte complète.
 *
 * EXCEPTION ÉTROITE À LA RÈGLE 2 (décision de Thibaut du 2026-11-29, ADR 0009) :
 * libsodium ne fournit pas SHA-1, imposé par l'API du service. On utilise
 * `createHash('sha1')` de Node, encapsulé ici, dans packages/crypto, et
 * uniquement côté serveur. SHA-1 ne sert ici qu'à calculer la clé de
 * recherche du service : il ne protège aucune donnée, ne signe rien et
 * n'authentifie rien. Ses faiblesses connues (collisions) sont sans effet sur
 * cet usage. L'empreinte n'est jamais stockée ni journalisée.
 *
 * Documentation : https://haveibeenpwned.com/API/v3#PwnedPasswords
 */
import { createHash } from 'node:crypto';

import { CryptoError } from '../errors';

/** Nombre de caractères hexadécimaux envoyés au service. */
export const HIBP_PREFIX_LENGTH = 5;

/** Requête préparée : préfixe à envoyer, suffixe à comparer localement. */
export interface HibpRangeQuery {
  /** 5 caractères hexadécimaux majuscules, envoyés au service. */
  readonly prefix: string;
  /** 35 caractères hexadécimaux majuscules, jamais envoyés ni journalisés. */
  readonly suffix: string;
}

/**
 * Prépare la requête k-anonyme pour un mot de passe.
 *
 * @param password - Mot de passe candidat (jamais journalisé).
 * @returns Le préfixe à envoyer et le suffixe à comparer.
 * @throws {CryptoError} `INVALID_INPUT` si le mot de passe n'est pas une chaîne
 *   non vide.
 * @example
 * ```ts
 * const { prefix, suffix } = prepareHibpRangeQuery(password);
 * // GET https://api.pwnedpasswords.com/range/${prefix}
 * ```
 */
export function prepareHibpRangeQuery(password: string): HibpRangeQuery {
  if (typeof password !== 'string' || password.length === 0) {
    throw new CryptoError('INVALID_INPUT', 'Mot de passe à vérifier invalide.');
  }
  // SHA-1 de l'encodage UTF-8, en hexadécimal majuscule (format du service).
  const digest = createHash('sha1').update(password, 'utf8').digest('hex').toUpperCase();
  return { prefix: digest.slice(0, HIBP_PREFIX_LENGTH), suffix: digest.slice(HIBP_PREFIX_LENGTH) };
}

/**
 * Indique si le suffixe figure dans la réponse du service.
 *
 * Format de la réponse : une ligne par suffixe, « SUFFIXE:NOMBRE ». Avec
 * l'en-tête `Add-Padding: true`, le service ajoute des lignes factices de
 * nombre 0, qu'on ignore (elles masquent la taille de la réponse sur le réseau).
 *
 * @param responseBody - Corps texte de la réponse du service.
 * @param suffix - Suffixe calculé par `prepareHibpRangeQuery`.
 * @returns `true` si le mot de passe figure dans au moins une fuite connue.
 * @example
 * ```ts
 * const pwned = isSuffixInHibpRange(await response.text(), suffix);
 * ```
 */
export function isSuffixInHibpRange(responseBody: string, suffix: string): boolean {
  const wanted = suffix.toUpperCase();
  for (const line of responseBody.split(/\r?\n/)) {
    const separator = line.indexOf(':');
    if (separator < 0) {
      continue;
    }
    const candidate = line.slice(0, separator).trim().toUpperCase();
    const count = Number.parseInt(line.slice(separator + 1).trim(), 10);
    if (candidate === wanted && count > 0) {
      return true;
    }
  }
  return false;
}
