/**
 * Titres des calendriers dans le navigateur (étape 5c-1, ADR 0016) :
 * scellement des copies, ouverture de la copie du propriétaire, choix des
 * destinataires à qui une copie peut être scellée, et plus haute révision
 * vue. Depuis l'étape 5c-2 (ADR 0017), la même mémoire des révisions sert aux
 * items (`ITEM_REVISION_PREFIX`), et `canSealFor` décide aussi à qui une
 * photo peut être scellée. Depuis l'étape 7a (ADR 0019, D2) :
 * `openRecipientTitle` ouvre la copie d'un destinataire, et `canOpenFrom`
 * dit si le titre et les photos d'un expéditeur peuvent être ouverts.
 *
 * Fonctions pures (API cryptographique, clés et stockage reçus en
 * paramètre) : testées sans navigateur. Les composants client les appellent
 * avec `loadLueurCrypto` et le coffre local.
 *
 * Règle 1 : le titre en clair et les clés privées ne quittent jamais le
 * navigateur ; seules les copies scellées et signées partent vers une action
 * serveur, en base64url. Rien n'est journalisé.
 */
import { base64UrlToBytes, bytesToBase64Url } from '@lueur/core';
import type { LueurCrypto, UserKeyPairs, UserPublicKeys } from '@lueur/crypto';

import type { VerificationStatus } from '../../contacts/interface/verification-status';

/** Copie du titre prête à être envoyée à une action serveur (base64url). */
export interface EncodedTitleCopy {
  /** Titre scellé pour ce membre (base64url). */
  readonly sealedTitle: string;
  /** Signature du propriétaire sur cette copie (base64url). */
  readonly titleSignature: string;
}

/** Copie du titre d'un destinataire, prête à être envoyée. */
export interface EncodedRecipientTitleCopy extends EncodedTitleCopy {
  /** Destinataire de la copie. */
  readonly recipientId: string;
}

/**
 * Destinataire à qui sceller une copie : compte et clés publiques actives.
 * Sert aussi, depuis l'étape 5c-2, de destinataire d'une photo.
 */
export interface TitleRecipient {
  /** Compte du destinataire. */
  readonly userId: string;
  /** Clés publiques actives, déjà confrontées à l'épinglage local. */
  readonly publicKeys: UserPublicKeys;
}

/** Entrée du scellement des copies d'un titre. */
export interface SealTitleCopiesInput {
  readonly calendarId: string;
  readonly ownerId: string;
  /** Révision des copies (1 à la création, actuelle + 1 au renommage). */
  readonly titleRevision: number;
  /** Titre déjà validé par `calendarTitleSchema`. */
  readonly title: string;
  /** Clés du propriétaire, lues dans le coffre local. */
  readonly ownerKeys: UserKeyPairs;
  /** Destinataires (vide à la création). */
  readonly recipients: readonly TitleRecipient[];
}

/** Copies scellées d'un titre : celle du propriétaire et celles des destinataires. */
export interface SealedTitleCopies {
  readonly owner: EncodedTitleCopy;
  readonly recipients: readonly EncodedRecipientTitleCopy[];
}

/**
 * Scelle et signe le titre pour le propriétaire et chaque destinataire.
 *
 * @param crypto - API cryptographique.
 * @param input - Calendrier, révision, titre, clés et destinataires.
 * @returns Les copies, encodées en base64url.
 * @throws {CryptoError} si le titre ou une clé est refusé par le format
 *   (`INVALID_INPUT`) ou si libsodium échoue (`OPERATION_FAILED`).
 * @example
 * ```ts
 * const copies = sealTitleCopies(crypto, { calendarId, ownerId, titleRevision: 1, title, ownerKeys, recipients: [] });
 * ```
 */
