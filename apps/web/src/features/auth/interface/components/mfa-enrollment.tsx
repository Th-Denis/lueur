'use client';

/**
 * Parcours d'activation de la MFA (composant client, étape 3b-2).
 *
 * Trois temps :
 * 1. « Activer » : le serveur crée un facteur TOTP non vérifié et renvoie le
 *    QR code et le secret ;
 * 2. l'utilisateur scanne le QR code et saisit un premier code ;
 * 3. le serveur vérifie le code et renvoie les 10 codes de secours, affichés
 *    UNE seule fois (ils ne vivent que dans l'état de ce composant).
 *
 * Le QR code est une image SVG affichée par `<img>` (adresse `data:`) : aucun
 * script n'y est exécuté, et la CSP l'autorise (`img-src data:`).
 *
 * Pourquoi ce composant reste monté quand la MFA est active (il affiche alors
 * `children`) : la confirmation change les cookies de session, et Next.js
 * recalcule la page côté serveur. Si la page remplaçait ce composant par un
 * autre, son état (les codes de secours) serait perdu avant d'être lu.
 */
import { totpCodeSchema } from '@lueur/core';
import { useActionState, useState, type ReactNode } from 'react';

import { INITIAL_ENROLLMENT_STATE, type EnrollmentFormState } from '../form-state';

/** Propriétés du parcours. */
export interface MfaEnrollmentProps {
  /** Action serveur « Activer ». */
  readonly start: () => Promise<EnrollmentFormState>;
  /** Action serveur de confirmation par un premier code. */
  readonly confirm: (
    previous: EnrollmentFormState,
    formData: FormData,
  ) => Promise<EnrollmentFormState>;
  /** La MFA est déjà active : afficher `children` au lieu du parcours. */
  readonly enabled: boolean;
  /** Contenu affiché quand la MFA est active (état, retrait). */
  readonly children?: ReactNode;
}

/**
 * Affiche le message d'un état, annoncé aux lecteurs d'écran.
 *
 * @param props - État à afficher.
 * @returns Le message, ou rien.
 */
function StateMessage({ state }: { readonly state: EnrollmentFormState }): ReactNode {
  if (state.message === undefined) {
    return null;
  }
  const isError = state.status === 'error';
  return (
    <p
      className={isError ? 'auth-form__message auth-form__message--error' : 'auth-form__message'}
      role={isError ? 'alert' : 'status'}
    >
      {state.message}
    </p>
  );
}

/**
 * @param props - Voir `MfaEnrollmentProps`.
 * @returns Le parcours d'activation.
 */
export function MfaEnrollment({
  start,
  confirm,
  enabled,
  children,
}: MfaEnrollmentProps): ReactNode {
  const [startState, startAction, starting] = useActionState(start, INITIAL_ENROLLMENT_STATE);
  const [confirmState, confirmAction, confirming] = useActionState(
    confirm,
    INITIAL_ENROLLMENT_STATE,
  );
  const [clientError, setClientError] = useState<string | null>(null);

  // 3. Codes de secours : affichés une seule fois.
  if (confirmState.recoveryCodes !== undefined) {
    return (
      <section aria-labelledby="recovery-codes-title">
        <StateMessage state={confirmState} />
        <h3 id="recovery-codes-title">Vos codes de secours</h3>
        <p>
          Chaque code ne sert qu’une fois. Si vous perdez votre téléphone, l’un d’eux vous permettra
          de vous connecter ; la validation en deux étapes sera alors retirée.
        </p>
        <ul className="recovery-codes">
          {confirmState.recoveryCodes.map((code) => (
            <li key={code}>
              <code>{code}</code>
            </li>
          ))}
        </ul>
      </section>
    );
  }

  if (enabled) {
    return children;
  }

  // 2. Le facteur en attente vient de la confirmation (code faux) ou du début.
  const pending = confirmState.pending ?? startState.pending;
  if (pending !== undefined) {
    /**
     * Valide le code puis transmet le formulaire.
     *
     * @param formData - Données saisies.
     */
    const submit = (formData: FormData): void => {
      if (!totpCodeSchema.safeParse(formData.get('code')).success) {
        setClientError('Le code fait 6 chiffres.');
        return;
      }
      setClientError(null);
      confirmAction(formData);
    };
    const shown: EnrollmentFormState =
      clientError === null ? confirmState : { status: 'error', message: clientError };
    return (
      <section aria-labelledby="enrollment-title">
        <h3 id="enrollment-title">Scannez ce QR code</h3>
        <p>
          Ouvrez votre application d’authentification (par exemple Aegis, Ente Auth ou celle de
          votre gestionnaire de mots de passe) et scannez ce QR code.
        </p>
        {/* Image locale (adresse data:), sans optimisation Next.js possible. */}
        {/* eslint-disable-next-line @next/next/no-img-element -- QR code en SVG fourni par le serveur. */}
        <img
          className="totp-qr-code"
          src={pending.qrCodeDataUrl}
          alt="QR code d’activation de la validation en deux étapes"
          width={200}
          height={200}
        />
        <p>
          Impossible de scanner ? Saisissez cette clé dans l’application :{' '}
          <code className="totp-secret">{pending.secret}</code>
        </p>
        <form action={submit} className="auth-form" noValidate>
          <input type="hidden" name="factorId" value={pending.factorId} />
          <div className="auth-form__field">
            <label htmlFor="enrollment-code">Code à 6 chiffres affiché par l’application</label>
            <input
              id="enrollment-code"
              name="code"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              required
            />
          </div>
          <button type="submit" disabled={confirming}>
            {confirming ? 'Patientez…' : 'Activer'}
          </button>
          <StateMessage state={shown} />
        </form>
      </section>
    );
  }

  // 1. Début du parcours (ou échec de la confirmation : on recommence).
  return (
    <form action={startAction} className="auth-form">
      <button type="submit" disabled={starting}>
        {starting ? 'Patientez…' : 'Activer la validation en deux étapes'}
      </button>
      <StateMessage state={confirmState.status === 'error' ? confirmState : startState} />
    </form>
  );
}
