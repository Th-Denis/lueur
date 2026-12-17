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
 * Arrivée depuis l'inscription par passkey (ADR 0045, `reason`) : une phrase
 * d'explication précède la phrase (passkey liée à l'appareil, ou passkey non
 * enregistrée).
 *
 * Règle 1 : la phrase ne quitte jamais le navigateur ; ce composant
 * n'appelle aucune action serveur, ne journalise rien et ne copie rien dans
 * `localStorage` ni `sessionStorage`.
 */
import { CryptoError, loadLueurCrypto } from '@lueur/crypto';
import { openBrowserKeyVault } from '@lueur/crypto/web';
import { useEffect, useId, useState, type ReactNode } from 'react';

import { checkedWordsMatch } from '../../application/recovery-phrase-check';
import type { PhraseAfterPasskeyReason } from '../phrase-after-passkey';
import { RecoveryPhraseWords, RecoveryWordFields } from './recovery-phrase-view';

/** Propriétés du composant. */
export interface RecoveryPhraseNotesProps {
  /** Compte de la session (identifiant, pas un secret). */
  readonly userId: string;
  /** Raison d'arriver ici après une passkey (ADR 0045), ou `null`. */
  readonly reason?: PhraseAfterPasskeyReason | null;
}

/** Explications de l'arrivée après une passkey (ADR 0045). */
const REASON_TEXTS: Readonly<Record<PhraseAfterPasskeyReason, string>> = {
  'passkey-locale':
    'Votre passkey est enregistrée, mais elle reste sur cet appareil : elle ne vous aiderait pas si vous le perdiez. Notez aussi cette phrase.',
  'passkey-echec':
    'Votre passkey n’a pas pu être enregistrée. Notez cette phrase : c’est elle qui protège vos photos. Vous pourrez réessayer la passkey dans Réglages → Sécurité.',
};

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
  | { readonly name: 'phrase'; readonly phrase: LoadedPhrase }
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
 * Parcours « noter ma phrase » de la page « /espace/phrase ».
 *
 * @param props - Voir `RecoveryPhraseNotesProps`.
 * @returns Le parcours.
 * @example
 * ```tsx
 * <RecoveryPhraseNotes userId={session.userId} />
 * ```
 */
export function RecoveryPhraseNotes({
  userId,
  reason = null,
}: RecoveryPhraseNotesProps): ReactNode {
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
            ? { name: 'phrase', phrase: outcome.phrase }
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
    setConfirmError(null);
    setStep({ name: 'working' });
    try {
      // La phrase est notée : elle n'a plus rien à faire sur cet appareil.
      await (await openBrowserKeyVault()).clearPendingRecoveryPhrase(userId);
      // L'état « done » ne garde plus les mots en mémoire.
      setStep({ name: 'done' });
    } catch {
      setStep({ name: 'failed' });
    }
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
          {reason === null ? null : <p role="note">{REASON_TEXTS[reason]}</p>}
          <RecoveryPhraseWords words={step.phrase.words} />
          <button
            type="button"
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
              setStep({ name: 'phrase', phrase: step.phrase });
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
          C’est noté. Votre phrase n’est plus gardée sur cet appareil : conservez votre papier en
          lieu sûr.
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