export function sealTitleCopies(
  crypto: LueurCrypto,
  input: SealTitleCopiesInput,
): SealedTitleCopies {
  const members = [
    { memberId: input.ownerId, encryptionPublicKey: input.ownerKeys.encryption.publicKey },
    ...input.recipients.map((recipient) => ({
      memberId: recipient.userId,
      encryptionPublicKey: recipient.publicKeys.encryptionPublicKey,
    })),
  ];
  const sealed = crypto.sealCalendarTitle({
    calendarId: input.calendarId,
    ownerId: input.ownerId,
    titleRevision: input.titleRevision,
    title: input.title,
    members,
    ownerSigningPrivateKey: input.ownerKeys.signing.privateKey,
  });
  const encode = (copy: (typeof sealed)[number]): EncodedTitleCopy => ({
    sealedTitle: bytesToBase64Url(copy.sealedTitle),
    titleSignature: bytesToBase64Url(copy.signature),
  });
  // `sealCalendarTitle` renvoie une copie par membre, dans l'ordre reçu : on
  // les retrouve par identifiant plutôt que par position, par prudence.
  const byMember = new Map(sealed.map((copy) => [copy.memberId, copy]));
  const ownerCopy = byMember.get(input.ownerId);
  if (ownerCopy === undefined) {
    // Impossible avec la bibliothèque actuelle : erreur de programmation.
    throw new Error('Copie du propriétaire manquante.');
  }
  return {
    owner: encode(ownerCopy),
    recipients: input.recipients.map((recipient) => {
      const copy = byMember.get(recipient.userId);
      if (copy === undefined) {
        throw new Error('Copie d’un destinataire manquante.');
      }
      return { recipientId: recipient.userId, ...encode(copy) };
    }),
  };
}

/** Copie du propriétaire telle que la page la transmet (base64url). */
export interface OwnerTitleCopy {
  /** Identifiant du calendrier. */
  readonly id: string;
  /** Révision des copies du titre (signée). */
  readonly titleRevision: number;
  /** Copie scellée du propriétaire (base64url). */
  readonly sealedTitle: string;
  /** Signature du propriétaire sur sa copie (base64url). */
  readonly titleSignature: string;
}

/**
 * Ouvre la copie du titre du propriétaire, après toutes les vérifications du
 * format (copie bien la sienne, signature, révision minimale, remplissage).
 *
 * @param crypto - API cryptographique.
 * @param calendar - Copie transmise par le serveur.
 * @param ownerId - Compte de la session.
 * @param ownerKeys - Clés du propriétaire, lues dans le coffre local.
 * @param minimumTitleRevision - Plus haute révision déjà vue (1 par défaut).
 * @returns Le titre, ou `null` si la copie est refusée pour quelque raison
 *   que ce soit (signature fausse, révision ancienne, copie d'un autre
 *   calendrier) : l'interface affiche « titre illisible », sans détail.
 * @example
 * ```ts
 * const title = openOwnerTitle(crypto, calendar, ownerId, keys, memory.get(ownerId, calendar.id));
 * ```
 */
export function openOwnerTitle(
  crypto: LueurCrypto,
  calendar: OwnerTitleCopy,
  ownerId: string,
  ownerKeys: UserKeyPairs,
  minimumTitleRevision: number,
): string | null {
  const sealedTitle = base64UrlToBytes(calendar.sealedTitle);
  const signature = base64UrlToBytes(calendar.titleSignature);
  if (sealedTitle === null || signature === null) {
    return null;
  }
  try {
    return crypto.openCalendarTitle({
      expected: { calendarId: calendar.id, ownerId },
      titleRevision: calendar.titleRevision,
      copy: { memberId: ownerId, sealedTitle, signature },
      memberId: ownerId,
      memberEncryptionKeyPair: ownerKeys.encryption,
      ownerSigningPublicKey: ownerKeys.signing.publicKey,
      minimumTitleRevision,
    });
  } catch {
    // Échec fermé : toute erreur (y compris une forme inattendue venue du
    // serveur) donne un titre illisible, jamais un titre partiel.
    return null;
  }
}

/** Copie du titre d'un destinataire, telle que la page la transmet (base64url). */
export interface RecipientTitleCopy extends OwnerTitleCopy {
  /** Propriétaire du calendrier, signataire de la copie. */
  readonly ownerId: string;
}

