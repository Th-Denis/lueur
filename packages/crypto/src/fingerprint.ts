/**
 * Empreintes de sécurité des clés publiques (specs, section 4, « Vérification
 * des clés » : « code court ou QR comparable en personne, pour empêcher un
 * serveur malveillant de substituer une clé publique »).
 *
 * Construction :
 * - empreinte d'un utilisateur = BLAKE2b-256(« lueur/fingerprint/v1 »,
 *   identifiant du compte, clé publique X25519, clé publique Ed25519), chaque
 *   champ préfixé de sa longueur ;
 * - code affiché = 6 groupes de 5 chiffres, chacun tiré de 5 octets de
 *   l'empreinte (valeur sur 40 bits modulo 100 000), soit ≈ 99 bits ;
 * - numéro de sécurité d'un couple = les deux codes triés puis concaténés
 *   (60 chiffres) : identique sur les deux appareils.
 *
 * Pourquoi l'identifiant du compte (relecture de sécurité, N8) : un compte qui
 * recopierait les clés publiques d'un autre n'afficherait pas le même code
 * (attaque par « partage de clé inconnue »).
 *
 * Pourquoi ≈ 99 bits suffisent sans itérations : trouver une autre paire de
 * clés au même code demanderait de l'ordre de 2^99 essais.
 *
 * Documentation BLAKE2b : https://doc.libsodium.org/hashing/generic_hashing
 */
import { assertCanonicalUuid, concatBytes, lengthPrefixed, utf8 } from './bytes';
import { DOMAIN, HASH_BYTES } from './constants';
import { guardSodium } from './errors';
import { assertUserPublicKeys, type UserPublicKeys } from './keys';
import type { SodiumBackend } from './sodium/sodium-backend';

/** Nombre de groupes de chiffres d'une empreinte. */
const FINGERPRINT_GROUPS = 6;
/** Octets utilisés par groupe (40 bits, exactement représentables en JavaScript). */
const BYTES_PER_GROUP = 5;
/** Chiffres par groupe. */
const DIGITS_PER_GROUP = 5;

/** Identité publique d'un utilisateur : son compte et ses clés publiques. */
export interface UserIdentity {
  /** Identifiant du compte (UUID canonique). */
  readonly userId: string;
  /** Clés publiques publiées par ce compte. */
  readonly publicKeys: UserPublicKeys;
}

/** Empreinte de sécurité d'un utilisateur. */
export interface KeyFingerprint {
  /** Empreinte brute (32 octets), pour un code QR. */
  readonly bytes: Uint8Array;
  /** Six groupes de cinq chiffres, pour une comparaison à voix haute. */
  readonly groups: readonly string[];
}

/**
 * Calcule l'empreinte de sécurité des clés publiques d'un utilisateur.
 *
 * @param sodium - Implémentation libsodium de la plateforme.
 * @param identity - Compte et clés publiques de l'utilisateur.
 * @returns L'empreinte brute et ses groupes de chiffres.
 * @throws {CryptoError} `INVALID_INPUT` si l'identifiant ou une clé est mal formé.
 * @example
 * ```ts
 * crypto.computeKeyFingerprint({ userId, publicKeys }).groups.join(' '); // « 12345 67890 … »
 * ```
 */
export function computeKeyFingerprint(
  sodium: SodiumBackend,
  identity: UserIdentity,
): KeyFingerprint {
  const { userId, publicKeys } = identity;
  assertCanonicalUuid(userId, 'Identifiant d’utilisateur');
  assertUserPublicKeys(publicKeys);
  // crypto_generichash (BLAKE2b-256) du message séparé par domaine.
  const bytes = guardSodium(
    () =>
      sodium.genericHash(
        HASH_BYTES,
        concatBytes(
          lengthPrefixed(utf8(DOMAIN.fingerprint)),
          lengthPrefixed(utf8(userId)),
          lengthPrefixed(publicKeys.encryptionPublicKey),
          lengthPrefixed(publicKeys.signingPublicKey),
        ),
      ),
    'Échec du calcul de l’empreinte de sécurité.',
  );
  const groups: string[] = [];
  for (let group = 0; group < FINGERPRINT_GROUPS; group += 1) {
    // Lecture gros-boutiste de 5 octets dans un nombre JavaScript (40 bits <
    // 2^53 : aucune perte de précision).
    let value = 0;
    for (const byte of bytes.subarray(group * BYTES_PER_GROUP, (group + 1) * BYTES_PER_GROUP)) {
      value = value * 256 + byte;
    }
    groups.push(String(value % 10 ** DIGITS_PER_GROUP).padStart(DIGITS_PER_GROUP, '0'));
  }
  return { bytes, groups };
}

/**
 * Calcule le numéro de sécurité d'un couple d'utilisateurs : le même sur les
 * deux appareils, quel que soit celui qui l'affiche.
 *
 * @param sodium - Implémentation libsodium de la plateforme.
 * @param mine - Mon identité publique.
 * @param theirs - L'identité publique du contact.
 * @returns Douze groupes de cinq chiffres (60 chiffres).
 * @throws {CryptoError} `INVALID_INPUT` si un identifiant ou une clé est mal formé.
 */
export function computeSafetyNumber(
  sodium: SodiumBackend,
  mine: UserIdentity,
  theirs: UserIdentity,
): readonly string[] {
  const codes = [computeKeyFingerprint(sodium, mine), computeKeyFingerprint(sodium, theirs)].map(
    (fingerprint) => fingerprint.groups,
  );
  // Tri des deux codes complets : l'ordre ne dépend pas de qui calcule.
  codes.sort((a, b) => (a.join('') < b.join('') ? -1 : 1));
  return codes.flat();
}
