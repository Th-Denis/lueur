/**
 * API publique de `@lueur/crypto`, liée à une implémentation de libsodium.
 *
 * Rôle : offrir aux applications un objet unique, obtenu une fois au
 * démarrage (`loadLueurCrypto`), dont toutes les fonctions sont synchrones.
 * La même API peut être construite sur n'importe quelle implémentation
 * (`createLueurCrypto`) : c'est ce qui permet d'exécuter exactement la même
 * suite de conformité dans Node, dans un navigateur et dans l'app mobile.
 *
 * Volontairement absent : les fonctions élémentaires (chiffrer un média,
 * ouvrir une clé enveloppée, vérifier une signature). Les applications ne
 * disposent que de fonctions composites (`sealItem`, `openItemMedia`,
 * `extendItemGrant`), qui imposent l'ordre des vérifications (relecture de
 * sécurité, N2).
 *
 * Étape 3c-1 : `pickRecoveryPhraseCheck` (confirmation de la phrase) et
 * `signDeviceChallenge` (preuve de possession de la clé de signature) sont
 * ajoutés. Seule la SIGNATURE du défi est ici : le tirage et la vérification
 * se font sur le serveur (`@lueur/crypto/server`), le seul à qui l'on puisse
 * confier la décision « appareil vérifié ».
 *
 * Étape 4c : `signContactVerification` et `verifyContactVerification`
 * (vérification des clés d'un contact, signée par le propriétaire, ADR 0013).
 * La vérification est ici, côté appareil : c'est l'appareil, et non le
 * serveur, qui décide si un contact est vérifié.
 *
 * Étape 5b : `sealCalendarTitle` et `openCalendarTitle` (titre d'un
 * calendrier scellé et signé pour chaque membre, ADR 0015). Comme pour les
 * items, l'ouverture impose l'ordre des vérifications.
 *
 * Étape 5c-1 : `randomBytes`, l'aléa de libsodium pour les parties
 * aléatoires des identifiants UUID v7 tirés par le client (ADR 0016, D2).
 * Pourquoi ici : la règle 2 réserve tout aléa à `packages/crypto` (l'objet
 * global `crypto` est interdit ailleurs par le lint).
 *
 * Étape 5c-2 : `extendItemGrant` (accès à un item existant pour un
 * destinataire ajouté après coup, ADR 0017) : l'expéditeur vérifie sa propre
 * signature avant d'ouvrir la clé de contenu, puis l'enveloppe et signe.
 * Comme `sealItem`, c'est une fonction composite : l'enveloppement et la
 * vérification élémentaires ne sont toujours pas exposés.
 *
 * ADR 0036 : `sealItemReaction` et `openItemReaction` (réaction d'un
 * destinataire sur une photo, scellée pour l'expéditeur et pour l'auteur,
 * signée par l'auteur), puis `signItemReactionRemoval` et
 * `verifyItemReactionRemoval` (retrait signé, ou « tombe »). L'ouverture
 * impose l'ordre des vérifications.
 */
import { openCalendarTitle, sealCalendarTitle } from './calendar-title';
import { signContactVerification, verifyContactVerification } from './contact-verification';
import { signDeviceChallenge } from './device-challenge';
import { guardRandom } from './errors';
import { computeKeyFingerprint, computeSafetyNumber } from './fingerprint';
import { openItemMedia, sealItem } from './item';
import { extendItemGrant } from './item-grant';
import {
  openItemReaction,
  sealItemReaction,
  signItemReactionRemoval,
  verifyItemReactionRemoval,
} from './item-reaction';
import {
  createDeviceTransferKeyPair,
  deviceTransferSessionForTarget,
  joinDeviceTransferAsSource,
  openDeviceTransfer,
  sealDeviceTransfer,
  wipeDeviceTransferSession,
} from './device-transfer';
import { generateUserKeyPairs, getPublicKeys } from './keys';
import { createPasskeyKeyBackup, restorePasskeyKeyBackup } from './passkey-backup';
import {
  createKeyBackup,
  generateRecoveryPhrase,
  normalizeRecoveryPhrase,
  pickRecoveryPhraseCheck,
  restoreKeyBackup,
} from './recovery';
import { loadSodiumBackend } from './sodium/backend';
import type { SodiumBackend } from './sodium/sodium-backend';

