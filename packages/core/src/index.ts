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
 * - `contacts/schemas` : invitation par email ou pseudo, réponse à une
 *   invitation et retrait d'un contact (4b), vérification signée des clés
 *   d'un contact (4c) ;
 * - `calendars/schemas` : titre d'un calendrier (validé dans le navigateur)
 *   et entrées des actions des calendriers et des destinataires (5c-1) ;
 * - `ids/uuid-v7` : identifiants UUID v7 générés par le client (5c-1).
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
export { generateUuidV7, isUuidV7, UUID_V7_PATTERN, type RandomFill } from './ids/uuid-v7';
export { base64UrlToBytes, bytesToBase64Url, bytesToHex, hexToBytes } from './encoding/bytes';
export {
  DEVICE_CHALLENGE_BYTES,
  deviceChallengeResponseSchema,
  KEY_BACKUP_BYTES,
  kdfParamsSchema,
  keyPublicationInputSchema,
  PUBLIC_KEY_BYTES,
  SIGNATURE_BYTES,
  type DeviceChallengeResponse,
  type KeyPublicationInput,
} from './keys/schemas';
