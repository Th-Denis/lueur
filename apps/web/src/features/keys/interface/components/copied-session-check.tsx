'use client';

/**
 * Détection d'une session copiée sans clés (ADR 0031), montée à côté du
 * rappel de phrase sur les pages qui ont besoin des clés.
 *
 * Cas visé : sur iPhone, l'application ajoutée à l'écran d'accueil reçoit une
 * copie des cookies de Safari, donc la même session et le même appareil
 * vérifié côté serveur, mais un coffre local VIDE (IndexedDB n'est pas copié).
 * Sans cette détection, les pages s'affichent et chaque déchiffrement échoue
 * (« les clés de cet appareil sont introuvables »).
 *
 * Seulement dans l'application installée (`display-mode: standalone`) :
 * dans un onglet, un coffre vide avec une session valide n'arrive pas par
 * copie, et le cas reste traité comme avant. La session de Safari n'est
 * jamais révoquée : seuls les cookies de l'application sont effacés
 * (`leaveCopiedSessionAction`), puis la personne s'y reconnecte comme sur un
 * nouvel appareil.
 */
import { loadLueurCrypto } from '@lueur/crypto';
import { openBrowserKeyVault } from '@lueur/crypto/web';
import { useEffect } from 'react';

import { leaveCopiedSessionAction } from '../../../auth/interface/actions';

/** Drapeau de `sessionStorage` : renvoi déjà fait pendant cette visite. */
const LEFT_FLAG = 'lueur-copied-session-left';

/** Propriétés de la détection. */
interface CopiedSessionCheckProps {
  /** Compte de la session. */
  readonly userId: string;
}

/**
 * Vrai si la page est affichée comme application installée.
 *
 * @returns `true` en mode « écran d'accueil ».
 */
function isStandaloneApp(): boolean {
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    // Safari d'iOS : propriété non standard de l'application installée.
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

/**
 * Quitte la session copiée si l'application installée n'a pas les clés du
 * compte. N'affiche rien.
 *
 * @param props - Compte de la session.
 * @returns Rien (aucun rendu).
 */
export function CopiedSessionCheck({ userId }: CopiedSessionCheckProps): null {
  useEffect(() => {
    if (!isStandaloneApp()) {
      return;
    }
    // Un seul renvoi par session de navigation : si la reconnexion ne
    // remplissait pas le coffre (échec d'écriture), pas de boucle de
    // déconnexions (relecture 0031, N5).
    if (sessionStorage.getItem(LEFT_FLAG) !== null) {
      return;
    }
    void (async () => {
      let missing: boolean;
      try {
        // Outils d'effacement chargés AVANT les clés : elles sont toujours
        // effacées, même si la suite échoue (relecture 0031, N1).
        const crypto = await loadLueurCrypto();
        const vault = await openBrowserKeyVault();
        const keys = await vault.load(userId);
        missing = keys === null;
        if (keys !== null) {
          crypto.wipe(keys.signing.privateKey);
          crypto.wipe(keys.encryption.privateKey);
        }
      } catch {
        // Coffre illisible : comportement d'avant (messages des pages).
        return;
      }
      if (missing) {
        sessionStorage.setItem(LEFT_FLAG, '1');
        // Hors du try : la redirection de l'action ne doit pas être avalée.
        await leaveCopiedSessionAction();
      }
    })();
  }, [userId]);
  return null;
}