/**
 * Ouvre la copie du titre d'un DESTINATAIRE (étape 7a, ADR 0019, D2), avec
 * les mêmes vérifications que pour le propriétaire : copie bien la sienne,
 * signature du propriétaire, révision minimale, remplissage.
 *
 * @param crypto - API cryptographique.
 * @param calendar - Copie transmise par le serveur.
 * @param memberId - Compte de la session (le destinataire).
 * @param memberKeys - Clés du destinataire, lues dans le coffre local.
 * @param ownerSigningPublicKey - Clé de signature du propriétaire, prise dans
 *   son jeu de clés de contact APRÈS le contrôle de vérification local.
 * @param minimumTitleRevision - Plus haute révision déjà vue (1 par défaut).
 * @returns Le titre, ou `null` pour tout refus (« titre illisible »).
 * @example
 * ```ts
 * const title = openRecipientTitle(crypto, copy, userId, keys, ownerKey, 1);
 * ```
 */
export function openRecipientTitle(
  crypto: LueurCrypto,
  calendar: RecipientTitleCopy,
  memberId: string,
  memberKeys: UserKeyPairs,
  ownerSigningPublicKey: Uint8Array,
  minimumTitleRevision: number,
): string | null {
  const sealedTitle = base64UrlToBytes(calendar.sealedTitle);
  const signature = base64UrlToBytes(calendar.titleSignature);
  if (sealedTitle === null || signature === null) {
    return null;
  }
  try {
    return crypto.openCalendarTitle({
      expected: { calendarId: calendar.id, ownerId: calendar.ownerId },
      titleRevision: calendar.titleRevision,
      copy: { memberId, sealedTitle, signature },
      memberId,
      memberEncryptionKeyPair: memberKeys.encryption,
      ownerSigningPublicKey,
      minimumTitleRevision,
    });
  } catch {
    // Échec fermé, comme pour le propriétaire.
    return null;
  }
}

/**
 * Dit si le titre et les photos d'un expéditeur peuvent être ouverts, selon
 * l'état de sa vérification recalculé dans le navigateur, épinglage compris
 * (étape 7a, ADR 0019, D2). Même règle qu'à l'envoi : une clé `changed` (ou
 * illisible) peut être celle d'un serveur qui se fait passer pour le contact.
 *
 * Pourquoi un contact jamais vérifié reste lisible : sa première clé est
 * épinglée sur l'appareil, comme à l'envoi ; c'est un changement ultérieur
 * qui bloque. Fonction distincte de `canSealFor`, bien que la règle soit la
 * même aujourd'hui, pour que l'envoi et l'ouverture puissent diverger sans
 * effet de bord.
 *
 * @param status - État de vérification de l'expéditeur, épinglage compris.
 * @returns `true` pour un contact vérifié ou non vérifié ; `false` pour
 *   `changed` et pour des clés illisibles : titre et photos restent alors
 *   fermés, avec un renvoi vers la vérification en personne.
 * @example
 * ```ts
 * canOpenFrom('changed'); // false
 * ```
 */
export function canOpenFrom(status: VerificationStatus): boolean {
  return canSealFor(status);
}

/**
 * Dit si un titre peut être scellé pour un contact, selon l'état de sa
 * vérification recalculé dans le navigateur et confronté aux clés épinglées
 * sur l'appareil (ADR 0016, D4 ; `contacts/interface/key-pins.ts`).
 *
 * @param status - État de vérification du contact, épinglage compris.
 * @returns `true` pour un contact vérifié ou non vérifié ; `false` pour
 *   `changed` (vérification qui ne vaut plus, vérification effacée par le
 *   serveur, ou clés épinglées qui ont changé) et pour des clés illisibles.
 * @example
 * ```ts
 * canSealFor('changed'); // false
 * ```
 */
export function canSealFor(status: VerificationStatus): boolean {
  return status === 'verified' || status === 'unverified';
}