/**
 * Retire le premier paramètre (l'implémentation libsodium) d'une fonction.
 * Pourquoi : les fonctions du domaine reçoivent l'implémentation en paramètre
 * pour être testables ; l'API l'a déjà, l'appelant n'a pas à la fournir.
 */
type Bound<F> = F extends (sodium: SodiumBackend, ...rest: infer A) => infer R
  ? (...args: A) => R
  : never;

/**
 * Opérations cryptographiques de Lueur, prêtes à l'emploi.
 *
 * Chaque méthode est la fonction du domaine du même nom, déjà liée à
 * l'implémentation libsodium : paramètres, valeur de retour et erreurs
 * (`@throws`) sont documentés sur cette fonction (item.ts, keys.ts,
 * fingerprint.ts, recovery.ts, device-challenge.ts, contact-verification.ts,
 * calendar-title.ts, item-grant.ts).
 * Les erreurs documentées sont des `CryptoError`.
 */
export interface LueurCrypto {
  /** Nom de l'implémentation libsodium utilisée (rapports de conformité). */
  readonly backendName: SodiumBackend['name'];
  /** Génère les paires de clés d'un nouvel utilisateur. */
  readonly generateUserKeyPairs: Bound<typeof generateUserKeyPairs>;
  /** Extrait les clés publiques à publier. */
  readonly getPublicKeys: typeof getPublicKeys;
  /** Chiffre, enveloppe et signe un item pour tous ses destinataires. */
  readonly sealItem: Bound<typeof sealItem>;
  /** Vérifie puis déchiffre la photo ou la miniature d'un item. */
  readonly openItemMedia: Bound<typeof openItemMedia>;
  /** Donne l'accès à un item existant à un destinataire ajouté après coup (étape 5c-2). */
  readonly extendItemGrant: Bound<typeof extendItemGrant>;
  /** Empreinte de sécurité d'un utilisateur. */
  readonly computeKeyFingerprint: Bound<typeof computeKeyFingerprint>;
  /** Numéro de sécurité d'un couple d'utilisateurs. */
  readonly computeSafetyNumber: Bound<typeof computeSafetyNumber>;
  /** Génère une phrase de récupération de 12 mots. */
  readonly generateRecoveryPhrase: Bound<typeof generateRecoveryPhrase>;
  /** Tire les positions des mots à ressaisir pour confirmer la phrase. */
  readonly pickRecoveryPhraseCheck: Bound<typeof pickRecoveryPhraseCheck>;
  /** Valide et normalise une phrase saisie. */
  readonly normalizeRecoveryPhrase: typeof normalizeRecoveryPhrase;
  /** Chiffre les clés privées pour la sauvegarde sur le serveur. */
  readonly createKeyBackup: Bound<typeof createKeyBackup>;
  /** Restaure les clés privées depuis la sauvegarde. */
  readonly restoreKeyBackup: Bound<typeof restoreKeyBackup>;
  /** Chiffre les clés privées avec la sortie PRF d'une passkey (ADR 0032). */
  readonly createPasskeyKeyBackup: Bound<typeof createPasskeyKeyBackup>;
  /** Restaure les clés privées avec la sortie PRF d'une passkey (ADR 0032). */
  readonly restorePasskeyKeyBackup: Bound<typeof restorePasskeyKeyBackup>;
  /** Tire la paire éphémère du nouvel appareil (transfert par QR, ADR 0047). */
  readonly createDeviceTransferKeyPair: Bound<typeof createDeviceTransferKeyPair>;
  /** Établit la session de l'appareil vérifié après lecture du QR (ADR 0047). */
  readonly joinDeviceTransferAsSource: Bound<typeof joinDeviceTransferAsSource>;
  /** Établit la session du nouvel appareil (ADR 0047). */
  readonly deviceTransferSessionForTarget: Bound<typeof deviceTransferSessionForTarget>;
  /** Chiffre les clés privées pour le nouvel appareil (ADR 0047). */
  readonly sealDeviceTransfer: Bound<typeof sealDeviceTransfer>;
  /** Déchiffre les clés privées reçues (ADR 0047). */
  readonly openDeviceTransfer: Bound<typeof openDeviceTransfer>;
  /** Efface le secret d'une session de transfert (ADR 0047). */
  readonly wipeDeviceTransferSession: Bound<typeof wipeDeviceTransferSession>;
  /** Signe le défi de vérification de l'appareil (étape 3c-1). */
  readonly signDeviceChallenge: Bound<typeof signDeviceChallenge>;
  /** Signe la vérification des clés d'un contact (étape 4c). */
  readonly signContactVerification: Bound<typeof signContactVerification>;
  /** Revérifie la vérification d'un contact avec la clé du coffre local (étape 4c). */
  readonly verifyContactVerification: Bound<typeof verifyContactVerification>;
  /** Scelle et signe le titre d'un calendrier pour chaque membre (étape 5b). */
  readonly sealCalendarTitle: Bound<typeof sealCalendarTitle>;
  /** Vérifie puis ouvre ma copie du titre d'un calendrier (étape 5b). */
  readonly openCalendarTitle: Bound<typeof openCalendarTitle>;
  /** Scelle et signe une réaction sur une photo (ADR 0036). */
  readonly sealItemReaction: Bound<typeof sealItemReaction>;
  /** Vérifie puis ouvre une réaction sur une photo (ADR 0036). */
  readonly openItemReaction: Bound<typeof openItemReaction>;
  /** Signe le retrait d'une réaction (tombe, ADR 0036). */
  readonly signItemReactionRemoval: Bound<typeof signItemReactionRemoval>;
  /** Vérifie le retrait signé d'une réaction (tombe, ADR 0036). */
  readonly verifyItemReactionRemoval: Bound<typeof verifyItemReactionRemoval>;
  /**
   * Octets aléatoires de libsodium (`randombytes_buf`,
   * https://doc.libsodium.org/generating_random_data), pour les parties
   * aléatoires des identifiants UUID v7 (étape 5c-1). Jamais pour une clé :
   * les clés sont générées par les fonctions qui les utilisent.
   *
   * @param length - Nombre d'octets, entier de 1 à 1024.
   * @returns Un nouveau tableau de `length` octets aléatoires.
   * @throws {RangeError} si `length` n'est pas un entier de 1 à 1024 (erreur
   *   de programmation, pas une `CryptoError`).
   * @throws {CryptoError} `RANDOM_SOURCE_UNAVAILABLE` si le générateur échoue.
   * @example
   * ```ts
   * const calendarId = generateUuidV7((bytes) => bytes.set(crypto.randomBytes(bytes.length)));
   * ```
   */
  readonly randomBytes: (length: number) => Uint8Array;
  /** Efface au mieux un tampon contenant un secret. */
  readonly wipe: (buffer: Uint8Array) => void;
}

