'use client';

/**
 * Bloc « Passkeys » des réglages de sécurité (ADR 0032, PR 2) : lister,
 * ajouter et retirer les passkeys qui permettent de retrouver ses clés sur un
 * nouvel appareil sans la phrase de récupération.
 *
 * Ajout, entièrement dans ce navigateur :
 * 1. création d'une passkey découvrable avec PRF (Face ID, empreinte…) ;
 * 2. clés privées relues du coffre local, chiffrées avec la sortie PRF
 *    (`LueurCrypto.createPasskeyKeyBackup`), puis effacées avec elle ;
 * 3. envoi de l'enveloppe chiffrée seule (et de la clé publique de signature
 *    du jeu chiffré) à l'action serveur.
 *
 * Retrait en deux temps (confirmation), comme tout retrait d'un moyen de
 * récupération. Un email d'alerte sans contenu suit chaque ajout et retrait.
 *
 * ADR 0045 :
 * - une passkey synchronisée ajoutée ici pose la préférence locale qui
 *   adoucit le rappel de la phrase ; une liste sans passkey pour le jeu
 *   actif (vide, ou passkeys à réenregistrer) la retire (relecture N2) ;
 * - la DERNIÈRE passkey du jeu actif ne se retire pas tant que la phrase
 *   attend encore d'être notée dans le coffre de ce navigateur : sinon le
 *   compte n'aurait plus aucun secours. Garde d'interface seulement (le
 *   serveur ne sait pas si la phrase est notée) : sur un autre appareil,
 *   la confirmation prévient sans bloquer.
 */
import { bytesToBase64Url, passkeyBackupInputSchema } from '@lueur/core';
import { loadLueurCrypto, passkeyPrfInput } from '@lueur/crypto';
import { openBrowserKeyVault } from '@lueur/crypto/web';
import Link from 'next/link';
import { useCallback, useEffect, useState, type ReactNode } from 'react';

import {
  OwnerKeysUnavailableError,
  withOwnerKeys,
} from '../../../calendars/interface/components/owner-keys';
import {
  listPasskeyBackupsAction,
  registerPasskeyBackupAction,
  removePasskeyBackupAction,
  type PasskeyActionResult,
  type PasskeyListResult,
} from '../passkey-actions';
import { setSyncedPasskey } from '../passkey-sync-preference';
import { createPasskeyWithPrf, passkeyLikelySupported } from '../passkey-webauthn';
import type { PasskeyBackupSummary } from '../../application/passkey-backups';
import { RECOVERY_PHRASE_PAGE } from './recovery-phrase-reminder';

/** Propriétés du bloc. */
interface PasskeyManagerProps {
  /** Compte de la session. */
  readonly userId: string;
  /** Pseudo, affiché dans le gestionnaire de passkeys. */
  readonly pseudo: string;
}

/** Messages des refus, sans détail technique. */
const MESSAGES: Record<Exclude<PasskeyActionResult, { status: 'ok' }>['reason'], string> = {
  invalid: 'La passkey n’a pas pu être enregistrée. Réessayez.',
  stale_keys: 'Les clés de cet appareil ne sont plus celles du compte : reconnectez-vous.',
  limit_reached: 'Vous avez déjà 5 passkeys : retirez-en une avant d’en ajouter une autre.',
  not_verified: 'Cet appareil doit d’abord être vérifié pour gérer les passkeys.',
  not_signed_in: 'Votre session a expiré : reconnectez-vous.',
  mfa_required: 'Validez d’abord la connexion en deux étapes.',
  throttled: 'Trop de changements récents. Réessayez dans quelques heures.',
  unavailable: 'Service momentanément indisponible. Réessayez.',
};

/**
 * Date courte en français.
 *
 * @param iso - Date ISO 8601.
 * @returns Par exemple « 1 déc. 2026 ».
 */
function shortDate(iso: string): string {
  return new Intl.DateTimeFormat('fr-FR', { dateStyle: 'medium' }).format(new Date(iso));
}

/**
 * Indique si la phrase attend encore d'être notée dans le coffre de ce
 * navigateur. Coffre illisible : `false` (on ne bloque pas sur une panne ;
 * la confirmation prévient de toute façon).
 *
 * @param userId - Compte de la session.
 * @returns `true` si la phrase n'est pas encore notée.
 */