/** Stockage clé-valeur minimal (sous-ensemble de `Storage`). */
export interface KeyValueStorage {
  /**
   * @param key - Clé de l'entrée.
   * @returns La valeur, ou `null` si l'entrée est absente.
   */
  getItem(key: string): string | null;
  /**
   * @param key - Clé de l'entrée.
   * @param value - Valeur à écrire (peut lever si le stockage est plein).
   */
  setItem(key: string, value: string): void;
}

/** Plus haute révision vue du titre de chaque calendrier (ADR 0016, D5). */
export interface TitleRevisionMemory {
  /**
   * Lit le plancher de révision d'un calendrier.
   *
   * @param ownerId - Compte de la session.
   * @param calendarId - Calendrier.
   * @returns La plus haute révision vue, ou 1 si aucune (ou valeur illisible).
   */
  get(ownerId: string, calendarId: string): number;
  /**
   * Retient une révision si elle dépasse celle déjà vue (jamais de retour en
   * arrière).
   *
   * @param ownerId - Compte de la session.
   * @param calendarId - Calendrier.
   * @param revision - Révision vue ou écrite.
   */
  remember(ownerId: string, calendarId: string, revision: number): void;
}

/** Préfixe des entrées : nom de l'application et version du format. */
export const TITLE_REVISION_PREFIX = 'lueur:calendar-title-revision:v1';

/**
 * Préfixe des révisions des items (étape 5c-2, ADR 0017) : même mécanisme,
 * clé `<préfixe>:<compte>:<item>` ; l'identifiant de calendrier du paramètre
 * est alors celui de l'item. Après un retrait, le plancher d'un item est posé
 * au maximum pour qu'un item retiré ne puisse plus être repartagé
 * (relecture 5c-2, N3).
 */
export const ITEM_REVISION_PREFIX = 'lueur:item-revision:v1';

/**
 * Crée la mémoire des révisions sur un stockage clé-valeur (`localStorage`
 * dans le navigateur).
 *
 * Pourquoi tolérer les erreurs du stockage : un stockage plein ou interdit
 * (navigation privée stricte) ne doit pas empêcher d'afficher ni d'écrire.
 * La protection contre le rejeu est alors seulement celle de la session en
 * cours, limite documentée (ADR 0016, D5).
 *
 * Depuis l'étape 5c-2, la même mémoire retient aussi la révision des items
 * (`ITEM_REVISION_PREFIX`).
 *
 * @param storage - Stockage, ou `null` s'il n'est pas disponible.
 * @param prefix - Préfixe des entrées (titres par défaut, ou items).
 * @returns La mémoire des révisions.
 * @example
 * ```ts
 * const memory = createTitleRevisionMemory(window.localStorage);
 * ```
 */
export function createTitleRevisionMemory(
  storage: KeyValueStorage | null,
  prefix: string = TITLE_REVISION_PREFIX,
): TitleRevisionMemory {
  // Copie en mémoire : garde la protection pendant la session même si le
  // stockage refuse d'écrire.
  const session = new Map<string, number>();
  const keyOf = (ownerId: string, calendarId: string): string =>
    `${prefix}:${ownerId}:${calendarId}`;
  const readStored = (key: string): number => {
    try {
      const raw = storage?.getItem(key) ?? null;
      const value = raw === null ? Number.NaN : Number(raw);
      return Number.isSafeInteger(value) && value >= 1 ? value : 1;
    } catch {
      return 1;
    }
  };
  // Fonction locale plutôt que `this.get` : la mémoire reste utilisable si
  // ses méthodes sont extraites (`const { remember } = memory`).
  const get = (ownerId: string, calendarId: string): number => {
    const key = keyOf(ownerId, calendarId);
    return Math.max(session.get(key) ?? 1, readStored(key));
  };
  return {
    get,
    remember(ownerId, calendarId, revision) {
      if (!Number.isSafeInteger(revision) || revision < 1) {
        return;
      }
      const key = keyOf(ownerId, calendarId);
      const highest = Math.max(revision, get(ownerId, calendarId));
      session.set(key, highest);
      try {
        storage?.setItem(key, String(highest));
      } catch {
        // Stockage plein ou interdit : la copie en mémoire suffit pour la session.
      }
    },
  };
}
