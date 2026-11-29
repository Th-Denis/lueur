'use client';

/**
 * Bouton seul relié à une action serveur sans champ (retirer la MFA,
 * déconnecter tous les appareils), avec le message renvoyé par l'action,
 * annoncé aux lecteurs d'écran.
 */
import { useActionState, type ReactNode } from 'react';

import { INITIAL_FORM_STATE, type FormState } from '../form-state';

/** Propriétés du bouton. */
export interface ActionButtonProps {
  /** Action serveur appelée au clic. */
  readonly action: () => Promise<FormState>;
  /** Libellé du bouton. */
  readonly label: string;
}

/**
 * @param props - Voir `ActionButtonProps`.
 * @returns Le formulaire réduit à un bouton.
 */
export function ActionButton({ action, label }: ActionButtonProps): ReactNode {
  const [state, formAction, pending] = useActionState(action, INITIAL_FORM_STATE);
  const isError = state.status === 'error';
  return (
    <form action={formAction} className="auth-form">
      <button type="submit" disabled={pending}>
        {pending ? 'Patientez…' : label}
      </button>
      {state.message === undefined ? null : (
        <p
          className={
            isError ? 'auth-form__message auth-form__message--error' : 'auth-form__message'
          }
          role={isError ? 'alert' : 'status'}
        >
          {state.message}
        </p>
      )}
    </form>
  );
}
