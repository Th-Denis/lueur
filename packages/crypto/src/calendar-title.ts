/**
 * Titre chiffré d'un calendrier (étape 5b, ADR 0015).
 *
 * Rôle : le titre d'un calendrier (« Calendrier de l'Avent pour Mamie ») est
 * une donnée privée : le serveur ne doit jamais le lire (specs, section 6 :
 * « les titres et légendes sont aussi chiffrés »). Ce module le scelle pour
 * chaque membre du calendrier (propriétaire et destinataires) et le signe
 * pour chacun d'eux ; il le vérifie puis l'ouvre sur l'appareil d'un membre.
 *
 * Construction, pour chaque membre :
 * 1. Remplissage à 256 octets fixes : 2 octets de longueur (gros-boutiste),
 *    le titre en UTF-8, puis des zéros.
 *    Pourquoi : un scellé de taille variable révélerait la longueur du titre
 *    au serveur (« Noël » et « Calendrier de l'Avent pour les 80 ans de
 *    Mamie » ne se ressemblent pas). Remplissage par simple encodage, aucune
 *    primitive maison : c'est `crypto_box_seal` qui chiffre et authentifie.
 * 2. `crypto_box_seal` avec la clé publique X25519 du membre : scellé de
 *    256 + 48 = 304 octets exactement, que seul ce membre peut ouvrir.
 * 3. Signature Ed25519 du propriétaire sur un message canonique (champs
 *    préfixés de leur longueur) : domaine `lueur/calendar-title/v1`,
 *    calendrier, propriétaire, révision du titre (4 octets), membre,
 *    empreinte BLAKE2b-256 du scellé.
 *    Pourquoi : une « sealed box » n'authentifie pas son auteur. Sans
 *    signature, un serveur pourrait sceller un titre de son choix pour un
 *    membre, ou servir le titre d'un autre calendrier. La signature lie le
 *    scellé à ce calendrier, à ce propriétaire, à cette révision et à ce
 *    membre.
 *
 * Pourquoi pas une clé de calendrier partagée (comme pour les photos) : un
 * titre tient dans un scellé ; une clé intermédiaire ajouterait un chiffrement
 * symétrique et une enveloppe sans rien apporter (ADR 0015).
 *
 * À l'ouverture, l'ordre est imposé (comme pour `openItemMedia`) : paramètres,
 * accès bien le mien, signature, contexte attendu, révision, ouverture du
 * scellé, contrôle strict du remplissage. Rien n'est déchiffré avant que la
 * signature ait été vérifiée.
 *
 * Documentation :
 * - https://doc.libsodium.org/public-key_cryptography/sealed_boxes
 * - https://doc.libsodium.org/public-key_cryptography/public-key_signatures
 * - https://doc.libsodium.org/hashing/generic_hashing
 */
import {
  assertCanonicalUuid,
  assertLength,
  assertRevision,
  concatBytes,
  lengthPrefixed,
  uint32,
  utf8,
} from './bytes';
import {
  BOX_PRIVATE_KEY_BYTES,
  BOX_PUBLIC_KEY_BYTES,
  DOMAIN,
  HASH_BYTES,
  SEALED_BOX_OVERHEAD_BYTES,
  SIGN_PRIVATE_KEY_BYTES,
  SIGN_PUBLIC_KEY_BYTES,
  SIGNATURE_BYTES,
} from './constants';
import { CryptoError, guardSodium } from './errors';
import type { SodiumBackend, SodiumKeyPair } from './sodium/sodium-backend';

/** Taille du titre rempli, avant scellement : 256 octets fixes. */
export const CALENDAR_TITLE_PADDED_BYTES = 256;

/** Octets réservés à la longueur du titre en tête du bloc rempli. */
const TITLE_LENGTH_PREFIX_BYTES = 2;

/** Taille maximale du titre en UTF-8 : 256 − 2 = 254 octets. */
export const MAX_CALENDAR_TITLE_BYTES = CALENDAR_TITLE_PADDED_BYTES - TITLE_LENGTH_PREFIX_BYTES;

/**
 * Nombre maximal de caractères (points de code) d'un titre : 80.
 * Pourquoi en plus de la limite en octets : une limite lisible par
 * l'utilisateur, identique quelle que soit la langue tant que le titre tient
 * dans 254 octets (80 caractères accentués en font au plus 160 ; seuls les
 * émojis peuvent atteindre la limite en octets avant).
 */
