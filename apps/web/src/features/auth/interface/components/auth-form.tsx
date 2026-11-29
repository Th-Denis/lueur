'use client';

/**
 * Formulaire d'authentification générique (composant client).
 *
 * Rôle :
 * - valider les champs avec les MÊMES schémas Zod que le serveur avant
 *   l'envoi (retour immédiat ; le serveur revalide toujours, règle 13) ;
 * - ajouter le fuseau du navigateur (`Intl`), seul moyen de le connaître,
 *   au moment de l'envoi ;
 * - afficher le message renvoyé par l'action serveur, annoncé aux lecteurs
 *   d'écran (`role="status"` ou `role="alert"`).
 *
 * Aucun jeton, aucun secret ne transite par ce composant : la session vit
 * dans des cookies httpOnly posés par le serveur.
 */
import {
  emailOnlyInputSchema,
  passwordResetInputSchema,
  pseudoInputSchema,
  signInInputSchema,
  signUpInputSchema,
} from '@lueur/core';
import { useActionState, useState, type ReactNode } from 'react';

import { INITIAL_FORM_STATE, type FormState } from '../form-state';

/** Schéma client à appliquer avant l'envoi, par formulaire. */
const CLIENT_SCHEMAS = {
  signUp: signUpInputSchema,
  signIn: signInInputSchema,
  emailOnly: emailOnlyInputSchema,
  passwordReset: passwordResetInputSchema,
  pseudo: pseudoInputSchema,
} as const;

/** Champ d'un formulaire. */
export interface AuthFormField {
  /** Nom du champ (clé du schéma). */
  readonly name: string;
  /** Libellé visible. */
  readonly label: string;
  /** Type HTML. */
  readonly type: 'email' | 'password' | 'text';
  /** Valeur de l'attribut `autocomplete` (gestionnaires de mots de passe). */
  readonly autoComplete: string;
  /** Aide affichée sous le champ. */
  readonly hint?: string;
}

/** Propriétés du formulaire. */
export interface AuthFormProps {
  /** Action serveur appelée à l'envoi. */
  readonly action: (previous: FormState, formData: FormData) => Promise<FormState>;
  /** Schéma client correspondant. */
  readonly schema: keyof typeof CLIENT_SCHEMAS;
  /** Champs, dans l'ordre d'affichage. */
  readonly fields: readonly AuthFormField[];
  /** Libellé du bouton. */
  readonly submitLabel: string;
  /** Ajouter le fuseau du navigateur aux données envoyées. */
  readonly includeTimezone?: boolean;
}

/**
 * @param props - Voir `AuthFormProps`.
 * @returns Le formulaire.
 */
export function AuthForm({
  action,
  schema,
  fields,
  submitLabel,
  includeTimezone = false,
}: AuthFormProps): ReactNode {
  const [serverState, formAction, pending] = useActionState(action, INITIAL_FORM_STATE);
  const [clientError, setClientError] = useState<string | null>(null);

  /**
   * Valide puis transmet le formulaire à l'action serveur.
   *
   * @param formData - Données saisies.
   */
  function submit(formData: FormData): void {
    if (includeTimezone) {
      formData.set('timezone', Intl.DateTimeFormat().resolvedOptions().timeZone);
    }
    // Seuls les champs du formulaire sont validés : les schémas sont stricts.
    const values = Object.fromEntries(
      [...fields.map((formField) => formField.name), ...(includeTimezone ? ['timezone'] : [])].map(
        (name) => [name, formData.get(name)],
      ),
    );
    const parsed = CLIENT_SCHEMAS[schema].safeParse(values);
    if (!parsed.success) {
      setClientError(parsed.error.issues[0]?.message ?? 'Vérifiez les champs du formulaire.');
      return;
    }
    setClientError(null);
    formAction(formData);
  }

  const message = clientError ?? serverState.message;
  const isError = clientError !== null || serverState.status === 'error';

  return (
    <form action={submit} className="auth-form" noValidate>
      {fields.map((formField) => (
        <div className="auth-form__field" key={formField.name}>
          <label htmlFor={formField.name}>{formField.label}</label>
          <input
            id={formField.name}
            name={formField.name}
            type={formField.type}
            autoComplete={formField.autoComplete}
            aria-describedby={formField.hint === undefined ? undefined : `${formField.name}-hint`}
            required
          />
          {formField.hint === undefined ? null : (
            <p className="auth-form__hint" id={`${formField.name}-hint`}>
              {formField.hint}
            </p>
          )}
        </div>
      ))}
      <button type="submit" disabled={pending}>
        {pending ? 'Patientez…' : submitLabel}
      </button>
      {message === undefined ? null : (
        <p
          className={
            isError ? 'auth-form__message auth-form__message--error' : 'auth-form__message'
          }
          role={isError ? 'alert' : 'status'}
        >
          {message}
        </p>
      )}
    </form>
  );
}
