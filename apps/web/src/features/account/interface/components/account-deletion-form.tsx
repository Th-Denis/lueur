'use client';

/**
 * Formulaire « Supprimer mon compte » (réglages de sécurité, ADR 0049, D2).
 *
 * Parcours en deux temps, pour éviter un clic malheureux :
 * 1. un bouton « Supprimer mon compte… » ouvre le formulaire (rien n'est
 *    demandé au serveur) ;
 * 2. le formulaire explique ce qui sera perdu et demande la confirmation
 *    tapée, le mot de passe et, si le compte a la validation en deux étapes,
 *    le code de l'application d'authentification.
 *
 * Toutes les décisions sont prises par l'action serveur et la base ; la
 * validation Zod côté client ne sert qu'à répondre vite (règle 13 : elle est
 * refaite côté serveur).
 *
 * Après le succès, ce navigateur efface le coffre local des clés et les
 * traces du compte, se désabonne du web push, puis quitte vers
 * `/compte-supprime` par un rechargement complet (aucun état React du compte
 * ne survit).
 */
import { ACCOUNT_DELETION_CONFIRMATION, accountDeletionInputSchema } from '@lueur/core';
import { useId, useState, type ReactNode } from 'react';

import { unsubscribeThisDevice } from '../../../notifications/interface/push-browser';
import { wipeAccountFromThisBrowser } from '../../../keys/interface/local-account-wipe';
import { deleteAccountAction, type AccountDeletionActionResult } from '../actions';

/** Propriétés du formulaire. */
export interface AccountDeletionFormProps {
  /** Compte de la session (identifiant, pas un secret) : effacement local. */
  readonly userId: string;
  /** Le compte a la validation en deux étapes : le code est demandé d'emblée. */
  readonly mfaEnabled: boolean;
}

/** Motifs de refus renvoyés par l'action serveur. */
type ErrorReason = Extract<AccountDeletionActionResult, { status: 'error' }>['reason'];

/**
 * Message d'une panne ou d'une réponse inattendue. Pourquoi il n'affirme pas
 * que le compte est intact (relecture de sécurité ADR 0049, N5) : après une
 * coupure réseau ou une réponse illisible, la base a pu supprimer le compte ;
 * recharger la page tranche (session refusée si le compte n'existe plus).
 */
const GENERIC_ERROR =
  'La suppression n’a pas pu être confirmée. Rechargez la page : si vous êtes déconnecté, votre compte a été supprimé ; sinon, réessayez dans quelques instants.';

/**
 * Messages des refus du serveur (fixes : aucune donnée du compte). Tous
 * précisent, quand c'est utile, que rien n'a été supprimé.
 */
const REFUSAL_MESSAGES: Record<ErrorReason, string> = {
  invalid_input: `Tapez ${ACCOUNT_DELETION_CONFIRMATION} et votre mot de passe.`,
  not_signed_in: 'Votre session a expiré. Reconnectez-vous.',
  mfa_required:
    'Votre compte est protégé par la validation en deux étapes : reconnectez-vous et saisissez un code.',
  code_required: 'Saisissez aussi le code de votre application d’authentification.',
  rejected: 'Mot de passe ou code incorrect. Votre compte n’a pas été supprimé.',
  throttled: 'Trop de tentatives. Réessayez un peu plus tard.',
  device_not_verified:
    'Cet appareil n’a pas encore accès à vos clés. Retrouvez-les d’abord (phrase, kit de secours, passkey ou autre appareil), puis réessayez. Si vous les avez toutes perdues, écrivez-nous depuis le site.',
  unavailable: GENERIC_ERROR,
};

/** Adresse de la page publique d'arrivée. */
const DELETED_PAGE = '/compte-supprime';

/**
 * Section de suppression du compte.
 *
 * @param props - Voir `AccountDeletionFormProps`.
 * @returns La section (bouton d'ouverture, puis formulaire).
 * @example
 * ```tsx
 * <AccountDeletionForm userId={session.userId} mfaEnabled={mfa.knownFactorId !== null} />
 * ```
 */
