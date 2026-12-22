/**
 * Comparaison en temps constant d'un secret partagé entre deux serveurs
 * (ADR 0052, D2 : Edge Function de révélation réservée au serveur du site).
 *
 * Rôle : dire si la valeur présentée par un appelant (en-tête HTTP) est
 * exactement le secret attendu, sans que le temps de réponse révèle quoi que
 * ce soit du secret : ni le nombre de premiers caractères justes (attaque
 * temporelle sur une comparaison `===`), ni sa longueur.
 *
 * Méthode (« double HMAC », recommandée par l'OWASP et décrite par Brad Hill,
 * « Double HMAC Verification », iSEC Partners, 2011) :
 * 1. une clé HMAC-SHA-256 aléatoire et éphémère est tirée à chaque appel ;
 * 2. l'empreinte du secret attendu est calculée avec cette clé ;
 * 3. `crypto.subtle.verify` recalcule l'empreinte de la valeur présentée et
 *    la compare à la première, en temps constant (implémentation de la
 *    plateforme). Les deux empreintes font toujours 32 octets : la longueur
 *    du secret n'influence pas la comparaison, et la clé inconnue de
 *    l'attaquant rend l'éventuelle fuite temporelle du calcul inexploitable.
 *
 * Pourquoi l'API Web Crypto plutôt que libsodium (écart à la lettre de la
 * règle 2, validé par Thibaut, ADR 0052 D2, précédent de l'ADR 0004) : ce
 * module tourne dans le runtime Deno des Edge Functions, qui n'embarque pas
 * libsodium ; le vendoriser y ajouterait plusieurs centaines de Ko de
 * WebAssembly à chaque démarrage à froid, pour une simple comparaison. Ce
 * n'est pas une primitive maison : HMAC-SHA-256, l'aléa de la clé et la
 * vérification en temps constant sont fournis par la plateforme (Deno, Node,
 * navigateurs), seul l'assemblage documenté ci-dessus est écrit ici.
 *
 * Pourquoi une entrée séparée (`@lueur/crypto/shared-secret`) : l'entrée
 * principale de ce paquet n'utilise aucune API Web (elle doit fonctionner sous
 * React Native) ; ce module, lui, dépend de `crypto.subtle` et de
 * `TextEncoder`. Il n'importe que `./errors` (sans aucune dépendance) : ni
 * libsodium, ni Node. Il est vendorisé en un seul fichier dans les Edge
 * Functions (`supabase/functions/_shared/vendor/shared-secret.js`).
 *
 * Références :
 * - OWASP, comparaison en temps constant :
 *   https://cheatsheetseries.owasp.org/cheatsheets/Cryptographic_Storage_Cheat_Sheet.html
 * - Web Crypto, `SubtleCrypto.verify` : https://www.w3.org/TR/WebCryptoAPI/#SubtleCrypto-method-verify
 * - HMAC : RFC 2104 ; SHA-256 : FIPS 180-4.
 */
import { CryptoError } from './errors';

/**
 * Longueur minimale du secret attendu, en caractères.
 * Pourquoi 32 : un secret tiré au hasard en base64 de 32 caractères porte
 * environ 192 bits d'entropie, hors de portée d'une recherche exhaustive. En
 * dessous, la configuration est jugée invalide et tout est refusé.
 */
export const MIN_SHARED_SECRET_LENGTH = 32;

/**
 * Longueur maximale acceptée (valeur présentée comme secret attendu), en
 * caractères. Pourquoi une borne : une valeur démesurée envoyée par un
 * attaquant ne doit pas coûter un calcul d'empreinte proportionnel à sa
 * taille ; aucun secret légitime n'approche cette taille.
 */
export const MAX_SHARED_SECRET_LENGTH = 1024;

/** Paramètres de la clé HMAC éphémère : HMAC avec SHA-256. */
const HMAC_PARAMETERS: HmacKeyGenParams = { name: 'HMAC', hash: 'SHA-256' };

/**
 * Indique si une chaîne a une longueur acceptable pour un secret partagé.
 *
 * @param value - Chaîne à contrôler.
 * @param minimumLength - Longueur minimale exigée.
 * @returns `true` si la longueur est dans les bornes.
 */