export const MAX_CALENDAR_TITLE_CHARACTERS = 80;

/** Taille d'un titre scellé : 256 + 48 = 304 octets (`CHECK` en base). */
export const SEALED_CALENDAR_TITLE_BYTES = CALENDAR_TITLE_PADDED_BYTES + SEALED_BOX_OVERHEAD_BYTES;

/** Membre d'un calendrier, tel que connu du propriétaire. */
export interface CalendarTitleMember {
  /** Identifiant du membre (UUID canonique) : propriétaire ou destinataire. */
  readonly memberId: string;
  /** Clé publique X25519 du membre (empreinte vérifiée à l'étape 4). */
  readonly encryptionPublicKey: Uint8Array;
}

/** Titre scellé pour un membre : une copie stockée par le serveur. */
export interface SealedCalendarTitle {
  /** Membre à qui la copie est destinée. */
  readonly memberId: string;
  /** Titre rempli puis scellé pour ce membre (304 octets). */
  readonly sealedTitle: Uint8Array;
  /** Signature du propriétaire pour ce membre (64 octets). */
  readonly signature: Uint8Array;
}

/** Paramètres de `sealCalendarTitle`. */
export interface SealCalendarTitleInput {
  /** Identifiant du calendrier (UUID canonique). */
  readonly calendarId: string;
  /** Identifiant du propriétaire, qui signe. */
  readonly ownerId: string;
  /** Révision du titre : 1 à la création, +1 à chaque changement. */
  readonly titleRevision: number;
  /** Titre en clair : 1 à 80 caractères, 254 octets UTF-8 au plus. */
  readonly title: string;
  /** Membres, propriétaire compris (pour qu'il puisse relire son titre). */
  readonly members: readonly CalendarTitleMember[];
  /** Clé privée Ed25519 du propriétaire (64 octets). */
  readonly ownerSigningPrivateKey: Uint8Array;
}

/** Champs signés d'un titre pour un membre. */
interface CalendarTitleSignatureFields {
  readonly calendarId: string;
  readonly ownerId: string;
  readonly titleRevision: number;
  readonly memberId: string;
  readonly sealedTitle: Uint8Array;
}

/**
 * Compte les points de code d'un texte.
 *
 * Pourquoi des points de code, et non des unités UTF-16 (`length`) ni des
 * graphèmes (`Intl.Segmenter`) : un émoji simple compte pour un caractère, et
 * le résultat ne dépend ni de la version d'Unicode ni du moteur JavaScript
 * (le mobile et le web doivent compter pareil).
 *
 * @param text - Texte à mesurer.
 * @returns Le nombre de points de code.
 */
function countCodePoints(text: string): number {
  // `Array.from` sur une chaîne parcourt ses points de code.
  return Array.from(text).length;
}

/**
 * Indique si un texte contient une moitié de paire de substitution isolée.
 *
 * L'itération d'une chaîne parcourt ses points de code : une paire complète
 * donne un point de code hors de la plage U+D800–U+DFFF, une moitié isolée un
 * seule unité UTF-16 dans cette plage.
 *
 * @param text - Texte à vérifier.
 * @returns `true` si une moitié isolée est présente.
 */
