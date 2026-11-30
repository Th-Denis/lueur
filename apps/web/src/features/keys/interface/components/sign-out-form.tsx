'use client';

/**
 * Bouton « Se déconnecter », avec l'option « appareil partagé » (étape 3c-1,
 * décision de Thibaut du 2026-11-29, relecture de sécurité N4).
 *
 * Par défaut, les clés privées restent dans le coffre local du navigateur :
 * une nouvelle connexion dans ce navigateur vérifie l'appareil sans redemander
 * la phrase. Sur un ordinateur partagé, cocher l'option efface le coffre avant
 * la déconnexion : quelqu'un qui connaîtrait ensuite le mot de passe n'y
 * trouverait plus de clés, et devrait fournir la phrase de récupération.
 *
 * Étape 5c-1 (relecture de sécurité, N5) : l'option efface aussi les traces
 * locales du compte (clés épinglées des contacts, révisions des titres et,
 * depuis 5c-2, des photos), qui révéleraient l'identifiant du compte et de
 * ses contacts. Contrepartie assumée : les planchers de révision des photos,
 * y compris ceux des photos retirées, sont perdus pour cet appareil (ADR
 * 0017, relecture 5c-2, N3).
 */
import { openBrowserKeyVault } from '@lueur/crypto/web';
import { useId, useState, type ReactNode } from 'react';

import {
  ITEM_REVISION_PREFIX,
  TITLE_REVISION_PREFIX,
} from '../../../calendars/interface/title-copies';
import { ITEM_SEEN_PREFIX } from '../../../calendars/interface/seen-items';
import { clearAccountTraces, KEY_PIN_PREFIX } from '../../../contacts/interface/key-pins';
import { removePushSubscriptionAction } from '../../../notifications/interface/actions';
import {
  currentPushEndpoint,
  unsubscribeThisDevice,
} from '../../../notifications/interface/push-browser';

/** Propriétés du formulaire. */
export interface SignOutFormProps {
  /** Compte de la session (identifiant, pas un secret). */
  readonly userId: string;
  /** Action serveur de déconnexion. */
  readonly signOut: () => Promise<void>;
}

/**
 * Formulaire de déconnexion de l'espace, avec la case « appareil partagé ».
 *
 * Pourquoi l'effacement se fait côté client, avant l'action serveur : le
 * coffre est dans IndexedDB, que le serveur ne peut pas atteindre ; et une
 * fois la session fermée, la page n'aurait plus l'occasion de le faire.
 *
 * @param props - Voir `SignOutFormProps`.
 * @returns Le formulaire de déconnexion.
 * @example
 * ```tsx
 * <SignOutForm userId={session.userId} signOut={signOutAction} />
 * ```
 */
export function SignOutForm({ userId, signOut }: SignOutFormProps): ReactNode {
  const checkboxId = useId();
  const [error, setError] = useState<string | null>(null);

  /**
   * Efface le coffre et les traces locales du compte (épingles, révisions)
   * si l'appareil est partagé, puis déconnecte.
   *
   * @param formData - Case « appareil partagé ».
   */
  async function submit(formData: FormData): Promise<void> {
    if (formData.get('shared') === 'on') {
      try {
        await (await openBrowserKeyVault()).remove(userId);
      } catch {
        // Pas de déconnexion silencieuse avec des clés restées sur l'appareil.
        setError(
          'Vos clés n’ont pas pu être effacées de cet appareil. Réessayez, ou effacez les données du site dans votre navigateur.',
        );
        return;
      }
      try {
        clearAccountTraces(window.localStorage, userId, [
          KEY_PIN_PREFIX,
          TITLE_REVISION_PREFIX,
          ITEM_REVISION_PREFIX,
          // Cases découvertes (étape 7a) : ce que l'utilisateur a déjà vu.
          ITEM_SEEN_PREFIX,
        ]);
      } catch {
        // Clés effacées, mais traces locales restées : même refus, message exact.
        setError(
          'Vos clés ont été effacées, mais pas les autres données de Lueur sur cet appareil. Réessayez, ou effacez les données du site dans votre navigateur.',
        );
        return;
      }
    }
    // Web push (7b-2, relecture N2) : un navigateur déconnecté ne reçoit
    // plus les notifications de ce compte, même si la personne suivante
    // n'active rien. Suppression côté serveur d'abord, puis désabonnement ;
    // un échec n'empêche pas la déconnexion (le service de push finira par
    // répondre 410, et la notification est vide).
    try {
      const endpoint = await currentPushEndpoint();
      if (endpoint !== null) {
        await removePushSubscriptionAction({ endpoint });
        await unsubscribeThisDevice();
      }
    } catch {
      // Déconnexion malgré tout.
    }
    await signOut();
  }

  return (
    <form
      className="auth-form"
      action={(formData) => {
        void submit(formData);
      }}
    >
      <div className="auth-form__checkbox">
        <input id={checkboxId} name="shared" type="checkbox" />
        <label htmlFor={checkboxId}>
          Appareil partagé : effacer mes clés de ce navigateur (la phrase de récupération sera
          demandée à la prochaine connexion)
        </label>
      </div>
      <button type="submit">Se déconnecter</button>
      {error === null ? null : (
        <p className="auth-form__message auth-form__message--error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}