/**
 * Construit l'API sur une implémentation de libsodium donnée.
 *
 * Pourquoi `Object.freeze` : l'objet est partagé par toute l'application ;
 * personne ne doit pouvoir remplacer une de ses méthodes après coup.
 *
 * @param sodium - Implémentation déjà initialisée.
 * @returns L'API cryptographique de Lueur, figée.
 * @example
 * ```ts
 * // Suite de conformité : même API sur une implémentation choisie.
 * const crypto = createLueurCrypto(await loadSodiumBackend());
 * ```
 */
export function createLueurCrypto(sodium: SodiumBackend): LueurCrypto {
  return Object.freeze({
    backendName: sodium.name,
    generateUserKeyPairs: () => generateUserKeyPairs(sodium),
    getPublicKeys,
    sealItem: (...args) => sealItem(sodium, ...args),
    openItemMedia: (...args) => openItemMedia(sodium, ...args),
    extendItemGrant: (...args) => extendItemGrant(sodium, ...args),
    computeKeyFingerprint: (...args) => computeKeyFingerprint(sodium, ...args),
    computeSafetyNumber: (...args) => computeSafetyNumber(sodium, ...args),
    generateRecoveryPhrase: () => generateRecoveryPhrase(sodium),
    normalizeRecoveryPhrase,
    pickRecoveryPhraseCheck: () => pickRecoveryPhraseCheck(sodium),
    createKeyBackup: (...args) => createKeyBackup(sodium, ...args),
    restoreKeyBackup: (...args) => restoreKeyBackup(sodium, ...args),
    createPasskeyKeyBackup: (...args) => createPasskeyKeyBackup(sodium, ...args),
    restorePasskeyKeyBackup: (...args) => restorePasskeyKeyBackup(sodium, ...args),
    createDeviceTransferKeyPair: () => createDeviceTransferKeyPair(sodium),
    joinDeviceTransferAsSource: (...args) => joinDeviceTransferAsSource(sodium, ...args),
    deviceTransferSessionForTarget: (...args) => deviceTransferSessionForTarget(sodium, ...args),
    sealDeviceTransfer: (...args) => sealDeviceTransfer(sodium, ...args),
    openDeviceTransfer: (...args) => openDeviceTransfer(sodium, ...args),
    wipeDeviceTransferSession: (...args) => {
      wipeDeviceTransferSession(sodium, ...args);
    },
    signDeviceChallenge: (...args) => signDeviceChallenge(sodium, ...args),
    signContactVerification: (...args) => signContactVerification(sodium, ...args),
    verifyContactVerification: (...args) => verifyContactVerification(sodium, ...args),
    sealCalendarTitle: (...args) => sealCalendarTitle(sodium, ...args),
    openCalendarTitle: (...args) => openCalendarTitle(sodium, ...args),
    sealItemReaction: (...args) => sealItemReaction(sodium, ...args),
    openItemReaction: (...args) => openItemReaction(sodium, ...args),
    signItemReactionRemoval: (...args) => signItemReactionRemoval(sodium, ...args),
    verifyItemReactionRemoval: (...args) => {
      verifyItemReactionRemoval(sodium, ...args);
    },
    randomBytes: (length) => {
      // Borne défensive : un identifiant n'a besoin que de 16 octets ; une
      // longueur absurde est une erreur de programmation.
      if (!Number.isSafeInteger(length) || length < 1 || length > 1024) {
        throw new RangeError('Longueur d’aléa invalide.');
      }
      // Aléa de libsodium, `randombytes_buf`
      // (https://doc.libsodium.org/generating_random_data) ; une panne devient
      // une `CryptoError` RANDOM_SOURCE_UNAVAILABLE, comme les autres tirages.
      return guardRandom(() => sodium.randomBytes(length));
    },
    wipe: (buffer) => {
      sodium.wipe(buffer);
    },
  } satisfies LueurCrypto);
}

/** API partagée : libsodium n'est initialisé qu'une fois par processus. */
let cryptoPromise: Promise<LueurCrypto> | undefined;

/**
 * Charge libsodium pour la plateforme courante (WebAssembly sur le web,
 * natif sur iOS et Android) et renvoie l'API.
 *
 * Appels multiples sans coût : la même promesse est renvoyée à chaque appel.
 *
 * @returns L'API cryptographique de Lueur.
 * @throws La promesse est rejetée, avec l'erreur d'origine de la
 *   bibliothèque, si libsodium ne peut pas être initialisé (WebAssembly
 *   indisponible, par exemple). Ce n'est pas une `CryptoError`.
 * @example
 * ```ts
 * const crypto = await loadLueurCrypto();
 * const keys = crypto.generateUserKeyPairs();
 * ```
 */
export function loadLueurCrypto(): Promise<LueurCrypto> {
  cryptoPromise ??= loadSodiumBackend().then(createLueurCrypto);
  return cryptoPromise;
}