function hasAcceptableLength(value: string, minimumLength: number): boolean {
  return value.length >= minimumLength && value.length <= MAX_SHARED_SECRET_LENGTH;
}

/**
 * Compare, en temps constant, une valeur présentée par un appelant au secret
 * partagé attendu.
 *
 * Refus immédiats (sans calcul, donc hors temps constant : ils ne dépendent
 * que de la forme de la valeur présentée ou de la configuration, jamais du
 * contenu du secret) :
 * - valeur présentée qui n'est pas une chaîne, vide ou plus longue que
 *   `MAX_SHARED_SECRET_LENGTH` ;
 * - secret attendu plus court que `MIN_SHARED_SECRET_LENGTH` ou plus long que
 *   `MAX_SHARED_SECRET_LENGTH` : configuration invalide, échec fermé.
 *
 * Aucune valeur n'est journalisée ni incluse dans une erreur (règle 5).
 *
 * @param presented - Valeur reçue (par exemple un en-tête HTTP, `null` s'il
 *   est absent) ; de type inconnu, car elle vient de l'extérieur.
 * @param expected - Secret attendu, lu dans la configuration du serveur.
 * @returns `true` si et seulement si les deux valeurs sont identiques et la
 *   configuration valide.
 * @throws {CryptoError} `RANDOM_SOURCE_UNAVAILABLE` si l'environnement ne
 *   fournit pas l'API Web Crypto (`crypto.subtle`, qui porte aussi l'aléa de
 *   la clé) : aucun repli sur une comparaison non constante.
 * @example
 * ```ts
 * const trusted = await matchesSharedSecret(
 *   request.headers.get('x-lueur-reveal-secret'),
 *   configuration.callerSecret,
 * );
 * if (!trusted) return new Response(null, { status: 403 });
 * ```
 */
export async function matchesSharedSecret(presented: unknown, expected: string): Promise<boolean> {
  // Configuration invalide (secret absent, trop court ou démesuré) : tout est
  // refusé. Vérifié en premier pour qu'aucune valeur, même juste, ne passe.
  if (!hasAcceptableLength(expected, MIN_SHARED_SECRET_LENGTH)) {
    return false;
  }

  // Valeur présentée mal formée : refus sans calcul. Une chaîne vide est
  // refusée par la borne minimale de 1.
  if (typeof presented !== 'string' || !hasAcceptableLength(presented, 1)) {
    return false;
  }

  // Récupère l'API Web Crypto globale. Les types la déclarent toujours
  // présente ; on la relit comme optionnelle pour vérifier sa présence à
  // l'exécution (environnement exotique).
  const subtle = (globalThis as { crypto?: { subtle?: SubtleCrypto } }).crypto?.subtle;

  // Sans Web Crypto, on échoue franchement : jamais de repli sur `===`.
  if (subtle === undefined) {
    throw new CryptoError(
      'RANDOM_SOURCE_UNAVAILABLE',
      'API Web Crypto indisponible dans cet environnement.',
    );
  }

  // Encodeur UTF-8 : HMAC travaille sur des octets. Un caractère non ASCII
  // donne plusieurs octets, ce qui ne change rien à l'égalité recherchée
  // (l'encodage UTF-8 d'une chaîne est unique).
  const encoder = new TextEncoder();

  // Tire une clé HMAC-SHA-256 aléatoire (CSPRNG de la plateforme), propre à
  // cet appel et non exportable : l'attaquant ne la connaît jamais, donc ne
  // peut pas prédire les empreintes comparées.
  const key = await subtle.generateKey(HMAC_PARAMETERS, false, ['sign', 'verify']);

  // Calcule l'empreinte (32 octets) du secret attendu sous cette clé.
  const expectedMac = await subtle.sign('HMAC', key, encoder.encode(expected));

  // Recalcule l'empreinte de la valeur présentée sous la même clé et la
  // compare à `expectedMac` en temps constant (garantie de la plateforme).
  // Égalité des empreintes ⇔ égalité des valeurs (résistance aux collisions
  // de HMAC-SHA-256).
  return subtle.verify('HMAC', key, expectedMac, encoder.encode(presented));
}
