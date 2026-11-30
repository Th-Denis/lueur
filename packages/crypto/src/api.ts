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
 * disposent que de `sealItem` et `openItemMedia`, qui imposent l'ordre des
 * vérifications (relecture de sécurité, N2).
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
 */
import { openCalendarTitle, sealCalendarTitle } from './calendar-title';
import { signContactVerification, verifyContactVerification } from './contact-verification';
import { signDeviceChallenge } from './device-challenge';
import { computeKeyFingerprint, computeSafetyNumber } from './fingerprint';
import { openItemMedia, sealItem } from './item';
import { generateUserKeyPairs, getPublicKeys } from './keys';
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
 * calendar-title.ts).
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
    computeKeyFingerprint: (...args) => computeKeyFingerprint(sodium, ...args),
    computeSafetyNumber: (...args) => computeSafetyNumber(sodium, ...args),
    generateRecoveryPhrase: () => generateRecoveryPhrase(sodium),
    normalizeRecoveryPhrase,
    pickRecoveryPhraseCheck: () => pickRecoveryPhraseCheck(sodium),
    createKeyBackup: (...args) => createKeyBackup(sodium, ...args),
    restoreKeyBackup: (...args) => restoreKeyBackup(sodium, ...args),
    signDeviceChallenge: (...args) => signDeviceChallenge(sodium, ...args),
    signContactVerification: (...args) => signContactVerification(sodium, ...args),
    verifyContactVerification: (...args) => verifyContactVerification(sodium, ...args),
    sealCalendarTitle: (...args) => sealCalendarTitle(sodium, ...args),
    openCalendarTitle: (...args) => openCalendarTitle(sodium, ...args),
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
