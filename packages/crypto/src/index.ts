/**
 * Point d'entrée public de `@lueur/crypto`.
 *
 * Rôle : seul paquet du monorepo autorisé à faire de la cryptographie (règle 2
 * du CLAUDE.md, vérifiée par ESLint). Toutes les opérations passent par
 * libsodium : `libsodium-wrappers-sumo` sur le web, `react-native-libsodium`
 * sur mobile (ADR 0007). Seule exception, le nonce CSP (ADR 0004).
 *
 * Toute modification de ce paquet doit être signalée explicitement dans la
 * description de la PR (règle 6 du CLAUDE.md).
 */
export { createLueurCrypto, loadLueurCrypto, type LueurCrypto } from './api';
export {
  ARGON2ID_MEM_LIMIT_BYTES,
  ARGON2ID_OPS_LIMIT,
  MAX_MEDIA_BYTES,
  RECOVERY_PHRASE_WORD_COUNT,
} from './constants';
export { CSP_NONCE_BYTE_LENGTH, generateCspNonce } from './csp-nonce';
export { CryptoError, type CryptoErrorCode } from './errors';
export type { KeyFingerprint, UserIdentity } from './fingerprint';
export type {
  ItemRecipient,
  OpenItemMediaInput,
  SealedGrant,
  SealedItem,
  SealItemInput,
} from './item';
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
