/**
 * Épinglage local des clés des contacts (étape 5c-1, relecture de sécurité
 * 5c-1, B1 ; ADR 0016, D4).
 *
 * Problème corrigé : l'état « vérifié » d'un contact repose sur une
 * vérification signée STOCKÉE SUR LE SERVEUR. Un serveur malveillant pouvait
 * l'effacer (le contact devenait « non vérifié ») puis substituer sa propre
 * clé : le navigateur aurait scellé un titre, et en 5c-2 la clé d'une photo,
 * pour la clé de l'attaquant. Il fallait donc une mémoire que le serveur ne
 * contrôle pas : celle de l'appareil.
 *
 * Règle (confiance à la première utilisation, avec mémoire des
 * vérifications) :
 * - une vérification valide (signature revérifiée avec la clé du coffre
 *   local, infalsifiable par le serveur) épingle les clés actuelles comme
 *   « vérifiées » ;
 * - un contact sans vérification dont aucune clé n'est épinglée : ses clés
 *   actuelles sont épinglées « non vérifiées » (première utilisation) ;
 * - un contact sans vérification déjà épinglé « vérifié » (vérification
 *   effacée), ou dont les clés diffèrent de celles épinglées (clé changée en
 *   silence) : état `changed`, qui bloque tout scellement jusqu'à une
 *   nouvelle vérification en personne, seul accord explicite possible.
 *
 * Les épingles ne contiennent que des identifiants et des clés PUBLIQUES :
 * aucun secret. Elles sont gardées dans `localStorage`, une entrée par compte
 * et par contact, et effacées avec le coffre quand l'appareil est déclaré
 * partagé (`clearAccountTraces`). Limite
 * assumée : un autre navigateur, ou des données du site effacées, repartent
 * de zéro (SECURITY.md).
 */
import type { ContactKeySet } from '../application/ports';
import type { VerificationStatus } from './verification-status';

/** Clés épinglées d'un contact. */
export interface KeyPin {
  /** Jeu de clés épinglé et ses clés publiques (base64url). */
  readonly keys: ContactKeySet;
  /** `true` si ces clés ont été vérifiées en personne sur cet appareil. */
  readonly verified: boolean;
}

/** Stockage clé-valeur minimal (sous-ensemble de `Storage`). */
export interface PinStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Épingles d'un compte, par identifiant de contact. */
export interface KeyPinStore {
  /**
   * Lit l'épingle d'un contact.
   *
   * @param contactId - Compte du contact.
   * @returns L'épingle du contact, ou `undefined`.
   */
  get(contactId: string): KeyPin | undefined;
  /**
   * Remplace l'épingle d'un contact, écrite aussitôt dans le stockage (ou
   * gardée en mémoire seulement si le stockage refuse).
   *
   * @param contactId - Compte du contact.
   * @param pin - Nouvelle épingle.
   */
  set(contactId: string, pin: KeyPin): void;
}

/** Préfixe des entrées : nom de l'application et version du format. */
export const KEY_PIN_PREFIX = 'lueur:contact-key-pins:v1';

/**
 * Deux jeux de clés sont-ils identiques (même jeu, mêmes octets) ?
 *
 * @param a - Premier jeu.
 * @param b - Second jeu.
 * @returns `true` si identiques.
 */
function sameKeys(a: ContactKeySet, b: ContactKeySet): boolean {
  return (
    a.keyId === b.keyId &&
    a.encryptionPublicKey === b.encryptionPublicKey &&
    a.signingPublicKey === b.signingPublicKey
  );
}

/**
 * Applique l'épinglage à l'état calculé à partir des données du serveur.
 *
 * @param serverStatus - État tiré de la vérification stockée sur le serveur
 *   (`evaluateVerification`).
 * @param keys - Jeu de clés actif transmis par le serveur, ou `null`.
 * @param pin - Épingle actuelle du contact sur cet appareil.
 * @returns L'état final et l'épingle à enregistrer (`undefined` : inchangée).
 * @example
 * ```ts
 * const { status, pin } = applyKeyPin('unverified', contact.keys, store.get(contact.userId));
 * ```
 */
