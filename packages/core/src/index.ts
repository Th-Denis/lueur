/**
 * Point d'entrée public de `@lueur/core`.
 *
 * Rôle : code partagé entre le web et le mobile, sans dépendance à une
 * plateforme : types du domaine, schémas de validation Zod, erreurs métier et,
 * plus tard, client API et couche d'abstraction du stockage.
 *
 * Contenu actuel :
 * - `auth/schemas` : formulaires de l'authentification (3b) ;
 * - `encoding/bytes` : base64url et hexadécimal stricts pour transporter des
 *   octets entre le navigateur et le serveur (3c-1). Ce n'est pas de la
 *   cryptographie (règle 2 : celle-ci reste dans `@lueur/crypto`) ;
 * - `keys/schemas` : échanges de clés publiques, de sauvegarde chiffrée et de
 *   défi signé (3c-1), appliqués par les cas d'usage du serveur (règle 13) ;
 * - `devices/schemas` : déconnexion d'un appareil et réauthentification par le
 *   mot de passe (3d) ;
 * - `devices/device-transfer` : QR code et entrées des actions de l'ajout
 *   d'un appareil par QR code (ADR 0047) ;
 * - `account/schemas` : demande de suppression du compte (ADR 0049) ;
 * - `contacts/schemas` : invitation par email ou pseudo, réponse à une
 *   invitation et retrait d'un contact (4b), vérification signée des clés
 *   d'un contact (4c) ;
 * - `calendars/schemas` : titre d'un calendrier (validé dans le navigateur)
 *   et entrées des actions des calendriers et des destinataires (5c-1) ;
 * - `ids/uuid-v7` : identifiants UUID v7 générés par le client (5c-1) ;
 * - `items/schemas` : entrées des actions des photos (création, remplacement,
 *   confirmation, retrait, accès d'un destinataire ajouté) et date
 *   d'ouverture (5c-2) ;
 * - `media/photo-edits` : retouches avant chiffrement (rotation, recadrage,
 *   filtre), fonctions pures partagées avec le mobile, et schéma Zod des
 *   retouches (ADR 0033) ;
 * - `media/image-format` : format réel d'une image (signature binaire) et
 *   dimensions cibles (5c-2) ;
 * - `reactions/schemas` : contenu d'une réaction sur une photo (validé dans
 *   le navigateur avant chiffrement) et entrées de ses actions (ADR 0036) ;
 * - `recovery-kit` : PDF du kit de secours (12 mots et QR code), créé sur
 *   l'appareil sans rien transmettre (ADR 0046).
 */
