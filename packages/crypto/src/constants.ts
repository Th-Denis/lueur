/**
 * Constantes cryptographiques de Lueur : tailles, versions de format,
 * contextes de séparation de domaine et paramètres Argon2id (ADR 0007).
 *
 * Pourquoi redéclarer les tailles de libsodium : la version mobile
 * (`react-native-libsodium`) n'exporte pas toutes les constantes. Les valeurs
 * ci-dessous sont celles de libsodium 1.0.x et sont vérifiées contre la version
 * web dans `constants.test.ts` : une divergence ferait échouer la CI.
 */

/** Clé publique X25519 (`crypto_box_PUBLICKEYBYTES`). */
export const BOX_PUBLIC_KEY_BYTES = 32;
/** Clé privée X25519 (`crypto_box_SECRETKEYBYTES`). */
export const BOX_PRIVATE_KEY_BYTES = 32;
/** Graine d'une paire X25519 (`crypto_box_SEEDBYTES`). */
export const BOX_SEED_BYTES = 32;
/** Surcoût d'une « sealed box » : clé éphémère + étiquette (`crypto_box_SEALBYTES`). */
export const SEALED_BOX_OVERHEAD_BYTES = 48;

/** Clé publique Ed25519 (`crypto_sign_PUBLICKEYBYTES`). */
export const SIGN_PUBLIC_KEY_BYTES = 32;
/** Clé privée Ed25519, graine + clé publique (`crypto_sign_SECRETKEYBYTES`). */
export const SIGN_PRIVATE_KEY_BYTES = 64;
/** Graine Ed25519 (`crypto_sign_SEEDBYTES`). */
export const SIGN_SEED_BYTES = 32;
/** Signature Ed25519 (`crypto_sign_BYTES`). */
export const SIGNATURE_BYTES = 64;

/** Clé XChaCha20-Poly1305 (`crypto_aead_xchacha20poly1305_ietf_KEYBYTES`). */
export const AEAD_KEY_BYTES = 32;
/** Nonce XChaCha20-Poly1305 (`crypto_aead_xchacha20poly1305_ietf_NPUBBYTES`). */
export const AEAD_NONCE_BYTES = 24;
/** Étiquette d'authentification Poly1305 (`crypto_aead_xchacha20poly1305_ietf_ABYTES`). */
export const AEAD_TAG_BYTES = 16;

/** Sel Argon2id (`crypto_pwhash_SALTBYTES`). */
export const PWHASH_SALT_BYTES = 16;

/** Empreinte BLAKE2b utilisée partout dans Lueur (256 bits). */
export const HASH_BYTES = 32;

/**
 * Version du format des fichiers chiffrés (photo, miniature).
 * Format v1 : [version (1 octet)] [nonce (24 octets)] [chiffré + étiquette].
 * Les vidéos courtes l'utilisent aussi (ADR 0037) ; un futur format en flux
 * (`secretstream`) prendrait la version 2.
 */
export const MEDIA_FORMAT_VERSION = 1;

/**
 * Version du format de la sauvegarde chiffrée des clés privées.
 * Format v1 : [version (1 octet)] [nonce (24 octets)] [chiffré + étiquette].
 */
export const KEY_BACKUP_FORMAT_VERSION = 1;

/**
 * Taille maximale en clair d'une photo ou d'une miniature (y compris celle
 * d'une vidéo) chiffrée en un bloc : 25 Mio.
 * Pourquoi : limite des specs (section 5) avant traitement ; après
 * redimensionnement, une photo est bien plus petite. Borne aussi la mémoire
 * utilisée par un chiffrement en un seul bloc. Le fichier principal d'une
 * vidéo a son propre plafond, `MAX_VIDEO_BYTES`.
 */
export const MAX_MEDIA_BYTES = 25 * 1024 * 1024;

/**
 * Taille maximale d'une vidéo chiffrée en un bloc : 50 Mio (ADR 0037, D1).
 * Pourquoi un bloc plutôt que `secretstream` : absent de
 * `react-native-libsodium` ; 50 Mio tiennent en mémoire sur un téléphone ou
 * un navigateur. Une miniature de vidéo reste bornée par `MAX_MEDIA_BYTES`.
 */
export const MAX_VIDEO_BYTES = 50 * 1024 * 1024;

/**
 * Contextes de séparation de domaine.
 * Pourquoi : chaque usage d'une clé ou d'une signature commence par une
 * étiquette propre. Une signature d'item ne peut donc jamais être réutilisée
 * comme preuve d'autre chose, et un chiffré de photo ne peut pas être
 * présenté comme une sauvegarde de clés.
 */
