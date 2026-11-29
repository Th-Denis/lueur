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