async function phraseStillToNote(userId: string): Promise<boolean> {
  try {
    return await (await openBrowserKeyVault()).hasPendingRecoveryPhrase(userId);
  } catch {
    return false;
  }
}

/**
 * Bloc de gestion des passkeys.
 *
 * @param props - Compte et pseudo.
 * @returns Le bloc.
 */
export function PasskeyManager({ userId, pseudo }: PasskeyManagerProps): ReactNode {
  const [passkeys, setPasskeys] = useState<readonly PasskeyBackupSummary[] | null>(null);
  const [supported, setSupported] = useState<boolean | null>(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ readonly text: string; readonly error: boolean } | null>(
    null,
  );
  const [confirming, setConfirming] = useState<string | null>(null);
  // Retrait de la dernière passkey refusé : la phrase n'est pas notée.
  const [needsPhrase, setNeedsPhrase] = useState(false);

  const applyList = useCallback(
    (result: PasskeyListResult) => {
      if (result.status === 'ok') {
        setPasskeys(result.passkeys);
        if (!result.passkeys.some((passkey) => passkey.forActiveKeySet)) {
          // Plus aucune passkey pour le jeu actif (aucune, ou toutes périmées
          // après une rotation, relecture ADR 0045, N2) : le rappel de la
          // phrase redevient insistant.
          setSyncedPasskey(userId, false);
        }
      } else {
        // Liste illisible : rien d'affiché (pas « aucune passkey », peut-être faux).
        setPasskeys(null);
        setMessage({ text: MESSAGES[result.reason], error: true });
      }
    },
    [userId],
  );
  const refresh = async (): Promise<void> => {
    applyList(await listPasskeyBackupsAction());
  };

  useEffect(() => {
    // Abonnement à des sources externes (action serveur, capacités du
    // navigateur) : l'état est posé dans leurs rappels.
    void listPasskeyBackupsAction().then(applyList);
    void passkeyLikelySupported().then(setSupported);
  }, [applyList]);

  const add = async (): Promise<void> => {
    setPending(true);
    setMessage(null);
    try {
      const crypto = await loadLueurCrypto();
      const created = await createPasskeyWithPrf(
        { challenge: crypto.randomBytes(32), prfInput: passkeyPrfInput() },
        { userId, name: pseudo },
        (passkeys ?? []).map((passkey) => passkey.credentialId),
      );
      if ('error' in created) {
        setMessage({
          text:
            created.error === 'cancelled'
              ? 'Ajout annulé.'
              : created.error === 'already_registered'
                ? 'Une passkey de Lueur est déjà enregistrée sur cet appareil.'
                : created.error === 'prf_unread'
                  ? 'La passkey a été créée mais n’a pas pu être lue : elle ne servira pas. Supprimez-la de votre trousseau, puis réessayez.'
                  : created.error === 'unsupported'
                    ? 'Cet appareil ne permet pas encore de retrouver vos clés avec une passkey (iOS 18 ou plus, ou un gestionnaire de passkeys récent). Votre phrase de récupération reste le moyen de secours.'
                    : 'La passkey n’a pas pu être créée. Réessayez.',
          error: created.error !== 'cancelled' && created.error !== 'already_registered',
        });
        return;
      }
      let input: { credentialId: string; envelope: string; signingPublicKey: string };
      try {
        // Clés absentes du coffre : OwnerKeysUnavailableError, message dédié.
        input = await withOwnerKeys(userId, (lueur, keys) => ({
          credentialId: created.credentialId,
          envelope: bytesToBase64Url(
            lueur.createPasskeyKeyBackup({
              keys,
              prfOutput: created.prfOutput,
              userId,
              credentialId: created.credentialId,
            }),
          ),
          signingPublicKey: bytesToBase64Url(keys.signing.publicKey),
        }));
      } finally {
        // La sortie PRF ne sert qu'à ce chiffrement.
        crypto.wipe(created.prfOutput);
      }
      // Règle 13 : même schéma que le serveur, avant l'envoi.
      if (!passkeyBackupInputSchema.safeParse(input).success) {
        setMessage({ text: MESSAGES.invalid, error: true });
        return;
      }
      const result = await registerPasskeyBackupAction(input);
      if (result.status === 'ok') {
        if (created.backedUp) {
          setSyncedPasskey(userId, true);
        }
        setMessage({ text: 'Passkey ajoutée.', error: false });
        await refresh();
      } else {
        setMessage({ text: MESSAGES[result.reason], error: true });
      }
    } catch (error) {
      // Aucun détail affiché : clés absentes de ce navigateur, ou panne.
      setMessage({
        text:
          error instanceof OwnerKeysUnavailableError
            ? 'Les clés de cet appareil sont introuvables.'
            : MESSAGES.unavailable,
        error: true,
      });
    } finally {
      setPending(false);
    }
  };

  /**
   * Indique si une passkey est la dernière utilisable (jeu de clés actif).
   *
   * @param credentialId - Passkey visée.
   * @returns `true` si aucune autre passkey du jeu actif ne resterait.
   */
  const isLastActive = (credentialId: string): boolean =>
    passkeys !== null &&
    passkeys.some((passkey) => passkey.credentialId === credentialId && passkey.forActiveKeySet) &&
    !passkeys.some((passkey) => passkey.credentialId !== credentialId && passkey.forActiveKeySet);

  const remove = async (credentialId: string): Promise<void> => {
    setPending(true);
    setMessage(null);
    setNeedsPhrase(false);
    setConfirming(null);
    if (isLastActive(credentialId) && (await phraseStillToNote(userId))) {
      setNeedsPhrase(true);
      setPending(false);
      return;
    }
    const result = await removePasskeyBackupAction({ credentialId });
    if (result.status === 'ok') {
      setMessage({ text: 'Passkey retirée.', error: false });
      await refresh();
    } else {
      setMessage({ text: MESSAGES[result.reason], error: true });
    }
    setPending(false);
  };

  return (
    <section aria-labelledby="passkeys-heading">
      <h2 id="passkeys-heading">Passkeys</h2>
      <p>
        Une passkey (Face ID, empreinte, code de l’appareil) permet de retrouver vos clés sur un
        nouvel appareil sans votre phrase de récupération. Elle est gardée par votre trousseau
        iCloud ou votre gestionnaire de mots de passe.
      </p>
      {passkeys === null ? null : passkeys.length === 0 ? (
        <p>Aucune passkey pour l’instant.</p>
      ) : (
        <ul className="row-list" aria-label="Passkeys enregistrées">
          {passkeys.map((passkey, index) => (
            <li key={passkey.credentialId} className="passkey-row">
              <span>
                Passkey {String(index + 1)} · ajoutée le {shortDate(passkey.createdAt)}
                {passkey.forActiveKeySet ? null : (
                  <span className="contact-list__status"> (à réenregistrer)</span>
                )}
              </span>
              {confirming === passkey.credentialId ? (
                <span>
                  {isLastActive(passkey.credentialId) ? (
                    <span className="auth-form__hint">
                      C’est votre dernière passkey : ensuite, seule votre phrase de récupération
                      permettra de retrouver vos clés.{' '}
                    </span>
                  ) : null}
                  <button
                    type="button"
                    className="button-danger"
                    disabled={pending}
                    onClick={() => {
                      void remove(passkey.credentialId);
                    }}
                  >
                    Confirmer le retrait
                  </button>{' '}
                  <button
                    type="button"
                    className="button-ghost"
                    disabled={pending}
                    onClick={() => {
                      setConfirming(null);
                    }}
                  >
                    Annuler
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  className="button-ghost"
                  disabled={pending}
                  onClick={() => {
                    setConfirming(passkey.credentialId);
                  }}
                >
                  Retirer<span className="sr-only"> la passkey {String(index + 1)}</span>
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {supported === false ? (
        <p className="auth-form__hint">
          Cet appareil ne permet pas de créer une passkey utilisable pour vos clés.
        </p>
      ) : (
        <button
          type="button"
          className="button-secondary"
          disabled={pending || supported === null}
          onClick={() => {
            void add();
          }}
        >
          Ajouter une passkey
        </button>
      )}
      {needsPhrase ? (
        <p className="auth-form__message auth-form__message--error" role="alert">
          C’est votre dernière passkey, et votre phrase de récupération n’est pas encore notée :
          sans l’une ni l’autre, vos photos seraient perdues avec cet appareil.{' '}
          <Link href={RECOVERY_PHRASE_PAGE}>Noter ma phrase d’abord</Link>
        </p>
      ) : null}
      {message === null ? null : (
        <p
          className={
            message.error ? 'auth-form__message auth-form__message--error' : 'auth-form__message'
          }
          role={message.error ? 'alert' : 'status'}
        >
          {message.text}
        </p>
      )}
    </section>
  );
}