export const DOMAIN = {
  media: 'lueur/media/v1',
  keyBackup: 'lueur/key-backup/v1',
  itemSignature: 'lueur/item-signature/v1',
  fingerprint: 'lueur/fingerprint/v1',
  // Étape 3c-1 (ADR 0011) : message signé pour prouver la possession de la clé
  // de signature. Étiquette distincte de `itemSignature` : une signature de
  // défi ne peut jamais être présentée comme la signature d'un item.
  deviceChallenge: 'lueur/device-challenge/v1',
  // Étape 4c (ADR 0013) : vérification des clés d'un contact, signée par le
  // propriétaire. Étiquette distincte : cette signature ne peut servir ni de
  // signature d'item ni de réponse à un défi d'appareil.
  contactVerification: 'lueur/contact-verification/v1',
  // Étape 5b (ADR 0015) : copie du titre d'un calendrier, signée par le
  // propriétaire pour chaque membre. Étiquette distincte : cette signature ne
  // peut servir ni de signature d'item ni de vérification de contact.
  calendarTitle: 'lueur/calendar-title/v1',
  // ADR 0032 : sauvegarde des clés par passkey. Entrée PRF fixe, et données
  // associées de l'enveloppe : étiquettes distinctes de `keyBackup`, une
  // enveloppe par passkey ne peut pas passer pour une sauvegarde par phrase.
  passkeyPrf: 'lueur/passkey-prf/v1',
  passkeyBackup: 'lueur/passkey-backup/v1',
  // ADR 0036 : réaction d'un destinataire sur une photo, signée par son
  // auteur. Étiquette distincte : cette signature ne peut servir ni de
  // signature d'item, ni de titre, ni de vérification de contact.
  itemReaction: 'lueur/item-reaction/v1',
  // Retrait signé d'une réaction (tombe) : étiquette distincte, une tombe ne
  // peut jamais passer pour une réaction.
  itemReactionRemoval: 'lueur/item-reaction-removal/v1',
  // ADR 0047 : transfert des clés d'un appareil vérifié vers un nouvel
  // appareil (crypto_kx). Étiquette distincte : une enveloppe de transfert ne
  // peut passer ni pour une sauvegarde par phrase ni pour une par passkey.
  deviceTransfer: 'lueur/device-transfer/v1',
} as const;

/**
 * Paramètres Argon2id de la sauvegarde des clés (décision validée, ADR 0007).
 * - 3 passes (`opslimit`) et 64 Mio de mémoire (`memlimit`) : au-dessus du
 *   minimum OWASP (19 Mio, 2 passes) et supportable sur un téléphone modeste.
 * - Ce sont aussi les minimums acceptés à la restauration : un serveur qui
 *   fournirait des paramètres plus faibles est refusé (`WEAK_KDF_PARAMETERS`).
 * Les paramètres réellement utilisés sont stockés avec chaque sauvegarde
 * (`kdf_params`), pour pouvoir les augmenter plus tard sans casser l'existant.
 */
export const ARGON2ID_OPS_LIMIT = 3;

/**
 * Mémoire Argon2id de la sauvegarde des clés : 64 Mio (`memlimit`, en octets).
 * Valeur par défaut à la création et minimum accepté à la restauration (voir
 * `ARGON2ID_OPS_LIMIT` pour la justification).
 */
export const ARGON2ID_MEM_LIMIT_BYTES = 64 * 1024 * 1024;

/**
 * Plafond de passes Argon2id accepté à la restauration, pour qu'un serveur
 * malveillant ne puisse pas bloquer l'appareil avec des paramètres démesurés
 * (déni de service).
 */
export const ARGON2ID_MAX_OPS_LIMIT = 10;

/**
 * Plafond de mémoire Argon2id accepté à la restauration : 256 Mio.
 * Pourquoi 256 Mio : quatre fois la valeur actuelle, de la marge pour la
 * renforcer, sans risquer de tuer l'app sur un téléphone modeste (abaissé de
 * 512 Mio après la relecture de sécurité, ADR 0007).
 */
export const ARGON2ID_MAX_MEM_LIMIT_BYTES = 256 * 1024 * 1024;

/** Nombre de mots de la phrase de récupération (12 × 11 bits = 132 bits). */
export const RECOVERY_PHRASE_WORD_COUNT = 12;
