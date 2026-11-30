'use client';

/**
 * Notifications web push de CET appareil (étape 7b-2, ADR 0021, D4).
 *
 * Rien n'est demandé au navigateur sans un clic sur « Activer sur cet
 * appareil » : permission, service worker, abonnement auprès du service de
 * push avec la clé publique VAPID, puis enregistrement de la seule adresse
 * par une action serveur. L'adresse est revalidée ici (liste fermée des
 * services de push, règle 13) et par le serveur. « Désactiver » supprime
 * l'adresse côté serveur, puis désabonne le navigateur (dans cet ordre : un
 * refus du serveur laisse l'appareil dans un état exact).
 */
import { isAllowedPushEndpoint, pushEndpointInputSchema } from '@lueur/core';
import { useEffect, useState, type ReactNode } from 'react';

import {
  registerPushSubscriptionAction,
  removePushSubscriptionAction,
  type SettingsActionResult,
} from '../actions';
import {
  currentPushEndpoint,
  isPushSupported,
  subscribeThisDevice,
  unsubscribeThisDevice,
} from '../push-browser';

/** Propriétés du formulaire. */
export interface PushDeviceFormProps {
  /** Clé publique VAPID du serveur (base64url ; pas un secret). */
  readonly vapidPublicKey: string;
  /** Origine du faux service des tests e2e, ou `null` (production). */
  readonly testOrigin: string | null;
}

/** État de cet appareil. */
type DeviceState =
  | { readonly state: 'loading' }
  | { readonly state: 'unsupported' }
  | { readonly state: 'off' }
  | { readonly state: 'on'; readonly endpoint: string };

/**
 * Message d'un refus, en texte fixe : aucun détail du serveur n'est affiché.
 *
 * @param reason - Motif de la liste fermée de l'action.
 * @returns Le message à afficher.
 */
function failureMessage(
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
      return 'Ce navigateur utilise un service de notifications que Lueur ne connaît pas.';
    case 'unavailable':
      return 'Le réglage n’a pas pu être enregistré. Réessayez dans un instant.';
  }
}

/**
 * Activation des notifications sur cet appareil.
 *
 * @param props - Clé publique VAPID et origine de test.
 * @returns Le bloc de réglage.
 * @example
 * ```tsx
 * <PushDeviceForm vapidPublicKey={key} testOrigin={null} />
 * ```
 */
export function PushDeviceForm({ vapidPublicKey, testOrigin }: PushDeviceFormProps): ReactNode {
  const [device, setDevice] = useState<DeviceState>({ state: 'loading' });
  const [message, setMessage] = useState<{ readonly ok: boolean; readonly text: string } | null>(
    null,
  );
  const [pending, setPending] = useState(false);

  // État de l'abonnement actuel, lu sans rien demander (ni permission ni
  // service worker). Dans un effet : les API du navigateur n'existent pas
  // au rendu serveur. `run.cancelled` évite d'écrire l'état d'un composant
  // démonté.
  useEffect(() => {
    const run = { cancelled: false };
    void (async () => {
      const supported = isPushSupported();
      const endpoint = supported ? await currentPushEndpoint() : null;
      if (run.cancelled) {
        return;
      }
      setDevice(
        !supported
          ? { state: 'unsupported' }
          : endpoint === null
            ? { state: 'off' }
            : { state: 'on', endpoint },
      );
    })();
    return () => {
      run.cancelled = true;
    };
  }, []);

  const activate = async (): Promise<void> => {
    setMessage(null);
    setPending(true);
    const subscription = await subscribeThisDevice(vapidPublicKey);
    if (subscription.status !== 'subscribed') {
      setPending(false);
      setMessage({
        ok: false,
        text:
          subscription.status === 'denied'
            ? 'Les notifications sont bloquées pour Lueur dans ce navigateur. Autorisez-les dans ses réglages, puis réessayez.'
            : 'Ce navigateur ne peut pas recevoir de notifications de Lueur.',
      });
      return;
    }
    // Revalidation locale avant l'envoi (le serveur revérifie) : un service de
    // push inconnu est refusé sans appel au serveur, et le navigateur est
    // désabonné aussitôt. `null` (propriété sérialisable) redevient
    // `undefined`, la forme attendue par `@lueur/core`.
    if (
      !pushEndpointInputSchema.safeParse({ endpoint: subscription.endpoint }).success ||
      !isAllowedPushEndpoint(subscription.endpoint, testOrigin ?? undefined)
    ) {
      await unsubscribeThisDevice();
      setPending(false);
      setMessage({ ok: false, text: failureMessage('invalid_input') });
      return;
    }
    const result = await registerPushSubscriptionAction({ endpoint: subscription.endpoint });
    setPending(false);
    if (result.status === 'ok') {
      setDevice({ state: 'on', endpoint: subscription.endpoint });
      setMessage({ ok: true, text: 'Notifications activées sur cet appareil.' });
      return;
    }
    // Refus du serveur : le navigateur ne reste pas abonné pour rien.
    await unsubscribeThisDevice();
    setMessage({ ok: false, text: failureMessage(result.reason) });
  };

  const deactivate = async (endpoint: string): Promise<void> => {
    setMessage(null);
    setPending(true);
    // Le serveur d'abord : si la suppression est refusée (compteur, panne),
    // l'appareil reste abonné et l'état affiché reste exact.
    const result = await removePushSubscriptionAction({ endpoint });
    if (result.status !== 'ok') {
      setPending(false);
      setMessage({ ok: false, text: failureMessage(result.reason) });
      return;
    }
    await unsubscribeThisDevice();
    setPending(false);
    setDevice({ state: 'off' });
    setMessage({ ok: true, text: 'Notifications désactivées sur cet appareil.' });
  };

  return (
    <section aria-labelledby="push-device-title">
      <h2 id="push-device-title">Sur cet appareil</h2>
      <p>
        Une notification sur l’écran de cet appareil le jour où une case s’ouvre, sans titre ni
        photo : elle dit seulement qu’une case s’est ouverte.
      </p>
      {device.state === 'loading' ? <p aria-busy="true">Vérification…</p> : null}
      {device.state === 'unsupported' ? (
        <p>Ce navigateur ne permet pas les notifications de Lueur.</p>
      ) : null}
      {device.state === 'off' ? (
        <button
          type="button"
          disabled={pending}
          onClick={() => {
            void activate();
          }}
        >
          {pending ? 'Activation…' : 'Activer sur cet appareil'}
        </button>
      ) : null}
      {device.state === 'on' ? (
        <button
          type="button"
          disabled={pending}
          onClick={() => {
            void deactivate(device.endpoint);
          }}
        >
          {pending ? 'Désactivation…' : 'Désactiver sur cet appareil'}
        </button>
      ) : null}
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
    </section>
  );
}
