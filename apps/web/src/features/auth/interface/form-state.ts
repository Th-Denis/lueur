/**
 * État renvoyé par une action serveur d'authentification à son formulaire,
 * et messages affichés à l'utilisateur.
 *
 * Règles des messages :
 * - aucun ne dit si un compte existe (règle 12) ;
 * - aucun ne reprend une valeur saisie ni un détail technique (règle 5).
 */

/** État d'un formulaire après soumission. */
export interface FormState {
  /** `idle` avant toute soumission. */
  readonly status: 'idle' | 'success' | 'error';
  /** Message à afficher, en français. */
  readonly message?: string;
}

/** État initial d'un formulaire. */
export const INITIAL_FORM_STATE: FormState = { status: 'idle' };

/** Messages affichés, à un seul endroit. */
export const AUTH_MESSAGES = {
  invalidInput: 'Vérifiez les champs du formulaire.',
  signInRejected:
    'Email ou mot de passe incorrect. Si vous venez de vous inscrire, confirmez d’abord votre adresse avec le lien reçu par email.',
  throttled: 'Trop de tentatives. Réessayez un peu plus tard.',
  unavailable: 'Le service est momentanément indisponible. Réessayez dans quelques instants.',
  deviceLimit:
    'Ce compte a atteint le nombre maximal d’appareils. Déconnectez un ancien appareil, ou réessayez demain.',
  signUpRequested:
    'Si cette adresse peut être utilisée, un email de confirmation vient de vous être envoyé. Ouvrez le lien depuis ce navigateur.',
  pwnedPassword:
    'Ce mot de passe figure dans une fuite de données connue. Choisissez-en un autre, que vous n’utilisez nulle part ailleurs.',
  emailLinkRequested:
    'Si un compte correspond à cette adresse, un email vient de vous être envoyé. Ouvrez le lien depuis ce navigateur.',
  passwordResetNotAllowed:
    'Ce lien de réinitialisation a expiré. Demandez-en un nouveau depuis la page « Mot de passe oublié ».',
  passwordUpdated: 'Votre mot de passe a été changé. Vos autres appareils ont été déconnectés.',
  passwordUpdatedOthersPending:
    'Votre mot de passe a été changé, mais vos autres appareils n’ont pas pu être déconnectés. Reconnectez-vous puis réessayez, ou contactez-nous.',
  pseudoUnavailable: 'Ce pseudo n’est pas disponible. Essayez-en un autre.',
  pseudoRejected: 'Ce pseudo ne peut pas être enregistré pour le moment.',
  notSignedIn: 'Votre session a expiré. Reconnectez-vous.',
  mfaRequired:
    'Votre compte est protégé par la validation en deux étapes : reconnectez-vous et saisissez un code.',
  mfaRejected:
    'Code incorrect ou déjà utilisé. Attendez le code suivant de votre application, puis réessayez.',
  recoveryCodeRejected: 'Code de secours incorrect ou déjà utilisé.',
  mfaRequiredForReset:
    'Votre compte est protégé par la validation en deux étapes : reconnectez-vous par le lien de réinitialisation, puis saisissez un code.',
  reauthenticationRequired:
    'Par sécurité, cette opération exige une connexion de moins de 10 minutes. Déconnectez-vous, reconnectez-vous, puis réessayez.',
  mfaAlreadyEnabled: 'La validation en deux étapes est déjà active.',
  mfaNotEnabled: 'La validation en deux étapes n’est pas active.',
  enrollmentExpired: 'Cette activation a expiré. Recommencez depuis le début.',
  mfaEnabled:
    'Validation en deux étapes activée. Notez vos codes de secours dans un endroit sûr : ils ne seront plus affichés.',
  mfaDisabled: 'Validation en deux étapes retirée.',
  currentPasswordRejected: 'Mot de passe actuel incorrect.',
  signOutEverywhereFailed:
    'La déconnexion de vos appareils n’a pas pu être confirmée. Réessayez dans quelques instants.',
} as const;

/**
 * Raccourci : état d'erreur avec un message.
 *
 * @param message - Message à afficher.
 * @returns L'état d'erreur.
 */
export function errorState(message: string): FormState {
  return { status: 'error', message };
}

/**
 * Raccourci : état de succès avec un message.
 *
 * @param message - Message à afficher.
 * @returns L'état de succès.
 */
export function successState(message: string): FormState {
  return { status: 'success', message };
}

/** Facteur TOTP en cours d'activation, montré au client (QR code et secret). */
export interface PendingEnrollmentView {
  /** Identifiant du facteur (renvoyé par le formulaire de confirmation). */
  readonly factorId: string;
  /** Image du QR code (adresse `data:` d'un SVG produit par Supabase Auth). */
  readonly qrCodeDataUrl: string;
  /** Secret à saisir à la main si le QR code ne peut pas être lu. */
  readonly secret: string;
}

/**
 * État du parcours d'activation de la MFA.
 *
 * Les codes de secours ne vivent que dans cet état, côté client, le temps de
 * l'affichage : ils ne sont ni stockés en clair ni renvoyés une seconde fois.
 */
export interface EnrollmentFormState extends FormState {
  /** Facteur en attente de confirmation, après « Activer ». */
  readonly pending?: PendingEnrollmentView;
  /** Codes de secours, après la confirmation (affichés une seule fois). */
  readonly recoveryCodes?: readonly string[];
}

/** État initial du parcours d'activation. */
export const INITIAL_ENROLLMENT_STATE: EnrollmentFormState = { status: 'idle' };
