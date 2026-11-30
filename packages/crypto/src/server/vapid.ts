/**
 * Jeton VAPID des notifications web push (étape 7b-2, ADR 0021, D1).
 *
 * VAPID (RFC 8292) : le serveur prouve au service de push du navigateur
 * (Google, Mozilla, Apple, Microsoft) que l'envoi vient de lui, par un jeton
 * JWT signé ECDSA P-256 avec SHA-256 (ES256, RFC 7518, section 3.4), joint en
 * `Authorization: vapid t=<jeton>, k=<clé publique>`.
 *
 * **Exception à la règle 2, validée par Thibaut le 2026-11-30** : libsodium ne
 * fournit pas P-256 (seulement Ed25519 et X25519) ; la signature est donc
 * faite par `node:crypto` (OpenSSL), implémentation standard, jamais une
 * primitive maison, sans aucune dépendance ajoutée. Portée exacte : ce
 * fichier seulement (`packages/crypto/src/server`, jamais importé par le
 * navigateur ni par le mobile), pour tirer une paire de clés VAPID, vérifier
 * leur appariement et signer ce jeton. Rien d'autre : la clé VAPID ne protège
 * aucune donnée d'utilisateur (les notifications n'ont aucun contenu, aucun
 * chiffrement RFC 8291 n'est fait) ; volée, elle permettrait seulement
 * d'envoyer des notifications vides aux abonnés.
 *
 * Formats (ceux du standard et des navigateurs) :
 * - clé publique : point P-256 non compressé (65 octets, `0x04 ‖ x ‖ y`), en
 *   base64url : c'est l'`applicationServerKey` donnée au navigateur ;
 * - clé privée : scalaire de 32 octets, en base64url.
 *
 * Aucune valeur de clé n'apparaît dans un message d'erreur (règle 5) : seuls
 * le nom de la valeur et la nature du défaut y figurent.
 *
 * Documentation (pas de libsodium ici, par construction) :
 * - VAPID : https://www.rfc-editor.org/rfc/rfc8292 ;
 * - ES256 et JWK EC : https://www.rfc-editor.org/rfc/rfc7518 ;
 * - `sign` : https://nodejs.org/api/crypto.html#cryptosignalgorithm-data-key-callback ;
 * - `createECDH` : https://nodejs.org/api/crypto.html#cryptocreateecdhcurvename ;
 * - `createPrivateKey` (JWK) : https://nodejs.org/api/crypto.html#cryptocreateprivatekeykey
 */
import { createECDH, createPrivateKey, sign, type KeyObject } from 'node:crypto';

import { CryptoError } from '../errors';

/** Taille d'une clé publique P-256 non compressée (`0x04 ‖ x ‖ y`). */
const PUBLIC_KEY_BYTES = 65;
/** Taille d'une clé privée P-256 (scalaire). */
const PRIVATE_KEY_BYTES = 32;
/** Taille d'une coordonnée du point. */
const COORDINATE_BYTES = 32;
/**
 * Durée de validité d'un jeton : 12 h. RFC 8292, section 2 : au plus 24 h ;
 * la marge absorbe un écart d'horloge avec le service de push, qui refuse un
 * `exp` trop lointain.
 */
const TOKEN_LIFETIME_SECONDS = 12 * 3600;
/**
 * Forme d'un sujet VAPID : adresse de contact de l'émetteur (RFC 8292,
 * section 2.1). Même expression que la validation de `LUEUR_VAPID_SUBJECT`
 * dans la configuration du serveur web : une valeur acceptée au démarrage
 * l'est aussi ici.
 */
const SUBJECT_PATTERN = /^(mailto:[^\s@]+@[^\s@]+|https:\/\/[^\s]+)$/;

/** Clés VAPID, telles que la configuration les fournit (base64url). */
export interface VapidKeys {
  /** Point P-256 non compressé (65 octets). */
  readonly publicKey: string;
  /** Scalaire P-256 (32 octets). */
  readonly privateKey: string;
}

/** Émetteur VAPID prêt à signer, la clé privée restant interne. */
export interface VapidSigner {
  /** Clé publique (base64url), à donner au navigateur. */
  readonly publicKey: string;
  /**
   * Construit l'en-tête `Authorization` d'un envoi.
   *
   * @param endpoint - Adresse de l'abonnement (déjà validée par l'appelant,
   *   liste fermée des services de push).
   * @param nowSeconds - Heure du serveur, en secondes (jamais celle d'un
   *   client).
   * @returns `vapid t=<jeton>, k=<clé publique>`.
   * @throws {TypeError} si `endpoint` n'est pas une URL absolue (impossible
   *   après la validation de l'appelant).
   */
  readonly authorization: (endpoint: string, nowSeconds: number) => string;
}

