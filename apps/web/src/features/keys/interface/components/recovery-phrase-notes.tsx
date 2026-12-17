'use client';

/**
 * Phrase de récupération notée « plus tard » (ADR 0027, D2, composant client
 * de la page « /espace/phrase »).
 *
 * Parcours : relecture de la phrase dans le coffre local de cet appareil,
 * affichage avec son explication (D1), ressaisie de 3 mots tirés au hasard
 * (libsodium), puis effacement de l'emplacement « phrase à noter » : le
 * bandeau de rappel disparaît.
 *
 * Cas sans phrase à montrer (relecture de sécurité ADR 0027, N2) :
 * - absente de ce coffre (déjà notée, créée sur un autre appareil) : message
 *   clair, rien d'autre ;
 * - périmée (`stale` : clés actives présentes, mais d'un autre jeu) : même
 *   message, et l'emplacement est vidé, SEUL cas d'effacement sans
 *   ressaisie : elle n'ouvrirait pas la sauvegarde publiée ;
 * - sans clés actives à comparer, ou illisible : message propre, et RIEN
 *   n'est effacé (on ne détruit pas ce qu'on ne peut pas juger inutile).
 *
 * Kit de secours (ADR 0046) : au lieu de noter les mots, l'utilisateur peut
 * enregistrer le kit (PDF avec les 12 mots et un QR code, créé dans le
 * navigateur) ; une fois remis et confirmé (« C'est fait »), l'emplacement
 * est effacé comme après la ressaisie. Plus aucun compte nouveau n'arrive
 * ici (le « Plus tard » est supprimé) : la page sert aux comptes créés avant.
 *
 * Règle 1 : la phrase ne quitte jamais le navigateur ; ce composant
 * n'appelle aucune action serveur, ne journalise rien et ne copie rien dans
 * `localStorage` ni `sessionStorage`.
 */
import { buildRecoveryKitPdf } from '@lueur/core';
import { CryptoError, loadLueurCrypto } from '@lueur/crypto';
import { openBrowserKeyVault } from '@lueur/crypto/web';
import { useEffect, useId, useState, type ReactNode } from 'react';

import { checkedWordsMatch } from '../../application/recovery-phrase-check';
import { saveRecoveryKit } from '../recovery-kit-save';
import { RecoveryPhraseWords, RecoveryWordFields } from './recovery-phrase-view';

/** Propriétés du composant. */
export interface RecoveryPhraseNotesProps {
  /** Compte de la session (identifiant, pas un secret). */
  readonly userId: string;
  /** Pseudo, imprimé sur le kit de secours (ADR 0046). */
  readonly pseudo: string;
}

/** Phrase relue et positions à ressaisir. */
interface LoadedPhrase {
  readonly words: readonly string[];
  readonly checkPositions: readonly number[];
}

/** Étape affichée. */
type Step =
  | { readonly name: 'loading' }
  | { readonly name: 'absent' }
  | { readonly name: 'unverifiable' }
  | { readonly name: 'phrase'; readonly phrase: LoadedPhrase; readonly kitSaved: boolean }
  | { readonly name: 'confirm'; readonly phrase: LoadedPhrase }
  | { readonly name: 'working' }
  | { readonly name: 'done' }
  | { readonly name: 'failed' };

/** Issue de la relecture : la phrase à noter, ou l'étape à afficher sans elle. */
type LoadOutcome =
  | { readonly kind: 'phrase'; readonly phrase: LoadedPhrase }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unverifiable' };

/**
 * Relit la phrase à noter et tire les positions à ressaisir.
 *
 * @param userId - Compte de la session.
 * @returns La phrase et les positions ; `absent` si rien n'attend (une phrase
 *   périmée est alors vidée) ; `unverifiable` si la phrase est illisible ou
 *   sans clés actives à comparer (rien n'est effacé).
 * @throws {CryptoError} `OPERATION_FAILED` si le coffre est indisponible, ou
 *   toute autre erreur inattendue (traitée comme une panne par l'appelant).
 */
async function loadPhrase(userId: string): Promise<LoadOutcome> {
  const vault = await openBrowserKeyVault();
  let lookup: Awaited<ReturnType<typeof vault.loadPendingRecoveryPhrase>>;
  try {
    lookup = await vault.loadPendingRecoveryPhrase(userId);
  } catch (error) {
    // Enregistrement illisible (altéré) : signalé, mais conservé.
    if (error instanceof CryptoError && error.code === 'DECRYPTION_FAILED') {
      return { kind: 'unverifiable' };
    }
    throw error;
  }
  switch (lookup.status) {
    case 'absent':
      return { kind: 'absent' };
    case 'stale':
      // Seul effacement sans ressaisie : la phrase sauvegarde un autre jeu
      // que les clés actives, elle n'ouvrirait pas la sauvegarde publiée.
      await vault.clearPendingRecoveryPhrase(userId);
      return { kind: 'absent' };
    case 'no_active_keys':
      return { kind: 'unverifiable' };
    case 'ok': {
      // Positions tirées par libsodium (sans biais), comme à la création.
      const crypto = await loadLueurCrypto();
      return {
        kind: 'phrase',
        phrase: { words: lookup.phrase.words, checkPositions: crypto.pickRecoveryPhraseCheck() },
      };
    }
  }
}

/**
 * Parcours « noter ma phrase » de la page « /espace/phrase » : kit de
 * secours ou phrase notée et confirmée, puis effacement de la phrase gardée.
 *
 * @param props - Voir `RecoveryPhraseNotesProps`.
 * @returns Le parcours.
 * @example
 * ```tsx
 * <RecoveryPhraseNotes userId={session.userId} pseudo={pseudo} />
 * ```
 */
