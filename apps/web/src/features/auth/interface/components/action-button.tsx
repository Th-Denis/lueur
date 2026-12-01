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
  /** Style : principal (par défaut) ou destructif discret (ADR 0028, D3). */
  readonly variant?: 'primary' | 'danger';
}

/**
 * Bouton qui déclenche une action serveur et affiche son message (état
 * `status` en cas de succès, `alert` en cas d'erreur). Désactivé pendant
 * l'appel pour éviter les doubles envois.
 *
 * @param props - Voir `ActionButtonProps`.
 * @returns Le formulaire réduit à un bouton.
 * @example
 * ```tsx
 * <ActionButton
 *   action={signOutEverywhereAction}
 *   label="Déconnecter tous mes appareils"
 *   variant="danger"
 * />
 * ```
 */
export function ActionButton({ action, label, variant = 'primary' }: ActionButtonProps): ReactNode {
  const [state, formAction, pending] = useActionState(action, INITIAL_FORM_STATE);
  const isError = state.status === 'error';
  return (
    <form action={formAction} className="auth-form">
      <button
        type="submit"
        className={variant === 'danger' ? 'button-danger' : undefined}
        disabled={pending}
      >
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