function hasLoneSurrogate(text: string): boolean {
  for (const character of text) {
    // Une paire complète fait 2 unités UTF-16 ; une moitié isolée, 1.
    const unit = character.charCodeAt(0);
    if (character.length === 1 && unit >= 0xd800 && unit <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Décode des octets UTF-8 en refusant toute séquence invalide.
 *
 * Pourquoi pas `TextDecoder` : il n'est garanti ni par les types ni à
 * l'exécution dans React Native (Hermes), où ce paquet doit tourner à
 * l'identique (ADR 0007). `decodeURIComponent` est standard partout et lève
 * une `URIError` sur toute séquence UTF-8 invalide (octet de continuation
 * isolé, séquence tronquée, forme trop longue, moitié de paire encodée,
 * point de code au-delà de U+10FFFF : ECMAScript, opération Decode ; chaque
 * cas est couvert par calendar-title.test.ts).
 *
 * @param bytes - Octets à décoder.
 * @returns Le texte, ou `undefined` si les octets ne sont pas de l'UTF-8 valide.
 */
function decodeUtf8Strict(bytes: Uint8Array): string | undefined {
  let escaped = '';
  for (const byte of bytes) {
    // Chaque octet sous la forme %XX : decodeURIComponent reconstitue les
    // séquences UTF-8 et vérifie leur validité.
    escaped += `%${byte.toString(16).padStart(2, '0')}`;
  }
  try {
    return decodeURIComponent(escaped);
  } catch {
    return undefined;
  }
}

/**
 * Valide un titre en clair et l'encode en UTF-8.
 *
 * @param title - Titre saisi par le propriétaire.
 * @returns Les octets UTF-8 du titre.
 * @throws {CryptoError} `INVALID_INPUT` si le titre est vide, trop long, ou
 *   contient une moitié de paire de substitution (qui ne survivrait pas à
 *   l'encodage UTF-8 : le membre lirait un autre texte que celui signé).
 */
function encodeTitle(title: unknown): Uint8Array {
  if (typeof title !== 'string' || title.length === 0) {
    throw new CryptoError('INVALID_INPUT', 'Titre : texte non vide attendu.');
  }
  // Points de code, et non unités UTF-16 : un émoji compte pour un caractère.
  if (countCodePoints(title) > MAX_CALENDAR_TITLE_CHARACTERS) {
    throw new CryptoError('INVALID_INPUT', 'Titre : 80 caractères au plus.');
  }
  // Une moitié de paire de substitution isolée serait remplacée par U+FFFD à
  // l'encodage UTF-8 : le membre lirait un autre texte que celui saisi. Un tel
  // titre est refusé plutôt que modifié en silence.
  if (hasLoneSurrogate(title)) {
    throw new CryptoError('INVALID_INPUT', 'Titre : texte Unicode invalide.');
  }
  const bytes = utf8(title);
  if (bytes.length > MAX_CALENDAR_TITLE_BYTES) {
    throw new CryptoError('INVALID_INPUT', 'Titre : 254 octets UTF-8 au plus.');
  }
  return bytes;
}

/**
 * Remplit un titre encodé à 256 octets : longueur sur 2 octets, titre, zéros.
 *
 * @param titleBytes - Titre en UTF-8, déjà validé (254 octets au plus).
 * @returns Le bloc rempli de 256 octets (à effacer après usage).
 */
function padTitle(titleBytes: Uint8Array): Uint8Array {
  const padded = new Uint8Array(CALENDAR_TITLE_PADDED_BYTES);
  // Longueur gros-boutiste sur 2 octets (254 au plus).
  new DataView(padded.buffer).setUint16(0, titleBytes.length, false);
  padded.set(titleBytes, TITLE_LENGTH_PREFIX_BYTES);
  // Le reste du tableau est déjà à zéro (Uint8Array neuf).
  return padded;
}

/**
 * Retire le remplissage d'un titre ouvert, avec un contrôle strict.
 *
 * Pourquoi strict (longueur plausible, zéros exacts, UTF-8 valide, titre non
 * vide) : un bloc qui passe la signature et le scellé mais n'a pas la forme
 * produite par `padTitle` ne vient pas de Lueur ; on le refuse au lieu
 * d'afficher une interprétation approximative.
 *
 * @param padded - Bloc de 256 octets sorti du scellé.
 * @returns Le titre en clair.
 * @throws {CryptoError} `DECRYPTION_FAILED` si la forme est invalide (même
 *   code qu'un scellé altéré : aucun oracle).
 */
function unpadTitle(padded: Uint8Array): string {
  const invalid = new CryptoError('DECRYPTION_FAILED', 'Titre chiffré invalide.');
  if (padded.length !== CALENDAR_TITLE_PADDED_BYTES) {
    throw invalid;
  }
  const length = new DataView(padded.buffer, padded.byteOffset, padded.byteLength).getUint16(
    0,
    false,
  );
  if (length === 0 || length > MAX_CALENDAR_TITLE_BYTES) {
    throw invalid;
  }
  const end = TITLE_LENGTH_PREFIX_BYTES + length;
  // Le remplissage doit être exactement des zéros.
  if (!padded.subarray(end).every((byte) => byte === 0)) {
    throw invalid;
  }
  const title = decodeUtf8Strict(padded.subarray(TITLE_LENGTH_PREFIX_BYTES, end));
  if (title === undefined) {
    throw invalid;
  }
  // Mêmes règles qu'au scellement : un propriétaire honnête ne produit jamais
  // un titre hors limites.
  if (countCodePoints(title) > MAX_CALENDAR_TITLE_CHARACTERS) {
    throw invalid;
  }
  return title;
}

/**
 * Construit le message canonique signé pour la copie du titre d'un membre.
 *
 * Exportée pour les tests (vecteurs du message canonique) ; les applications
 * passent par `sealCalendarTitle` et `openCalendarTitle`.
 *
 * @param sodium - Implémentation libsodium (empreinte du scellé).
 * @param fields - Calendrier, propriétaire, révision, membre et scellé.
 * @returns Les octets exacts signés.
 * @throws {CryptoError} `INVALID_INPUT` si un identifiant, la révision ou la
 *   taille du scellé est invalide ; `OPERATION_FAILED` si libsodium échoue.
 * @example
 * ```ts
 * const message = encodeCalendarTitleForSignature(sodium, {
 *   calendarId, ownerId, titleRevision: 1, memberId, sealedTitle,
 * });
 * ```
 */
export function encodeCalendarTitleForSignature(
  sodium: SodiumBackend,
  fields: CalendarTitleSignatureFields,
): Uint8Array {
  // Identifiants canoniques : une seule écriture possible, donc un seul
  // message pour une même copie.
  assertCanonicalUuid(fields.calendarId, 'Identifiant de calendrier');
  assertCanonicalUuid(fields.ownerId, 'Identifiant du propriétaire');
  assertCanonicalUuid(fields.memberId, 'Identifiant du membre');
  // Révision sur 4 octets : même borne que les items (1 à 2^32 − 1).
  assertRevision(fields.titleRevision);
  assertLength(fields.sealedTitle, SEALED_CALENDAR_TITLE_BYTES, 'Titre scellé');
  return concatBytes(
    lengthPrefixed(utf8(DOMAIN.calendarTitle)),
    lengthPrefixed(utf8(fields.calendarId)),
    lengthPrefixed(utf8(fields.ownerId)),
    // Révision sur 4 octets fixes : taille constante, pas d'ambiguïté.
    uint32(fields.titleRevision),
    lengthPrefixed(utf8(fields.memberId)),
    // crypto_generichash (BLAKE2b-256) du scellé de ce membre : la signature
    // couvre exactement ces 304 octets.
    lengthPrefixed(
      guardSodium(
        () => sodium.genericHash(HASH_BYTES, fields.sealedTitle),
        'Échec du calcul de l’empreinte du titre.',
      ),
    ),
  );
}

/**
 * Scelle et signe le titre d'un calendrier pour chacun de ses membres.
 *
 * À appeler à la création (révision 1), à chaque changement de titre
 * (révision suivante, pour tous les membres), et pour un seul nouveau membre
 * à la révision courante quand un destinataire est ajouté.
 *
 * @param sodium - Implémentation libsodium de la plateforme.
 * @param input - Calendrier, titre, membres et clé du propriétaire.
 * @returns Une copie scellée et signée par membre, dans l'ordre reçu.
 * @throws {CryptoError} `INVALID_INPUT` si un champ est invalide (titre vide
 *   ou trop long, identifiant non canonique, clé mal formée), si la liste des
 *   membres est vide ou contient un doublon ; `OPERATION_FAILED` en cas
 *   d'échec inattendu de libsodium.
 * @example
 * ```ts
 * const crypto = await loadLueurCrypto();
 * const copies = crypto.sealCalendarTitle({
 *   calendarId, ownerId: myUserId, titleRevision: 1,
 *   title: 'Calendrier de l’Avent de Mamie',
 *   members: [
 *     { memberId: myUserId, encryptionPublicKey: myKeys.encryption.publicKey },
 *     { memberId: grandmaId, encryptionPublicKey: grandmaEncryptionPublicKey },
 *   ],
 *   ownerSigningPrivateKey: myKeys.signing.privateKey,
 * });
 * ```
 */
export function sealCalendarTitle(
  sodium: SodiumBackend,
  input: SealCalendarTitleInput,
): readonly SealedCalendarTitle[] {
  // Tout est validé AVANT le moindre scellement : une entrée invalide est
  // refusée sans travail inutile.
  assertCanonicalUuid(input.calendarId, 'Identifiant de calendrier');
  assertCanonicalUuid(input.ownerId, 'Identifiant du propriétaire');
  assertRevision(input.titleRevision);
  assertLength(input.ownerSigningPrivateKey, SIGN_PRIVATE_KEY_BYTES, 'Clé privée de signature');
  if (input.members.length === 0) {
    throw new CryptoError('INVALID_INPUT', 'Au moins un membre attendu.');
  }
  const seen = new Set<string>();
  for (const member of input.members) {
    assertCanonicalUuid(member.memberId, 'Identifiant du membre');
    assertLength(member.encryptionPublicKey, BOX_PUBLIC_KEY_BYTES, 'Clé publique du membre');
    if (seen.has(member.memberId)) {
      throw new CryptoError('INVALID_INPUT', 'Membre en double.');
    }
    seen.add(member.memberId);
  }
  const titleBytes = encodeTitle(input.title);
  const padded = padTitle(titleBytes);
  try {
    return input.members.map((member): SealedCalendarTitle => {
      // crypto_box_seal : paire éphémère neuve pour chaque membre ; seul le
      // détenteur de la clé privée du membre ouvrira ce scellé.
      const sealedTitle = guardSodium(
        () => sodium.boxSeal(padded, member.encryptionPublicKey),
        'Échec du scellement du titre.',
      );
      const message = encodeCalendarTitleForSignature(sodium, {
        calendarId: input.calendarId,
        ownerId: input.ownerId,
        titleRevision: input.titleRevision,
        memberId: member.memberId,
        sealedTitle,
      });
      // crypto_sign_detached : signature Ed25519 déterministe du message.
      const signature = guardSodium(
        () => sodium.signDetached(message, input.ownerSigningPrivateKey),
        'Échec de la signature du titre.',
      );
      return { memberId: member.memberId, sealedTitle, signature };
    });
  } finally {
    // Le titre en clair n'existe plus qu'en scellés (au mieux : voir `wipe`).
    sodium.wipe(padded);
    sodium.wipe(titleBytes);
  }
}

/** Contexte attendu : le calendrier affiché et son propriétaire vérifié. */
export interface ExpectedCalendarContext {
  /** Calendrier affiché par l'application. */
  readonly calendarId: string;
  /** Propriétaire à qui appartient `ownerSigningPublicKey`. */
  readonly ownerId: string;
}

/** Paramètres de `openCalendarTitle`. */
export interface OpenCalendarTitleInput {
  /** Contexte attendu, lié par la signature. */
  readonly expected: ExpectedCalendarContext;
  /** Révision du titre reçue du serveur (`calendars.title_revision`). */
  readonly titleRevision: number;
  /** Ma copie, reçue du serveur. */
  readonly copy: SealedCalendarTitle;
  /** Mon identifiant : la copie reçue doit être la mienne. */
  readonly memberId: string;
  /** Ma paire de clés X25519. */
  readonly memberEncryptionKeyPair: SodiumKeyPair;
  /**
   * Clé publique Ed25519 du propriétaire : celle du coffre local si je suis
   * le propriétaire, celle du contact (empreinte vérifiée à l'étape 4) sinon.
   */
  readonly ownerSigningPublicKey: Uint8Array;
  /**
   * Plus haute révision du titre déjà vue sur cet appareil pour ce
   * calendrier ; 1 si aucune. Une révision inférieure est un rejeu.
   * Obligatoire, pour la même raison que `minimumRevision` des items : un
   * champ facultatif s'oublie, et l'anti-rejeu disparaît sans bruit.
   */
  readonly minimumTitleRevision: number;
}

/**
 * Vérifie puis ouvre la copie du titre d'un calendrier destinée à un membre.
 *
 * Ordre imposé : (0) paramètres de l'application bien formés, (1) la copie
 * est bien la mienne, (2) la signature du propriétaire est valide pour ce
 * calendrier, ce propriétaire, cette révision, moi et ce scellé, (3) la
 * révision n'est pas plus ancienne qu'une révision déjà vue, (4) ouverture du
 * scellé, (5) contrôle strict du remplissage, (6) effacement du bloc ouvert.
 *
 * Le contexte attendu (calendrier, propriétaire) entre dans le message
 * vérifié : une copie signée pour un autre calendrier, ou par un autre
 * compte, échoue à l'étape (2).
 *
 * @param sodium - Implémentation libsodium de la plateforme.
 * @param input - Copie reçue, contexte attendu et clés.
 * @returns Le titre en clair.
 * @throws {CryptoError} `INVALID_SIGNATURE` si la copie n'est pas la mienne ou
 *   si la signature est invalide (autre calendrier, autre propriétaire, autre
 *   révision, scellé altéré) ; `STALE_REVISION` si la révision est plus
 *   ancienne qu'une révision déjà vue ; `DECRYPTION_FAILED` si le scellé ne
 *   s'ouvre pas ou si son contenu n'a pas la forme attendue ;
 *   `INVALID_INPUT` si un paramètre de l'application est mal formé
 *   (contexte, identifiant, clés, révision minimale) ; `OPERATION_FAILED` en
 *   cas d'échec inattendu de libsodium.
 * @example
 * ```ts
 * const title = crypto.openCalendarTitle({
 *   expected: { calendarId, ownerId },
 *   titleRevision: calendar.title_revision,
 *   copy: { memberId: myUserId, sealedTitle, signature },
 *   memberId: myUserId,
 *   memberEncryptionKeyPair: myKeys.encryption,
 *   ownerSigningPublicKey,
 *   minimumTitleRevision: lastSeenTitleRevision ?? 1,
 * });
 * ```
 */
export function openCalendarTitle(sodium: SodiumBackend, input: OpenCalendarTitleInput): string {
  const { expected, copy } = input;
  // (0) Paramètres de l'application : une forme inattendue est une erreur de
  // programmation, signalée comme telle.
  assertCanonicalUuid(expected.calendarId, 'Identifiant de calendrier attendu');
  assertCanonicalUuid(expected.ownerId, 'Identifiant du propriétaire attendu');
  assertCanonicalUuid(input.memberId, 'Identifiant du membre');
  assertRevision(input.minimumTitleRevision);
  assertLength(input.ownerSigningPublicKey, SIGN_PUBLIC_KEY_BYTES, 'Clé publique de signature');
  assertLength(input.memberEncryptionKeyPair.publicKey, BOX_PUBLIC_KEY_BYTES, 'Clé publique');
  assertLength(input.memberEncryptionKeyPair.privateKey, BOX_PRIVATE_KEY_BYTES, 'Clé privée');

  // (1) Un serveur ne peut pas me servir la copie d'un autre membre.
  if (copy.memberId !== input.memberId) {
    throw new CryptoError('INVALID_SIGNATURE', 'Copie destinée à un autre utilisateur.');
  }
  // (2) Signature : la révision, le scellé et la signature viennent du
  // serveur ; toute forme inattendue vaut « signature invalide ».
  const invalidSignature = new CryptoError('INVALID_SIGNATURE', 'Signature du titre invalide.');
  if (!(copy.signature instanceof Uint8Array) || copy.signature.length !== SIGNATURE_BYTES) {
    throw invalidSignature;
  }
  let message: Uint8Array;
  try {
    message = encodeCalendarTitleForSignature(sodium, {
      calendarId: expected.calendarId,
      ownerId: expected.ownerId,
      titleRevision: input.titleRevision,
      memberId: input.memberId,
      sealedTitle: copy.sealedTitle,
    });
  } catch (error) {
    // Une panne de libsodium reste une panne ; une donnée mal formée du
    // serveur est une signature invalide.
    if (error instanceof CryptoError && error.code === 'OPERATION_FAILED') {
      throw error;
    }
    throw invalidSignature;
  }
  // crypto_sign_verify_detached : vérification Ed25519 stricte. Une erreur
  // inattendue devient OPERATION_FAILED : jamais considérée comme valide.
  const valid = guardSodium(
    () => sodium.verifyDetached(copy.signature, message, input.ownerSigningPublicKey),
    'Échec de la vérification du titre.',
  );
  if (!valid) {
    throw invalidSignature;
  }
  // (3) Rejeu d'un ancien titre (révision désormais authentique).
  if (input.titleRevision < input.minimumTitleRevision) {
    throw new CryptoError('STALE_REVISION', 'Titre plus ancien que le dernier vu.');
  }
  // (4) crypto_box_seal_open : vérifie l'étiquette avant de rendre le bloc.
  let padded: Uint8Array;
  try {
    padded = sodium.boxSealOpen(
      copy.sealedTitle,
      input.memberEncryptionKeyPair.publicKey,
      input.memberEncryptionKeyPair.privateKey,
    );
  } catch {
    throw new CryptoError('DECRYPTION_FAILED', 'Titre chiffré invalide.');
  }
  // (5) et (6)
  try {
    return unpadTitle(padded);
  } finally {
    sodium.wipe(padded);
  }
}