export function RecoveryPhraseNotes({ userId, pseudo }: RecoveryPhraseNotesProps): ReactNode {
  const [step, setStep] = useState<Step>({ name: 'loading' });
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const idPrefix = useId();

  useEffect(() => {
    // Objet muté par le nettoyage : l'effet abandonne s'il est démonté.
    const lifecycle = { cancelled: false };
    void (async () => {
      let next: Step;
      try {
        const outcome = await loadPhrase(userId);
        next =
          outcome.kind === 'phrase'
            ? { name: 'phrase', phrase: outcome.phrase, kitSaved: false }
            : { name: outcome.kind };
      } catch {
        next = { name: 'failed' };
      }
      if (!lifecycle.cancelled) {
        setStep(next);
      }
    })();
    return () => {
      lifecycle.cancelled = true;
    };
  }, [userId]);

  /**
   * Efface la phrase du coffre : elle est notée ou enregistrée dans le kit,
   * elle n'a plus rien à faire sur cet appareil.
   */
  async function forgetPhrase(): Promise<void> {
    setConfirmError(null);
    setStep({ name: 'working' });
    try {
      await (await openBrowserKeyVault()).clearPendingRecoveryPhrase(userId);
      // L'état « done » ne garde plus les mots en mémoire.
      setStep({ name: 'done' });
    } catch {
      setStep({ name: 'failed' });
    }
  }

  /**
   * Crée le kit de secours et le remet à l'utilisateur (ADR 0046).
   *
   * @param step - Étape « phrase » affichée.
   */
  async function saveKit(step: Extract<Step, { name: 'phrase' }>): Promise<void> {
    const pdf = buildRecoveryKitPdf({
      pseudo,
      createdOn: new Intl.DateTimeFormat('fr-FR', { dateStyle: 'long' }).format(new Date()),
      words: step.phrase.words,
    });
    try {
      if ((await saveRecoveryKit(pdf)) !== 'cancelled') {
        setStep({ ...step, kitSaved: true });
      }
    } finally {
      pdf.fill(0);
    }
  }

  /**
   * Vérifie les mots ressaisis, puis efface la phrase du coffre.
   *
   * @param phrase - Phrase affichée et positions demandées.
   * @param formData - Mots saisis (`word-<position>`).
   */
  async function confirm(phrase: LoadedPhrase, formData: FormData): Promise<void> {
    const allMatch = checkedWordsMatch(phrase.words, phrase.checkPositions, (position) =>
      formData.get(`word-${String(position)}`),
    );
    if (!allMatch) {
      setConfirmError('Un mot ne correspond pas. Vérifiez votre phrase notée et réessayez.');
      return;
    }
    await forgetPhrase();
  }

  switch (step.name) {
    case 'loading':
    case 'working':
      return (
        <p role="status" aria-live="polite">
          Patientez…
        </p>
      );
    case 'absent':
      return (
        <p role="status">
          Aucune phrase à noter n’est gardée sur cet appareil : soit vous l’avez déjà notée, soit
          votre compte a été créé sur un autre appareil, et c’est là qu’elle vous attend.
        </p>
      );
    case 'unverifiable':
      return (
        <p role="status">
          Une phrase est gardée sur cet appareil, mais elle ne peut pas être vérifiée pour le
          moment. Rien n’a été effacé : rechargez la page plus tard. Si le message persiste, gardez
          la phrase que vous avez peut-être déjà notée.
        </p>
      );
    case 'phrase':
      return (
        <section aria-labelledby={`${idPrefix}-phrase`}>
          <h2 id={`${idPrefix}-phrase`}>Votre phrase de récupération</h2>
          <p>
            Le plus simple : enregistrez votre kit de secours (ces 12 mots et un QR code) dans vos
            fichiers, ou imprimez-le.
          </p>
          <button
            type="button"
            className={step.kitSaved ? 'button-secondary button-block' : 'button-block'}
            onClick={() => {
              void saveKit(step);
            }}
          >
            {step.kitSaved ? 'Enregistrer à nouveau' : 'Enregistrer mon kit de secours'}
          </button>
          {step.kitSaved ? (
            <button
              type="button"
              className="button-block"
              onClick={() => {
                void forgetPhrase();
              }}
            >
              C’est fait
            </button>
          ) : null}
          <p>Ou notez les mots à la main :</p>
          <RecoveryPhraseWords words={step.phrase.words} />
          <button
            type="button"
            className="button-secondary"
            onClick={() => {
              setStep({ name: 'confirm', phrase: step.phrase });
            }}
          >
            J’ai noté ma phrase
          </button>
        </section>
      );
    case 'confirm':
      return (
        <form
          className="auth-form"
          noValidate
          action={(formData) => {
            void confirm(step.phrase, formData);
          }}
        >
          <p>Pour vérifier que votre phrase est bien notée, saisissez ces mots.</p>
          <RecoveryWordFields idPrefix={idPrefix} positions={step.phrase.checkPositions} />
          <button type="submit">Valider</button>
          <button
            className="button-ghost"
            type="button"
            onClick={() => {
              setConfirmError(null);
              setStep({ name: 'phrase', phrase: step.phrase, kitSaved: false });
            }}
          >
            Revoir ma phrase
          </button>
          {confirmError === null ? null : (
            <p className="auth-form__message auth-form__message--error" role="alert">
              {confirmError}
            </p>
          )}
        </form>
      );
    case 'done':
      return (
        <p role="status">
          C’est noté. Votre phrase n’est plus gardée sur cet appareil : conservez votre kit ou votre
          papier en lieu sûr.
        </p>
      );
    case 'failed':
      return (
        <p className="auth-form__message auth-form__message--error" role="alert">
          Le coffre de ce navigateur est momentanément indisponible. Rechargez la page pour
          réessayer.
        </p>
      );
  }
}
