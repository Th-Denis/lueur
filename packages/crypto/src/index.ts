/**
 * Point d'entrée public de `@lueur/crypto`.
 *
 * Rôle : seul paquet du monorepo autorisé à faire de la cryptographie (règle 2
 * du CLAUDE.md, vérifiée par ESLint). Toutes les opérations passent par
 * libsodium : `libsodium-wrappers-sumo` sur le web, `react-native-libsodium`
 * sur mobile (ADR 0007). Exceptions étroites, toutes dans ce paquet : le nonce
 * CSP (ADR 0004), le SHA-1 de Have I Been Pwned (`@lueur/crypto/server`,
 * ADR 0009) et l'AES-GCM de WebCrypto du coffre local (`@lueur/crypto/web`,
 * ADR 0011).
 *
 * Ce point d'entrée est commun au navigateur, au serveur et au mobile. Les
 * fonctions propres à un environnement ont leur point d'entrée séparé
 * (`@lueur/crypto/server`, `@lueur/crypto/web`), pour qu'aucun secret du
 * serveur ni aucune API du navigateur ne se retrouve dans le mauvais bundle.
 *
 * Toute modification de ce paquet doit être signalée explicitement dans la
 * description de la PR (règle 6 du CLAUDE.md).
 */
export { createLueurCrypto, loadLueurCrypto, type LueurCrypto } from './api';
// Plafonds en clair d'un média (25 Mio photo et miniature, 50 Mio vidéo,
// ADR 0037), repris par les schémas Zod de `@lueur/core` et par la base.
export {
  ARGON2ID_MEM_LIMIT_BYTES,
  ARGON2ID_OPS_LIMIT,
  MAX_MEDIA_BYTES,
  MAX_VIDEO_BYTES,
  RECOVERY_PHRASE_WORD_COUNT,
} from './constants';
// Titre chiffré d'un calendrier (5b) : limites et taille du scellé, reprises
// par les schémas Zod et par les `CHECK` de la base.
export {
  MAX_CALENDAR_TITLE_BYTES,
  MAX_CALENDAR_TITLE_CHARACTERS,
  SEALED_CALENDAR_TITLE_BYTES,
  type CalendarTitleMember,
  type ExpectedCalendarContext,
  type OpenCalendarTitleInput,
  type SealCalendarTitleInput,
  type SealedCalendarTitle,
} from './calendar-title';
export { CSP_NONCE_BYTE_LENGTH, generateCspNonce } from './csp-nonce';
// Défi de vérification d'un appareil (3c-1) : seuls la taille et le type sont
// publics ici ; la signature passe par `LueurCrypto.signDeviceChallenge`, le
// tirage et la vérification par `@lueur/crypto/server`.
export { DEVICE_CHALLENGE_BYTES, type DeviceChallenge } from './device-challenge';
export type { ContactVerificationStatement } from './contact-verification';
export { CryptoError, type CryptoErrorCode } from './errors';
export { RECOVERY_PHRASE_CHECK_COUNT } from './recovery';
// Sauvegarde par passkey (ADR 0032) : entrée PRF fixe et tailles publiques ;
// le chiffrement passe par `LueurCrypto`.
export {
  PASSKEY_BACKUP_ENVELOPE_BYTES,
  PASSKEY_PRF_OUTPUT_BYTES,
  passkeyPrfInput,
  type CreatePasskeyKeyBackupInput,
  type RestorePasskeyKeyBackupInput,
} from './passkey-backup';
// Transfert des clés entre appareils par QR code (ADR 0047) : tailles
// publiques et types ; les opérations passent par `LueurCrypto`.
export {
  DEVICE_TRANSFER_CODE_DIGITS,
  DEVICE_TRANSFER_ENVELOPE_BYTES,
  DEVICE_TRANSFER_PUBLIC_KEY_BYTES,
  type DeviceTransferRole,
  type DeviceTransferSession,
  type JoinDeviceTransferInput,
  type TargetDeviceTransferInput,
} from './device-transfer';
export type { KeyFingerprint, UserIdentity } from './fingerprint';
export type {
  ItemRecipient,
  OpenItemMediaInput,
  SealedGrant,
  SealedItem,
  SealItemInput,
} from './item';
export type { ExtendItemGrantInput } from './item-grant';
// Réaction sur une photo (ADR 0036) : limites et taille du scellé, reprises
// par les schémas Zod et par les `CHECK` de la base.
export {
  MAX_REACTION_COMMENT_CHARACTERS,
  MAX_REACTION_EMOJI_BYTES,
  MAX_REACTION_EMOJI_CHARACTERS,
  SEALED_ITEM_REACTION_BYTES,
  type ItemReactionContent,
  type ItemReactionContext,
  type OpenItemReactionInput,
  type SealedItemReaction,
  type SealItemReactionInput,
  type SignItemReactionRemovalInput,
  type VerifyItemReactionRemovalInput,
} from './item-reaction';
export { WRAPPED_KEY_BYTES } from './key-wrapping';
export type { UserKeyPairs, UserPublicKeys } from './keys';
export type { MediaPart } from './media';
export type {
  CreateKeyBackupInput,
  KeyBackup,
  KeyBackupKdfParams,
  RestoreKeyBackupInput,
} from './recovery';
export type { ItemSignatureFields, SignedMediaType } from './signature';
export type { SodiumBackend, SodiumKeyPair } from './sodium/sodium-backend';
