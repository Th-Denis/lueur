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
  newPasswordSchema,
  PASSWORD_MAX_BYTES,
  PASSWORD_MIN_LENGTH,
  passwordResetInputSchema,
  PSEUDO_PATTERN,
  pseudoInputSchema,
  pseudoSchema,
  signInInputSchema,
  signUpInputSchema,
  timezoneSchema,
  type EmailOnlyInput,
  type PasswordResetInput,
  type PseudoInput,
  type SignInInput,
  type SignUpInput,
} from './auth/schemas';
