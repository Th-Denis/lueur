/**
 * Point d'entrée public de `@lueur/core`.
 *
 * Rôle : code partagé entre le web et le mobile, sans dépendance à une
 * plateforme : types du domaine, schémas de validation Zod, erreurs métier et,
 * plus tard, client API et couche d'abstraction du stockage.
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