export { DomainError } from './errors/domain-error';
export {
  currentPasswordSchema,
  DEFAULT_TIMEZONE,
  EMAIL_MAX_LENGTH,
  emailOnlyInputSchema,
  emailSchema,
  factorIdSchema,
  newPasswordSchema,
  PASSWORD_MAX_BYTES,
  PASSWORD_MIN_LENGTH,
  passwordChangeInputSchema,
  passwordResetInputSchema,
  PSEUDO_PATTERN,
  pseudoInputSchema,
  pseudoSchema,
  recoveryCodeInputSchema,
  signInInputSchema,
  signUpInputSchema,
  timezoneSchema,
  totpCodeSchema,
  totpEnrollmentInputSchema,
  totpVerificationInputSchema,
  type EmailOnlyInput,
  type PasswordChangeInput,
  type PasswordResetInput,
  type PseudoInput,
  type RecoveryCodeInput,
  type SignInInput,
  type SignUpInput,
  type TotpEnrollmentInput,
  type TotpVerificationInput,
} from './auth/schemas';
export {
  CALENDAR_MAX_RECIPIENTS,
  CALENDAR_TITLE_MAX_BYTES,
  CALENDAR_TITLE_MAX_CHARACTERS,
  calendarCreationInputSchema,
  calendarDeletionInputSchema,
  calendarIdSchema,
  calendarRecipientAdditionInputSchema,
  calendarRecipientRemovalInputSchema,
  calendarRenameInputSchema,
  calendarTitleSchema,
  recipientIdSchema,
  recipientTitleCopySchema,
  SEALED_CALENDAR_TITLE_BYTES,
  titleRevisionSchema,
  type CalendarCreationInput,
  type CalendarDeletionInput,
  type CalendarRecipientAdditionInput,
  type CalendarRecipientRemovalInput,
  type CalendarRenameInput,
  type RecipientTitleCopy,
} from './calendars/schemas';
export {
  contactInvitationInputSchema,
  contactRemovalInputSchema,
  contactUuidSchema,
  contactVerificationInputSchema,
  invitationResponseInputSchema,
  invitationTargetSchema,
  type ContactInvitationInput,
  type ContactRemovalInput,
  type ContactVerificationInput,
  type InvitationResponseInput,
  type InvitationTarget,
} from './contacts/schemas';
export {
  deviceIdSchema,
  deviceRevocationInputSchema,
  reauthenticationInputSchema,
  type DeviceRevocationInput,
  type ReauthenticationInput,
} from './devices/schemas';
export {
  ACCOUNT_DELETION_CONFIRMATION,
  accountDeletionConfirmationSchema,
  accountDeletionInputSchema,
  type AccountDeletionInput,
} from './account/schemas';
export {
  DEVICE_TRANSFER_QR_PREFIX,
  deviceTransferIdSchema,
  deviceTransferJoinInputSchema,
  deviceTransferQrMatrix,
  deviceTransferQrText,
  deviceTransferRefInputSchema,
  deviceTransferSealInputSchema,
  deviceTransferStartInputSchema,
  parseDeviceTransferQr,
  type DeviceTransferJoinInput,
  type DeviceTransferQr,
  type DeviceTransferSealInput,
  type DeviceTransferStartInput,
} from './devices/device-transfer';
export {
  CALENDAR_MAX_ITEMS,
  itemConfirmationInputSchema,
  itemCreationInputSchema,
  itemDeletionInputSchema,
  itemGrantSchema,
  itemIdSchema,
  itemKeyAdditionSchema,
  itemKeysAdditionInputSchema,
  itemReplacementInputSchema,
  itemRevisionSchema,
  MAX_MEDIA_BYTES,
  MAX_MEDIA_ENVELOPE_BYTES,
  MAX_SEEN_ITEMS_PER_CALL,
  MAX_VIDEO_ENVELOPE_BYTES,
  MAX_VIDEO_MEDIA_BYTES,
  maxMainEnvelopeBytes,
  maxPartEnvelopeBytes,
  mediaTypeSchema,
  type MediaType,
  MEDIA_ENVELOPE_OVERHEAD_BYTES,
  MEDIA_HASH_BYTES,
  mediaEnvelopeSizeSchema,
  mediaPartSchema,
  mediaUploadTargetSchema,
  revealLocalSchema,
  seenItemIdsSchema,
  WRAPPED_ITEM_KEY_BYTES,
  type ItemConfirmationInput,
  type ItemCreationInput,
  type ItemDeletionInput,
  type ItemGrantInput,
  type ItemKeysAdditionInput,
  type ItemReplacementInput,
  type MediaPartName,
  type MediaUploadTarget,
  type SeenItemIds,
} from './items/schemas';
export {
  detectImageFormat,
  fitWithin,
  IMAGE_SIGNATURE_BYTES,
  type ImageFormat,
  type ImageSize,
} from './media/image-format';
export {
  detectVideoFormat,
  MAX_VIDEO_DURATION_SECONDS,
  prepareVideo,
  VIDEO_SIGNATURE_BYTES,
  type PreparedVideo,
  type VideoFormat,
  type VideoRejection,
} from './media/video-format';
export {
  applyColorMatrix,
  clampCrop,
  CROP_ASPECTS,
  cropToPixels,
  dragCrop,
  filterMatrix,
  fitCropToAspect,
  FULL_CROP,
  isIdentityEdit,
  MIN_CROP_FRACTION,
  NO_EDITS,
  PHOTO_FILTER_LABELS,
  PHOTO_FILTERS,
  photoEditsSchema,
  rotatedSize,
  rotateEdits,
  sourceCrop,
  type ColorMatrix,
  type CropHandle,
  type CropRect,
  type PhotoEdits,
  type PhotoFilter,
  type PixelRect,
  type PixelSize,
  type QuarterTurns,
} from './media/photo-edits';
export { generateUuidV7, isUuidV7, UUID_V7_PATTERN, type RandomFill } from './ids/uuid-v7';
export { base64UrlToBytes, bytesToBase64Url, bytesToHex, hexToBytes } from './encoding/bytes';
export {
  DEVICE_CHALLENGE_BYTES,
  deviceChallengeResponseSchema,
  KEY_BACKUP_BYTES,
  kdfParamsSchema,
  keyPublicationInputSchema,
  passkeyBackupInputSchema,
  passkeyCredentialIdSchema,
  passkeyRemovalInputSchema,
  PUBLIC_KEY_BYTES,
  SIGNATURE_BYTES,
  type DeviceChallengeResponse,
  type KeyPublicationInput,
} from './keys/schemas';
export {
  isAllowedPushEndpoint,
  isKnownPushServiceUrl,
  pushEndpointInputSchema,
  MAX_PUSH_ENDPOINT_LENGTH,
  notificationSettingsSchema,
  PUSH_SERVICE_HOST_SUFFIXES,
  PUSH_SERVICE_HOSTS,
  pushSubscriptionSchema,
  type NotificationSettingsInput,
} from './notifications/schemas';
export {
  itemReactionDeletionInputSchema,
  itemReactionInputSchema,
  MAX_REACTION_COMMENT_CHARACTERS,
  REACTION_EMOJIS,
  reactionContentSchema,
  SEALED_ITEM_REACTION_BYTES,
  type ItemReactionDeletionInput,
  type ItemReactionInput,
  type ReactionContent,
  type ReactionEmoji,
} from './reactions/schemas';
export {
  buildRecoveryKitPdf,
  RECOVERY_KIT_FILENAME,
  recoveryKitQrMatrix,
  recoveryKitQrText,
  type RecoveryKitContent,
} from './recovery-kit/recovery-kit';
