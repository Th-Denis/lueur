/**
 * Vérification signée des clés d'un contact (étape 4c, ADR 0013).
 *
 * Rôle : après avoir comparé en personne le numéro de sécurité d'un contact
 * (`computeSafetyNumber`), le propriétaire SIGNE, sur son appareil et avec sa
 * clé Ed25519, l'affirmation « j'ai vérifié que ce compte a ces clés
 * publiques ». Le serveur ne fait que stocker cette signature. À chaque
 * affichage, l'appareil la revérifie avec la clé publique de signature lue
 * dans son coffre local, jamais avec une clé fournie par le serveur.
 *
 * Pourquoi signer plutôt que stocker un simple booléen « vérifié » : un
 * serveur malveillant pourrait mettre le booléen à vrai après avoir substitué
 * une clé publique, exactement l'attaque que l'empreinte doit déjouer
 * (specs, section 4). Sans la clé privée du propriétaire, il ne peut pas
 * produire une signature valide pour une autre clé.
 *
 * Message signé (champs préfixés de leur longueur, aucune ambiguïté) :
 * étiquette de domaine `lueur/contact-verification/v1`, identifiant du
 * propriétaire, identifiant du contact, clé publique X25519 du contact, clé
 * publique Ed25519 du contact.
 * - Pourquoi l'étiquette : la signature ne peut jamais servir de signature
 *   d'item ni de défi d'appareil (et inversement).
 * - Pourquoi l'identifiant du propriétaire : la vérification de A ne peut pas
 *   être recopiée comme vérification d'un autre compte.
 * - Pourquoi l'identifiant ET les deux clés du contact (comme l'empreinte,
 *   relecture de sécurité N8 de l'étape 2) : la signature ne vaut que pour ce
 *   compte avec ces clés-là ; si le contact change de clés, ou si le serveur
 *   en substitue une, la vérification cesse d'être valable (alerte de
 *   changement de clé).
 *
 * Documentation : https://doc.libsodium.org/public-key_cryptography/public-key_signatures
 */
import { assertCanonicalUuid, assertLength, concatBytes, lengthPrefixed, utf8 } from './bytes';
import {
  DOMAIN,
  SIGN_PRIVATE_KEY_BYTES,
  SIGN_PUBLIC_KEY_BYTES,
  SIGNATURE_BYTES,
} from './constants';
import { CryptoError, guardSodium } from './errors';
import type { UserIdentity } from './fingerprint';
import { assertUserPublicKeys } from './keys';
import type { SodiumBackend } from './sodium/sodium-backend';

/** Affirmation signée : « le compte `ownerId` a vérifié l'identité `contact` ». */
export interface ContactVerificationStatement {
  /** Identifiant du compte qui vérifie (UUID canonique). */
  readonly ownerId: string;
  /** Compte et clés publiques du contact, tels que comparés en personne. */
  readonly contact: UserIdentity;
}

/**
 * Construit le message canonique signé pour une vérification de contact.
 *
 * Exportée pour les tests (vecteurs du message canonique) ; les applications
 * passent par `signContactVerification` et `verifyContactVerification`.
 *
 * @param statement - Affirmation à signer.
 * @returns Les octets exacts signés.
 * @throws {CryptoError} `INVALID_INPUT` si un identifiant ou une clé est mal
 *   formé, ou si le propriétaire et le contact sont le même compte.
 * @example
 * ```ts
 * const message = encodeContactVerification({ ownerId, contact: { userId, publicKeys } });
 * ```
 */
export function encodeContactVerification(statement: ContactVerificationStatement): Uint8Array {
  const { ownerId, contact } = statement;
  // Identifiants au format canonique : une seule écriture possible par
  // valeur, donc un seul message pour un même couple de comptes.
  assertCanonicalUuid(ownerId, 'Identifiant du propriétaire');
  assertCanonicalUuid(contact.userId, 'Identifiant du contact');
  // On ne vérifie pas son propre compte : ce message n'a pas de sens et ne
  // doit jamais être signé (relecture 4c, N3).
  if (ownerId === contact.userId) {
    throw new CryptoError('INVALID_INPUT', 'Le propriétaire et le contact sont le même compte.');
  }
  // Tailles exactes des deux clés publiques (32 octets chacune).
  assertUserPublicKeys(contact.publicKeys);
  // Chaque champ préfixé de sa longueur : aucune concaténation ambiguë, donc
  // aucune signature transposable d'un couple (propriétaire, contact) à un
  // autre.
  return concatBytes(
    lengthPrefixed(utf8(DOMAIN.contactVerification)),
    lengthPrefixed(utf8(ownerId)),
    lengthPrefixed(utf8(contact.userId)),
    lengthPrefixed(contact.publicKeys.encryptionPublicKey),
    lengthPrefixed(contact.publicKeys.signingPublicKey),
  );
}

