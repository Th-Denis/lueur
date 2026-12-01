'use client';

/**
 * Suggestion d'ajouter une passkey (ADR 0032, D4), affichée sur la page du
 * compte (`/espace`, arrivée après l'inscription) : seulement si le compte
 * n'en a encore aucune (décidé côté serveur par `PasskeySuggestionLoader`),
 * que l'appareil gère probablement la passkey, et que la suggestion n'a pas
 * été écartée sur cet appareil (décidé ici, dans le navigateur).
 *
 * Elle mène au bloc « Passkeys » des réglages de sécurité, où l'ajout se
 * fait. « Plus tard » la masque sur cet appareil (préférence locale, sans
 * donnée).
 */
import Link from 'next/link';
import { useEffect, useState, type ReactNode } from 'react';

import { passkeyLikelySupported } from '../passkey-webauthn';

/** Préférence locale : suggestion écartée sur cet appareil. */
const DISMISSED_KEY = 'lueur-passkey-suggestion-dismissed';

/**
 * Carte « Ajoutez une passkey ».
 *
 * @returns La carte, ou rien.
 */
export function PasskeySuggestion(): ReactNode {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (localStorage.getItem(DISMISSED_KEY) !== null) {
      return;
    }
    void passkeyLikelySupported().then(setVisible);
  }, []);

  if (!visible) {
    return null;
  }
  return (
    <div className="recovery-reminder" role="note">
      <p className="recovery-reminder__title">Retrouvez vos clés avec Face ID</p>
      <p>
        Ajoutez une passkey : sur un nouvel appareil, vos clés se retrouveront sans les 12 mots de
        votre phrase.
      </p>
      <p>
        <Link href="/reglages/securite#passkeys-heading">Ajouter une passkey</Link>{' '}
        <button
          type="button"
          className="button-ghost"
          onClick={() => {
            localStorage.setItem(DISMISSED_KEY, '1');
            setVisible(false);
          }}
        >
          Plus tard
        </button>
      </p>
    </div>
  );
}