export function applyKeyPin(
  serverStatus: VerificationStatus,
  keys: ContactKeySet | null,
  pin: KeyPin | undefined,
): { readonly status: VerificationStatus; readonly pin?: KeyPin } {
  if (serverStatus === 'unavailable' || keys === null) {
    return { status: 'unavailable' };
  }
  if (serverStatus === 'verified') {
    // Signature valide de MA clé sur ces clés : le serveur ne peut pas la
    // forger. C'est aussi le seul moyen de lever un état `changed`.
    return { status: 'verified', pin: { keys, verified: true } };
  }
  if (serverStatus === 'changed') {
    return { status: 'changed' };
  }
  // Aucune vérification sur le serveur.
  if (pin === undefined) {
    return { status: 'unverified', pin: { keys, verified: false } };
  }
  if (pin.verified || !sameKeys(pin.keys, keys)) {
    // Vérification effacée, ou clé changée en silence : alerte et blocage.
    return { status: 'changed' };
  }
  return { status: 'unverified' };
}

/**
 * Lit une épingle stockée, en refusant toute forme inattendue.
 *
 * @param value - Valeur désérialisée.
 * @returns L'épingle, ou `undefined`.
 */
function readPin(value: unknown): KeyPin | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const keys = record['keys'] as Record<string, unknown> | null | undefined;
  if (
    typeof record['verified'] !== 'boolean' ||
    typeof keys !== 'object' ||
    keys === null ||
    typeof keys['keyId'] !== 'string' ||
    typeof keys['encryptionPublicKey'] !== 'string' ||
    typeof keys['signingPublicKey'] !== 'string'
  ) {
    return undefined;
  }
  return {
    verified: record['verified'],
    keys: {
      keyId: keys['keyId'],
      encryptionPublicKey: keys['encryptionPublicKey'],
      signingPublicKey: keys['signingPublicKey'],
    },
  };
}

/**
 * Crée le magasin des épingles d'un compte.
 *
 * Une entrée de stockage PAR CONTACT (`<préfixe>:<compte>:<contact>`), relue
 * à chaque lecture : deux onglets qui épinglent chacun un contact ne
 * s'écrasent pas (contre-relecture de sécurité 5c-1, N2). Une seule entrée
 * pour tout le compte aurait fait perdre l'épingle écrite par l'autre onglet.
 *
 * Pourquoi tolérer un stockage illisible ou interdit : l'affichage ne doit
 * pas casser. Une épingle illisible est traitée comme absente ; une épingle
 * « vérifiée » perdue ne protège alors plus que par la vérification du
 * serveur (limite documentée). Sans stockage, une copie en mémoire garde les
 * épingles pour la session.
 *
 * @param storage - Stockage, ou `null` s'il n'est pas disponible.
 * @param ownerId - Compte de la session.
 * @returns Le magasin.
 * @example
 * ```ts
 * const store = createKeyPinStore(window.localStorage, ownerId);
 * ```
 */
export function createKeyPinStore(storage: PinStorage | null, ownerId: string): KeyPinStore {
  const keyOf = (contactId: string): string => `${KEY_PIN_PREFIX}:${ownerId}:${contactId}`;
  const session = new Map<string, KeyPin>();
  return {
    get(contactId) {
      try {
        const raw = storage?.getItem(keyOf(contactId)) ?? null;
        if (raw !== null) {
          return readPin(JSON.parse(raw));
        }
      } catch {
        // Valeur illisible ou stockage interdit : repli sur la session.
      }
      return session.get(contactId);
    },
    set(contactId, pin) {
      session.set(contactId, pin);
      try {
        storage?.setItem(keyOf(contactId), JSON.stringify(pin));
      } catch {
        // Stockage plein ou interdit : l'épingle vaut pour la session.
      }
    },
  };
}

/**
 * Efface les traces locales d'un compte (épingles des clés et révisions des
 * titres) : appelé avec l'effacement du coffre, quand l'appareil est déclaré
 * partagé (relecture de sécurité 5c-1, N5).
 *
 * @param storage - Stockage.
 * @param ownerId - Compte à effacer.
 * @param prefixes - Préfixes des entrées propres au compte.
 * @example
 * ```ts
 * clearAccountTraces(window.localStorage, userId, [KEY_PIN_PREFIX, TITLE_REVISION_PREFIX]);
 * ```
 */
export function clearAccountTraces(
  storage: PinStorage & { readonly length: number; key(index: number): string | null },
  ownerId: string,
  prefixes: readonly string[],
): void {
  const doomed: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const entry = storage.key(index);
    if (
      entry !== null &&
      prefixes.some(
        (prefix) => entry === `${prefix}:${ownerId}` || entry.startsWith(`${prefix}:${ownerId}:`),
      )
    ) {
      doomed.push(entry);
    }
  }
  for (const entry of doomed) {
    storage.removeItem(entry);
  }
}