/**
 * Décode un base64url strict (sans remplissage) de taille donnée.
 *
 * @param value - Texte.
 * @param length - Taille attendue.
 * @param label - Nom de la valeur, pour l'erreur (jamais la valeur).
 * @returns Les octets.
 * @throws {CryptoError} `INVALID_INPUT` pour toute autre forme.
 */
function decodeBase64Url(value: string, length: number, label: string): Buffer {
  // Alphabet base64url seul, sans `=` : `Buffer.from` ignorerait sans bruit
  // tout caractère étranger et décoderait une valeur tronquée.
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new CryptoError('INVALID_INPUT', `${label} : base64url attendu.`);
  }
  const bytes = Buffer.from(value, 'base64url');
  // Taille exacte, puis réencodage identique : refuse une forme non
  // canonique (bits de remplissage non nuls dans le dernier caractère), qui
  // donnerait les mêmes octets sous deux textes différents.
  if (bytes.length !== length || bytes.toString('base64url') !== value) {
    throw new CryptoError('INVALID_INPUT', `${label} : taille ou forme inattendue.`);
  }
  return bytes;
}

/**
 * Importe la clé privée et vérifie qu'elle correspond à la clé publique.
 *
 * Pourquoi vérifier : deux variables de configuration mal appariées
 * donneraient des envois tous refusés, sans bruit ; mieux vaut échouer au
 * démarrage.
 *
 * @param keys - Clés en base64url.
 * @returns La clé privée importée.
 * @throws {CryptoError} `INVALID_INPUT` si une clé est mal formée ou si elles
 *   ne correspondent pas.
 */
function importVapidPrivateKey(keys: VapidKeys): KeyObject {
  const publicKey = decodeBase64Url(keys.publicKey, PUBLIC_KEY_BYTES, 'Clé publique VAPID');
  const privateKey = decodeBase64Url(keys.privateKey, PRIVATE_KEY_BYTES, 'Clé privée VAPID');
  // Préfixe 0x04 : point non compressé (SEC 1, section 2.3.3), seule forme
  // qu'acceptent les navigateurs pour `applicationServerKey`.
  if (publicKey[0] !== 0x04) {
    throw new CryptoError('INVALID_INPUT', 'Clé publique VAPID : point non compressé attendu.');
  }
  // Clé publique recalculée depuis le scalaire (ECDH P-256 de Node) : elle
  // doit être exactement celle fournie. Un scalaire invalide (nul, hors de
  // l'ordre de la courbe) est refusé par OpenSSL.
  let derived: Buffer;
  try {
    // `prime256v1` : nom OpenSSL de P-256 (secp256r1).
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(privateKey);
    // Format par défaut : non compressé, comme la clé fournie.
    derived = ecdh.getPublicKey();
  } catch {
    // Erreur d'OpenSSL remplacée par un message fixe : l'originale pourrait
    // décrire la valeur refusée (règle 5).
    throw new CryptoError('INVALID_INPUT', 'Clé privée VAPID invalide.');
  }
  // Comparaison simple, non constante : les deux valeurs sont publiques (la
  // clé publique est donnée à tout navigateur), rien ne fuit par le temps.
  if (!derived.equals(publicKey)) {
    throw new CryptoError('INVALID_INPUT', 'Clés VAPID non appariées.');
  }
  // Import JWK (RFC 7518, section 6.2) pour la signature : `sign` attend un
  // `KeyObject`, et JWK est la seule forme d'import d'un scalaire brut sans
  // construire soi-même un DER (PKCS #8 ou SEC 1).
  const key = createPrivateKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      d: privateKey.toString('base64url'),
      x: publicKey.subarray(1, 1 + COORDINATE_BYTES).toString('base64url'),
      y: publicKey.subarray(1 + COORDINATE_BYTES).toString('base64url'),
    },
    format: 'jwk',
  });
  // Copie de travail du scalaire effacée : seul le `KeyObject` le garde
  // (relecture 7b-2, N7).
  privateKey.fill(0);
  return key;
}

/**
 * Encode un objet JSON en base64url (segment de JWT, RFC 7515, section 3).
 *
 * Pas de canonicalisation : le service de push vérifie la signature sur les
 * octets reçus, pas sur une forme normalisée ; l'ordre des clés importe peu.
 *
 * @param value - Objet (en-tête ou charge utile du jeton, aucune donnée
 *   d'utilisateur).
 * @returns Le segment.
 */
