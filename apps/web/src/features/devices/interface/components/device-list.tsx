'use client';

/**
 * Liste des appareils du compte et déconnexion d'un autre appareil (étape 3d,
 * composant client).
 *
 * Parcours : « Déconnecter » appelle l'action serveur. Si la base exige une
 * authentification plus récente, le mot de passe est demandé dans un
 * formulaire (avec le code de l'application d'authentification si le compte
 * a la validation en deux étapes), vérifié par `reauthenticateAction` (sans
 * remplacer la session, ADR 0012), puis la déconnexion est retentée une fois.
 * Un second refus affiche un message générique : la base ne dit pas ce qui
 * manque (appareil non vérifié, `aal2`), et l'interface non plus.
 *
 * La validation Zod faite ici n'est qu'une aide à la saisie : le serveur
 * revalide tout (règle 13) et décide seul si le code est exigé.
 *
 * Le mot de passe et le code restent dans l'état du composant le temps de
 * l'envoi, puis sont effacés ; ils ne sont jamais affichés ni conservés.
 */
import { reauthenticationInputSchema } from '@lueur/core';
import { useRouter } from 'next/navigation';
import { useId, useState, type ReactNode } from 'react';

import { reauthenticateAction, revokeDeviceAction, type DeviceActionResult } from '../actions';

/**
 * Appareil tel que la page serveur le transmet : dates déjà formatées dans le
 * fuseau du compte (jamais celui du navigateur), aucune donnée de session.
 */
export interface DeviceListItem {
  /** `public.devices.id`, renvoyé tel quel à l'action de déconnexion. */
  readonly id: string;
  /** Nom lisible, déduit du navigateur à l'enregistrement. */
  readonly name: string;
  /** L'appareil a prouvé détenir la clé de signature du compte. */
  readonly verified: boolean;
  /** Appareil de la session courante (sans bouton « Déconnecter »). */
  readonly current: boolean;
  /** Dernière activité, déjà formatée par le serveur (fuseau du compte). */
  readonly lastSeenLabel: string;
  /** Enregistrement, déjà formaté par le serveur. */
  readonly createdLabel: string;
}

/** Propriétés du composant. */
export interface DeviceListProps {
  /** Appareils actifs du compte, l'appareil courant compris. */
  readonly devices: readonly DeviceListItem[];
  /**
   * Le compte a la validation en deux étapes : le code est demandé avec le
   * mot de passe. Simple aide d'affichage : le serveur décide seul
   * (`code_required`).
   */
  readonly mfaEnabled: boolean;
}

/** Motifs de refus renvoyés par les actions serveur. */
type ErrorReason = Extract<DeviceActionResult, { status: 'error' }>['reason'];

/**
 * Messages des refus du serveur. Pourquoi `Partial` : `unavailable` et
 * `reauthentication_required` n'ont pas de message propre (message générique,
 * ou formulaire du mot de passe).
 */
const REFUSAL_MESSAGES: Partial<Record<ErrorReason, string>> = {
  invalid_input: 'Saisie invalide.',
  not_found: 'Cet appareil est déjà déconnecté. La liste va être mise à jour.',
  rejected: 'Mot de passe ou code incorrect.',
  code_required: 'Saisissez aussi le code de votre application d’authentification.',
  not_signed_in: 'Votre session a expiré. Reconnectez-vous.',
  mfa_required:
    'Votre compte est protégé par la validation en deux étapes : reconnectez-vous et saisissez un code.',
  throttled: 'Trop de tentatives. Réessayez un peu plus tard.',
};

/** Message d'une panne ou d'un refus sans détail. */
const GENERIC_ERROR =
  'Le service est momentanément indisponible. Réessayez dans quelques instants.';

/** Message d'un second refus après réauthentification. */
const REFUSED_AFTER_REAUTHENTICATION =
  'La déconnexion de cet appareil a été refusée. Reconnectez-vous sur cet appareil, puis réessayez.';

/**
 * Liste des appareils avec un bouton « Déconnecter » pour chacun des autres.
 *
 * @param props - Voir `DeviceListProps`.
 * @returns La liste.
 * @example
 * ```tsx
 * <DeviceList devices={items} mfaEnabled={mfa.knownFactorId !== null} />
 * ```
 */
