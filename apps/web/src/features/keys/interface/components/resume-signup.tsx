'use client';

/**
 * Reprise d'une inscription abandonnée (étape 3c-2, composant client).
 *
 * Affiché sur « /bienvenue/reprise », où mène le lien de reprise envoyé par
 * email. Un bouton, et non un effet au chargement : la reprise EFFACE les
 * clés jamais prouvées du compte ; elle passe donc par une action serveur
 * (POST, protection CSRF native), jamais par l'ouverture d'une page.
 *
 * Après la reprise, les anciennes clés de ce navigateur (coffre local) sont
 * effacées aussi : elles ne correspondent plus à rien sur le serveur.
 */
import { openBrowserKeyVault } from '@lueur/crypto/web';
import { useRouter } from 'next/navigation';
import { useState, type ReactNode } from 'react';

import { restartSignupAction, type KeyActionResult } from '../actions';

/** Propriétés du composant. */
export interface ResumeSignupProps {
  /** Compte de la session (identifiant, pas un secret). */
  readonly userId: string;
}

/** Messages des refus du serveur. */
const REFUSAL_MESSAGES: Partial<
  Record<Extract<KeyActionResult, { status: 'error' }>['reason'], string>
> = {
  not_allowed:
    'Ce lien n’est plus valable (il sert dans les 10 minutes), ou votre inscription n’a pas besoin d’être reprise. Ouvrez la page de vos clés pour en redemander un.',
  not_signed_in: 'Votre session a expiré. Reconnectez-vous avec un nouveau lien.',
  mfa_required:
    'Votre compte est protégé par la validation en deux étapes : reconnectez-vous et saisissez un code.',
  throttled: 'Trop de tentatives. Réessayez un peu plus tard.',
};

/**
 * Bouton « Recommencer la création de mes clés ».
 *
 * @param props - Voir `ResumeSignupProps`.
 * @returns Le formulaire de reprise.
 * @example
 * ```tsx
 * <ResumeSignup userId={session.userId} />
 * ```
 */
export function ResumeSignup({ userId }: ResumeSignupProps): ReactNode {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** Reprend l'inscription, efface le coffre local, puis ouvre la page des clés. */
  async function restart(): Promise<void> {
    setPending(true);
    setError(null);
    const result = await restartSignupAction();
    if (result.status === 'error') {
      setPending(false);
      setError(
        REFUSAL_MESSAGES[result.reason] ??
          'Le service est momentanément indisponible. Réessayez dans quelques instants.',
      );
      return;
    }
    try {
      await (await openBrowserKeyVault()).remove(userId);
    } catch {
      // Sans gravité : ces clés n'ont plus de contrepartie sur le serveur, et
      // la création des nouvelles clés les remplacera dans le coffre.
    }
    router.replace('/bienvenue/cles');
    router.refresh();
  }

  return (
    <section>
      <p>
        Vos clés n’ont pas été mises en place, ou vous ne reconnaissez pas celles qui l’ont été. En
        recommençant, les clés créées auparavant, jamais utilisées, sont effacées, et vous en créez
        de nouvelles avec une nouvelle phrase de récupération.
      </p>
      <button
        type="button"
        disabled={pending}
        onClick={() => {
          void restart();
        }}
      >
        Recommencer la création de mes clés
      </button>
      {error === null ? null : (
        <p className="auth-form__message auth-form__message--error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
