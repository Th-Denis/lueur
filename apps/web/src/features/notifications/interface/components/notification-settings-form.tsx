'use client';

/**
 * Formulaire des préférences de notification (étape 7b-1, ADR 0020, D4) :
 * une case « Recevoir un email le jour où une case s'ouvre ».
 *
 * Depuis l'ADR 0030 (D2), cet email n'est qu'un secours : la base ne
 * l'envoie qu'aux comptes sans aucun abonnement web push. La page le place
 * donc après le bloc « Sur cet appareil », et l'aide le dit ; l'option garde
 * son sens (couper aussi le secours).
 *
 * L'entrée est revalidée par Zod avant l'envoi (règle 13), puis par le
 * serveur. Les messages ne disent rien de plus que le motif fermé.
 */
import { notificationSettingsSchema } from '@lueur/core';
import { useId, useState, type ReactNode } from 'react';

import { updateNotificationSettingsAction, type SettingsActionResult } from '../actions';

/** Propriétés du formulaire. */
export interface NotificationSettingsFormProps {
  /** Valeur enregistrée. */
  readonly notifyByEmail: boolean;
}

/**
 * Message d'un refus. `invalid_input` et `unavailable` partagent le même
 * message : une entrée refusée ne peut venir que d'un appel forgé, inutile
 * de le distinguer d'une panne.
 *
 * @param reason - Motif fermé renvoyé par l'action.
 * @returns Le texte affiché.
 */
function errorMessage(
  reason: Extract<SettingsActionResult, { status: 'error' }>['reason'],
): string {
  switch (reason) {
    case 'throttled':
      return 'Trop de changements depuis cette connexion. Réessayez plus tard.';
    case 'not_signed_in':
      return 'Votre session a pris fin. Reconnectez-vous.';
    case 'mfa_required':
      return 'Saisissez d’abord votre code de validation en deux étapes.';
    case 'forbidden':
      return 'Cet appareil doit d’abord être vérifié.';
    case 'invalid_input':
    case 'unavailable':
      return 'Le réglage n’a pas pu être enregistré. Réessayez dans un instant.';
  }
}

/**
 * Formulaire des préférences.
 *
 * @param props - Valeur enregistrée.
 * @returns Le formulaire.
 * @example
 * ```tsx
 * <NotificationSettingsForm notifyByEmail={settings.notifyByEmail} />
 * ```
 */
export function NotificationSettingsForm({
  notifyByEmail,
}: NotificationSettingsFormProps): ReactNode {
  const checkboxId = useId();
  const hintId = useId();
  const [checked, setChecked] = useState(notifyByEmail);
  const [saved, setSaved] = useState(notifyByEmail);
  const [message, setMessage] = useState<{ readonly ok: boolean; readonly text: string } | null>(
    null,
  );
  const [pending, setPending] = useState(false);

  const submit = async (): Promise<void> => {
    setMessage(null);
    const parsed = notificationSettingsSchema.safeParse({ notifyByEmail: checked });
    if (!parsed.success) {
      setMessage({ ok: false, text: errorMessage('invalid_input') });
      return;
    }
    setPending(true);
    const result = await updateNotificationSettingsAction(parsed.data);
    setPending(false);
    if (result.status === 'ok') {
      setSaved(checked);
      setMessage({ ok: true, text: 'Réglage enregistré.' });
      return;
    }
    setMessage({ ok: false, text: errorMessage(result.reason) });
  };

  return (
    <form
      className="auth-form"
      aria-label="Notifications"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div className="auth-form__field">
        <label htmlFor={checkboxId}>
          <input
            id={checkboxId}
            name="notifyByEmail"
            type="checkbox"
            aria-describedby={hintId}
            checked={checked}
            onChange={(event) => {
              setChecked(event.target.checked);
            }}
          />{' '}
          Recevoir un email le jour où une case s’ouvre
        </label>
        <p id={hintId} className="auth-form__hint">
          Un seul email par jour au plus, sans titre, sans expéditeur et sans lien : il dit
          seulement qu’une case s’est ouverte. Il n’est envoyé que si aucun de vos appareils n’a
          activé les notifications ci-dessus : elles le remplacent.
        </p>
      </div>
      {message === null ? null : (
        <p
          className={
            message.ok ? 'auth-form__message' : 'auth-form__message auth-form__message--error'
          }
          role={message.ok ? 'status' : 'alert'}
        >
          {message.text}
        </p>
      )}
      <button type="submit" disabled={pending || checked === saved}>
        {pending ? 'Enregistrement…' : 'Enregistrer'}
      </button>
    </form>
  );
}
