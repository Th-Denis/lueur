/**
 * Lecture des indicateurs de sauvegarde d'une passkey (ADR 0045).
 *
 * WebAuthn décrit chaque passkey par des « données d'authentificateur » :
 * 32 octets d'empreinte du domaine, puis un octet d'indicateurs. Deux d'entre
 * eux disent si la passkey est copiée hors de l'appareil (trousseau iCloud,
 * gestionnaire Google…) :
 * - BE (bit 3, « backup eligible ») : la passkey PEUT être synchronisée ;
 * - BS (bit 4, « backup state ») : elle l'EST en ce moment.
 *
 * Pourquoi c'est utile : une passkey synchronisée survit à la perte de
 * l'appareil, une passkey liée à l'appareil (Windows Hello local, clé
 * physique) non. Lueur ne dispense de noter la phrase de récupération que
 * dans le premier cas.
 *
 * Pourquoi ce n'est PAS un contrôle de sécurité : ces octets viennent du
 * navigateur et le serveur ne les vérifie pas (aucune attestation, ADR 0032,
 * D5). Ils ne servent qu'à choisir le parcours affiché à l'utilisateur ; un
 * navigateur qui mentirait ne tromperait que son propre utilisateur.
 */

/** Position de l'octet d'indicateurs (après l'empreinte SHA-256 du RP ID). */
const FLAGS_OFFSET = 32;
/** Indicateur BE : passkey synchronisable. */
const BACKUP_ELIGIBLE = 0x08;
/** Indicateur BS : passkey synchronisée. */
const BACKUP_STATE = 0x10;

/**
 * Indique si une passkey est synchronisée hors de l'appareil, d'après ses
 * données d'authentificateur.
 *
 * Réponse prudente : `false` si les données sont trop courtes, ou si BS est
 * levé sans BE (combinaison interdite par la norme, donc suspecte).
 *
 * @param authenticatorData - Données d'authentificateur (création ou lecture).
 * @returns `true` si BE et BS sont tous deux levés.
 * @example
 * ```ts
 * isCredentialBackedUp(new Uint8Array(response.getAuthenticatorData()));
 * ```
 */
export function isCredentialBackedUp(authenticatorData: Uint8Array): boolean {
  const flags = authenticatorData[FLAGS_OFFSET];
  if (flags === undefined) {
    return false;
  }
  return (flags & BACKUP_ELIGIBLE) !== 0 && (flags & BACKUP_STATE) !== 0;
}