function jsonSegment(value: Record<string, string | number>): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

/**
 * Crée l'émetteur VAPID à partir des clés et du sujet de la configuration.
 *
 * @param keys - Clés en base64url.
 * @param subject - Contact de l'émetteur (`mailto:` ou `https:`), exigé par
 *   les services de push pour joindre l'opérateur en cas d'abus.
 * @returns L'émetteur ; la clé privée n'en sort pas.
 * @throws {CryptoError} `INVALID_INPUT` si les clés ou le sujet sont invalides.
 * @example
 * ```ts
 * const vapid = createVapidSigner({ publicKey, privateKey }, 'mailto:contact@example.org');
 * const header = vapid.authorization(endpoint, Math.floor(Date.now() / 1000));
 * ```
 */
export function createVapidSigner(keys: VapidKeys, subject: string): VapidSigner {
  // Sujet vérifié d'abord : il est public et n'a rien de secret à protéger.
  if (!SUBJECT_PATTERN.test(subject)) {
    throw new CryptoError('INVALID_INPUT', 'Sujet VAPID : mailto: ou https: attendu.');
  }
  // Import et appariement une seule fois, à la création : chaque envoi
  // réutilise la même `KeyObject`, gardée dans la fermeture.
  const privateKey = importVapidPrivateKey(keys);
  // En-tête JWS constant (RFC 7515, section 4.1), calculé une fois.
  const header = jsonSegment({ typ: 'JWT', alg: 'ES256' });
  // Objet gelé : un appelant ne peut pas remplacer `authorization` ni la clé
  // publique annoncée.
  return Object.freeze({
    publicKey: keys.publicKey,
    authorization(endpoint: string, nowSeconds: number): string {
      // Audience : l'origine du service de push (RFC 8292, section 2), sans
      // chemin : le jeton ne vaut que pour ce service, jamais pour un autre.
      const audience = new URL(endpoint).origin;
      // Charge utile minimale : audience, expiration, contact. Aucune donnée
      // d'utilisateur ni identifiant d'abonnement (règle 10).
      const payload = jsonSegment({
        aud: audience,
        exp: Math.floor(nowSeconds) + TOKEN_LIFETIME_SECONDS,
        sub: subject,
      });
      // Entrée signée du JWS compact : `en-tête.charge` (RFC 7515, section 5.1).
      const signingInput = `${header}.${payload}`;
      // ES256 : ECDSA P-256 sur SHA-256 ; signature au format JWS, r ‖ s de
      // 32 octets chacun (`ieee-p1363`), et non DER.
      const signature = sign('sha256', Buffer.from(signingInput, 'utf8'), {
        key: privateKey,
        dsaEncoding: 'ieee-p1363',
      }).toString('base64url');
      // Schéma `vapid` de RFC 8292, section 3 : jeton puis clé publique, que
      // le service compare à l'`applicationServerKey` de l'abonnement.
      return `vapid t=${signingInput}.${signature}, k=${keys.publicKey}`;
    },
  });
}

/**
 * Tire une nouvelle paire de clés VAPID (mise en place d'un environnement,
 * clés de test des e2e). Une paire par environnement : la changer invalide
 * tous les abonnements existants (voir SECURITY.md, rotation).
 *
 * @returns Les clés en base64url.
 * @throws {Error} si OpenSSL ne peut pas tirer de clé (source d'aléa du
 *   système indisponible), propagée telle quelle.
 * @example
 * ```ts
 * const { publicKey, privateKey } = generateVapidKeys();
 * ```
 */
export function generateVapidKeys(): VapidKeys {
  const ecdh = createECDH('prime256v1');
  // Tirage par OpenSSL, avec l'aléa du système.
  ecdh.generateKeys();
  // Scalaire sur 32 octets exactement, complété à gauche par des zéros :
  // `getPrivateKey` renvoie le nombre sans ses octets de tête nuls (environ
  // une fois sur 256), alors que le format attendu est de taille fixe.
  const scalar = Buffer.alloc(PRIVATE_KEY_BYTES);
  const raw = ecdh.getPrivateKey();
  raw.copy(scalar, PRIVATE_KEY_BYTES - raw.length);
  // Point non compressé (format par défaut de `getPublicKey`).
  return {
    publicKey: ecdh.getPublicKey().toString('base64url'),
    privateKey: scalar.toString('base64url'),
  };
}