export function DeviceList({ devices, mfaEnabled }: DeviceListProps): ReactNode {
  const router = useRouter();
  const idPrefix = useId();
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  // Appareil en attente d'une réauthentification (formulaire du mot de passe affiché).
  const [awaitingPassword, setAwaitingPassword] = useState<string | null>(null);
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  // Le serveur peut exiger le code même si la page ne le savait pas.
  const [codeNeeded, setCodeNeeded] = useState(mfaEnabled);

  /**
   * Déconnecte l'appareil ; demande le mot de passe si la base l'exige.
   *
   * @param deviceId - Appareil visé.
   * @param afterReauthentication - Second essai, après le mot de passe.
   */
  async function revoke(deviceId: string, afterReauthentication: boolean): Promise<void> {
    const result = await revokeDeviceAction({ deviceId });
    if (result.status === 'ok') {
      setAwaitingPassword(null);
      setMessage({ text: 'Appareil déconnecté. Un email vous le confirme.', error: false });
      router.refresh();
      return;
    }
    if (result.reason === 'reauthentication_required') {
      if (afterReauthentication) {
        setAwaitingPassword(null);
        setMessage({ text: REFUSED_AFTER_REAUTHENTICATION, error: true });
        return;
      }
      setAwaitingPassword(deviceId);
      setMessage(null);
      return;
    }
    setAwaitingPassword(null);
    setMessage({ text: REFUSAL_MESSAGES[result.reason] ?? GENERIC_ERROR, error: true });
    if (result.reason === 'not_found') {
      router.refresh();
    }
  }

  /**
   * Bouton « Déconnecter » : premier essai, sans réauthentification.
   *
   * @param deviceId - Appareil visé.
   */
  async function onRevoke(deviceId: string): Promise<void> {
    setPending(true);
    setMessage(null);
    try {
      await revoke(deviceId, false);
    } finally {
      setPending(false);
    }
  }

  /**
   * Formulaire du mot de passe : réauthentification puis second essai.
   * Le mot de passe et le code sont effacés de l'état dès la réponse, qu'elle
   * soit un succès ou un refus.
   *
   * @param deviceId - Appareil visé.
   */
  async function onConfirmPassword(deviceId: string): Promise<void> {
    const parsed = reauthenticationInputSchema.safeParse(
      codeNeeded ? { currentPassword: password, code: code.trim() } : { currentPassword: password },
    );
    if (!parsed.success) {
      setMessage({ text: parsed.error.issues[0]?.message ?? 'Saisie invalide.', error: true });
      return;
    }
    setPending(true);
    setMessage(null);
    try {
      const result = await reauthenticateAction(parsed.data);
      setPassword('');
      setCode('');
      if (result.status === 'error') {
        if (result.reason === 'code_required') {
          setCodeNeeded(true);
        }
        setMessage({ text: REFUSAL_MESSAGES[result.reason] ?? GENERIC_ERROR, error: true });
        return;
      }
      await revoke(deviceId, true);
    } finally {
      setPending(false);
    }
  }

  return (
    <section>
      <ul className="device-list">
        {devices.map((device) => (
          <li key={device.id} className="device-list__item">
            <p>
              <strong>{device.name}</strong>
              {device.current ? ' (cet appareil)' : null}
              <br />
              {device.verified ? 'Vérifié' : 'Non vérifié'} · dernière activité{' '}
              {device.lastSeenLabel} · ajouté {device.createdLabel}
            </p>
            {device.current ? null : (
              <button
                type="button"
                disabled={pending}
                onClick={() => {
                  void onRevoke(device.id);
                }}
              >
                Déconnecter cet appareil
              </button>
            )}
            {awaitingPassword === device.id ? (
              <form
                className="auth-form"
                noValidate
                onSubmit={(event) => {
                  event.preventDefault();
                  void onConfirmPassword(device.id);
                }}
              >
                <div className="auth-form__field">
                  <label htmlFor={`${idPrefix}-password`}>Mot de passe</label>
                  <input
                    id={`${idPrefix}-password`}
                    name="currentPassword"
                    type="password"
                    autoComplete="current-password"
                    value={password}
                    aria-describedby={`${idPrefix}-password-hint`}
                    onChange={(event) => {
                      setPassword(event.target.value);
                    }}
                  />
                  <p className="auth-form__hint" id={`${idPrefix}-password-hint`}>
                    Pour déconnecter un autre appareil, confirmez votre mot de passe. Vous restez
                    connecté sur cet appareil.
                  </p>
                </div>
                {codeNeeded ? (
                  <div className="auth-form__field">
                    <label htmlFor={`${idPrefix}-code`}>
                      Code de l’application d’authentification
                    </label>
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
                <button type="submit" disabled={pending}>
                  Confirmer et déconnecter
                </button>
              </form>
            ) : null}
          </li>
        ))}
      </ul>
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
