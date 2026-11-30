/**
 * Comparaison d'un secret d'appel interne (étape 7b-1, ADR 0020, D1).
 *
 * Rôle : vérifier le secret présenté par le planificateur à la route interne
 * des notifications (`Authorization: Bearer …`) sans fuite temporelle : ni la
 * longueur, ni le nombre de caractères corrects ne doivent se mesurer.
 *
 * Construction : les deux valeurs (UTF-8) sont réduites par BLAKE2b-256
 * (`crypto_generichash`, avec une étiquette de domaine), puis les deux
 * empreintes de 32 octets sont comparées à temps constant
 * (`timingSafeEqual` de Node). Pourquoi hacher d'abord : `timingSafeEqual`
 * exige deux tampons de même taille ; comparer les longueurs avant
 * trahirait celle du secret.
 *
 * Documentation BLAKE2b : https://doc.libsodium.org/hashing/generic_hashing
 */
import { timingSafeEqual } from 'node:crypto';

import { concatBytes, lengthPrefixed, utf8 } from '../bytes';
import { HASH_BYTES } from '../constants';
import { guardSodium } from '../errors';
import type { SodiumBackend } from '../sodium/sodium-backend';

/** Étiquette de domaine : ces empreintes ne servent qu'à cette comparaison. */
const BEARER_SECRET_DOMAIN = 'lueur/bearer-secret/v1';

/** Longueur maximale acceptée d'un secret présenté (borne le calcul). */
const MAX_PRESENTED_LENGTH = 512;

/**
 * Empreinte d'un secret, pour la seule comparaison.
 *
 * Pourquoi BLAKE2b sans clé : l'empreinte ne sert qu'à ramener deux valeurs à
 * la même taille avant `timingSafeEqual` ; elle n'est ni stockée ni transmise,
 * une clé n'ajouterait rien.
 *
 * @param sodium - Implémentation libsodium.
 * @param value - Secret (UTF-8).
 * @returns L'empreinte de 32 octets.
 * @throws {CryptoError} `OPERATION_FAILED` si libsodium échoue.
 */
function digest(sodium: SodiumBackend, value: string): Uint8Array {
  // BLAKE2b-256 sans clé (`crypto_generichash` de libsodium).
  return guardSodium(
    () =>
      sodium.genericHash(
        HASH_BYTES,
        // Étiquette puis valeur, chacune préfixée de sa longueur : aucune
        // ambiguïté de découpage.
        concatBytes(lengthPrefixed(utf8(BEARER_SECRET_DOMAIN)), lengthPrefixed(utf8(value))),
      ),
    'Empreinte du secret d’appel impossible.',
  );
}

/**
 * Dit si le secret présenté est le secret attendu, à temps constant.
 *
 * @param sodium - Implémentation libsodium.
 * @param presented - Valeur reçue (non fiable).
 * @param expected - Secret de la configuration du serveur.
 * @returns `true` seulement pour deux valeurs identiques, non vides.
 * @throws {CryptoError} `OPERATION_FAILED` si libsodium échoue pendant le
 *   calcul des empreintes.
 * @example
 * ```ts
 * matchesBearerSecret(sodium, tokenFromHeader, environment.LUEUR_NOTIFICATION_DISPATCH_SECRET);
 * ```
 */
export function matchesBearerSecret(
  sodium: SodiumBackend,
  presented: unknown,
  expected: string,
): boolean {
  // Refus immédiats, hors temps constant : ils ne dépendent que de la valeur
  // présentée (connue de l'appelant) ou d'un secret vide (configuration
  // invalide), jamais du contenu du secret attendu ; ils ne lui apprennent
  // donc rien. La borne de longueur (en unités UTF-16) évite de hacher une
  // valeur arbitrairement longue.
  if (
    typeof presented !== 'string' ||
    presented.length === 0 ||
    presented.length > MAX_PRESENTED_LENGTH ||
    expected.length === 0
  ) {
    return false;
  }
  // Deux empreintes de 32 octets, comparées sans court-circuit
  // (`timingSafeEqual` de Node, https://nodejs.org/api/crypto.html#cryptotimingsafeequala-b) :
  // le temps ne dépend ni de la longueur du secret, ni du premier octet qui
  // diffère.
  return timingSafeEqual(digest(sodium, presented), digest(sodium, expected));
}
