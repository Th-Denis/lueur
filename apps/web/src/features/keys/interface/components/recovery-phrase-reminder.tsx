'use client';

/**
 * Bandeau « Notez votre phrase de récupération » (ADR 0027, D2, composant
 * client).
 *
 * Affiché dans l'espace et les pages des calendriers, des reçus et des
 * contacts tant que le coffre local de CE navigateur garde une phrase à noter
 * pour le compte de la session ; il mène à « /espace/phrase ».
 *
 * Léger par construction : il ne lit que l'EXISTENCE de l'emplacement, sans
 * rien déchiffrer ; la phrase n'est relue que sur la page dédiée. Rien n'est
 * envoyé au serveur ni journalisé (règles 1 et 5). En cas d'erreur du coffre
 * (navigation privée, IndexedDB bloqué), le bandeau ne s'affiche pas : ce
 * n'est qu'un rappel, et la page de la phrase reste accessible.
 *
 * Depuis l'ADR 0046 (kit de secours obligatoire, fin du « Plus tard »),
 * aucun parcours n'écrit plus de phrase à noter : le bandeau ne concerne que
 * les appareils de comptes créés avant (D4).
 */
import { openBrowserKeyVault } from '@lueur/crypto/web';
import Link from 'next/link';
import { useEffect, useId, useState, type ReactNode } from 'react';

/** Page de la phrase gardée « plus tard » (comptes créés avant l'ADR 0046). */
export const RECOVERY_PHRASE_PAGE = '/espace/phrase';

/** Propriétés du bandeau. */
export interface RecoveryPhraseReminderProps {
  /** Compte de la session (identifiant, pas un secret). */
  readonly userId: string;
}

/**
 * Bandeau de rappel de la phrase à noter.
 *
 * @param props - Voir `RecoveryPhraseReminderProps`.
 * @returns Le bandeau, ou rien si aucune phrase n'attend sur cet appareil.
 * @example
 * ```tsx
 * <RecoveryPhraseReminder userId={session.userId} />
 * ```
 */
export function RecoveryPhraseReminder({ userId }: RecoveryPhraseReminderProps): ReactNode {
  const [pending, setPending] = useState(false);
  const titleId = useId();

  useEffect(() => {
    // Objet muté par le nettoyage : l'effet abandonne s'il est démonté.
    const lifecycle = { cancelled: false };
    void (async () => {
      try {
        const vault = await openBrowserKeyVault();
        const exists = await vault.hasPendingRecoveryPhrase(userId);
        if (!lifecycle.cancelled) {
          setPending(exists);
        }
      } catch {
        // Coffre indisponible : pas de bandeau (simple rappel, voir l'en-tête).
      }
    })();
    return () => {
      lifecycle.cancelled = true;
    };
  }, [userId]);

  if (!pending) {
    return null;
  }
  return (
    <aside className="recovery-reminder" aria-labelledby={titleId}>
      <p className="recovery-reminder__title" id={titleId}>
        Notez votre phrase de récupération
      </p>
      <p>
        Elle permet de retrouver vos photos sur un nouvel appareil. Tant qu’elle n’est pas notée,
        perdre cet appareil vous les ferait perdre.
      </p>
      <p>
        <Link href={RECOVERY_PHRASE_PAGE}>Noter ma phrase maintenant</Link>
      </p>
    </aside>
  );
}