/**
 * Signe la vérification des clés d'un contact (sur l'appareil du
 * propriétaire, après comparaison du numéro de sécurité).
 *
 * @param sodium - Implémentation libsodium.
 * @param statement - Propriétaire, contact et clés publiques vérifiées.
 * @param ownerSigningPrivateKey - Clé privée Ed25519 du propriétaire
 *   (64 octets), jamais transmise.
 * @returns La signature détachée (64 octets), à confier au serveur.
 * @throws {CryptoError} `INVALID_INPUT` si un champ ou la clé est mal formé ;
 *   `OPERATION_FAILED` si libsodium échoue.
 * @example
 * ```ts
 * const signature = signContactVerification(sodium, { ownerId, contact }, keys.signing.privateKey);
 * ```
 */
export function signContactVerification(
  sodium: SodiumBackend,
  statement: ContactVerificationStatement,
  ownerSigningPrivateKey: Uint8Array,
): Uint8Array {
  // Clé privée Ed25519 de libsodium : 64 octets (graine puis clé publique).
  assertLength(ownerSigningPrivateKey, SIGN_PRIVATE_KEY_BYTES, 'Clé privée de signature');
  // Message reconstruit à l'identique de celui que vérifiera l'appareil.
  const message = encodeContactVerification(statement);
  // crypto_sign_detached : signature Ed25519 déterministe du message canonique.
  // guardSodium : une erreur de la bibliothèque devient une CryptoError sans
  // détail (jamais de clé dans un message d'erreur, règle 5).
  return guardSodium(
    () => sodium.signDetached(message, ownerSigningPrivateKey),
    'Échec de la signature de la vérification.',
  );
}

/**
 * Vérifie la signature d'une vérification de contact, reçue du serveur.
 *
 * Ne lève jamais pour une signature reçue : le serveur n'est pas digne de
 * confiance ici, sa réponse peut avoir n'importe quelle forme, et le seul
 * résultat utile est « valide » ou non. Toute erreur vaut « non vérifié »
 * (échec fermé).
 *
 * @param sodium - Implémentation libsodium.
 * @param statement - Propriétaire (compte de la session) et clés ACTUELLES du
 *   contact, telles que reçues du serveur.
 * @param signature - Signature stockée par le serveur (forme quelconque).
 * @param ownerSigningPublicKey - Clé publique Ed25519 du propriétaire, lue
 *   dans le COFFRE LOCAL de l'appareil, jamais dans une réponse du serveur
 *   (sinon le serveur pourrait signer avec une clé à lui).
 * @returns `true` uniquement si la signature est valide pour ce propriétaire,
 *   ce contact et exactement ces clés.
 * @throws {CryptoError} `INVALID_INPUT` si la clé publique du propriétaire
 *   (venue du coffre local) est mal formée : erreur de programmation, pas une
 *   donnée du serveur.
 * @example
 * ```ts
 * const verified = verifyContactVerification(sodium, { ownerId, contact }, signature, localKeys.signing.publicKey);
 * ```
 */
export function verifyContactVerification(
  sodium: SodiumBackend,
  statement: ContactVerificationStatement,
  signature: unknown,
  ownerSigningPublicKey: Uint8Array,
): boolean {
  // La clé du propriétaire vient du coffre local : une forme inattendue est
  // une erreur de programmation, d'où l'exception.
  assertLength(ownerSigningPublicKey, SIGN_PUBLIC_KEY_BYTES, 'Clé publique de signature');
  // La signature vient du serveur : toute forme inattendue vaut « invalide ».
  if (!(signature instanceof Uint8Array) || signature.length !== SIGNATURE_BYTES) {
    return false;
  }
  let message: Uint8Array;
  try {
    // Les identifiants et les clés du contact viennent aussi du serveur : une
    // forme inattendue vaut « non vérifié », sans exception exploitable.
    message = encodeContactVerification(statement);
  } catch {
    return false;
  }
  try {
    // crypto_sign_verify_detached : vérification Ed25519 stricte ; renvoie
    // false (ne lève pas) pour une signature invalide.
    return sodium.verifyDetached(signature, message, ownerSigningPublicKey);
  } catch {
    // Échec inattendu de la bibliothèque : refus (échec fermé), sans détail.
    return false;
  }
}