export function AccountDeletionForm({ userId, mfaEnabled }: AccountDeletionFormProps): ReactNode {
  const idPrefix = useId();
  const [open, setOpen] = useState(false);
  const [confirmation, setConfirmation] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  // Le serveur peut révéler qu'un code est exigé (MFA activée ailleurs).
  const [codeNeeded, setCodeNeeded] = useState(mfaEnabled);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /**
   * Efface ce navigateur, puis quitte vers la page d'arrivée. L'effacement
   * local ne peut plus rien empêcher (le compte est supprimé) : un échec est
   * seulement signalé sur la page d'arrivée.
   */
  async function leaveAfterDeletion(): Promise<void> {
    const wipe = await wipeAccountFromThisBrowser(userId);
    try {
      // Les abonnements côté serveur ont disparu avec le compte (cascade) ;
      // on retire aussi celui du navigateur.
      await unsubscribeThisDevice();
    } catch {
      // Sans conséquence : le service de push répondra 410 et l'envoi est vide.
    }
    window.location.replace(wipe === 'wiped' ? DELETED_PAGE : `${DELETED_PAGE}?local=incomplet`);
  }

  /** Valide, envoie la demande et traduit la réponse. */
  async function onSubmit(): Promise<void> {
    setError(null);
    const trimmedCode = code.trim();
    const parsed = accountDeletionInputSchema.safeParse({
      confirmation,
      currentPassword: password,
      ...(trimmedCode === '' ? {} : { code: trimmedCode }),
    });
    if (!parsed.success) {
      setError(REFUSAL_MESSAGES.invalid_input);
      return;
    }
    setPending(true);
    let result: AccountDeletionActionResult;
    try {
      result = await deleteAccountAction(parsed.data);
    } catch {
      setPending(false);
      setError(GENERIC_ERROR);
      return;
    }
    if (result.status === 'ok') {
      await leaveAfterDeletion();
      return;
    }
    setPending(false);
    if (result.reason === 'code_required') {
      setCodeNeeded(true);
    }
    // Le mot de passe saisi n'est pas gardé après un refus.
    setPassword('');
    setError(REFUSAL_MESSAGES[result.reason]);
  }

  if (!open) {
    return (
      <button
        type="button"
        className="button-danger"
        onClick={() => {
          setOpen(true);
        }}
      >
        Supprimer mon compte…
      </button>
    );
  }

  return (
    <form
      className="auth-form"
      noValidate
      aria-labelledby={`${idPrefix}-title`}
      onSubmit={(event) => {
        event.preventDefault();
        void onSubmit();
      }}
    >
      <div className="recovery-reminder" role="note">
        <p className="recovery-reminder__title" id={`${idPrefix}-title`}>
          La suppression est définitive.
        </p>
        <ul>
          <li>
            Vos calendriers disparaissent aussi pour vos proches, même les cases déjà ouvertes.
          </li>
          <li>Les photos que l’on vous a envoyées ne seront plus accessibles.</li>
          <li>Vos contacts, appareils et clés sont effacés. Rien ne pourra être restauré.</li>
        </ul>
      </div>
      <div className="auth-form__field">
        <label htmlFor={`${idPrefix}-confirmation`}>
          Tapez {ACCOUNT_DELETION_CONFIRMATION} pour confirmer
        </label>
        <input
          id={`${idPrefix}-confirmation`}
          name="confirmation"
          type="text"
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          value={confirmation}
          onChange={(event) => {
            setConfirmation(event.target.value);
          }}
        />
      </div>
      <div className="auth-form__field">
        <label htmlFor={`${idPrefix}-password`}>Mot de passe</label>
        <input
          id={`${idPrefix}-password`}
          name="currentPassword"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(event) => {
            setPassword(event.target.value);
          }}
        />
      </div>
      {codeNeeded ? (
        <div className="auth-form__field">
          <label htmlFor={`${idPrefix}-code`}>Code de l’application d’authentification</label>
          <input
            id={`${idPrefix}-code`}
            name="code"
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            value={code}
            onChange={(event) => {
              setCode(event.target.value);
            }}
          />
        </div>
      ) : null}
      <button type="submit" className="button-danger" disabled={pending}>
        {pending ? 'Suppression…' : 'Supprimer définitivement mon compte'}
      </button>
      <button
        type="button"
        className="button-secondary"
        disabled={pending}
        onClick={() => {
          setOpen(false);
          setConfirmation('');
          setPassword('');
          setCode('');
          setError(null);
        }}
      >
        Annuler
      </button>
      {error === null ? null : (
        <p className="auth-form__message auth-form__message--error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}
