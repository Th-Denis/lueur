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
 * Passkey synchronisée créée sur ce navigateur (ADR 0045, préférence locale
 * `passkey-sync-preference`) : la passkey protège déjà les clés, la phrase
 * n'est plus qu'un secours supplémentaire. Le bandeau disparaît alors des
 * pages des rubriques et ne reste, en version discrète, que dans les
 * réglages (`place="settings"`).
 */
import { openBrowserKeyVault } from '@lueur/crypto/web';
import Link from 'next/link';
import { useEffect, useId, useState, type ReactNode } from 'react';

import { hasSyncedPasskey } from '../passkey-sync-preference';

/** Page de la phrase notée plus tard. */
export const RECOVERY_PHRASE_PAGE = '/espace/phrase';

/** Propriétés du bandeau. */
export interface RecoveryPhraseReminderProps {
  /** Compte de la session (identifiant, pas un secret). */
  readonly userId: string;
  /**
   * Emplacement : `settings` (page des réglages, où le rappel discret reste
   * affiché) ou `page` (rubriques, par défaut).
   */
  readonly place?: 'settings' | 'page';
}

/** Rappel affiché : insistant, discret (passkey synchronisée), ou aucun. */
type Reminder = 'none' | 'strong' | 'discreet';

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
export function RecoveryPhraseReminder({
  userId,
  place = 'page',
}: RecoveryPhraseReminderProps): ReactNode {
  const [reminder, setReminder] = useState<Reminder>('none');
  const titleId = useId();

  useEffect(() => {
    // Objet muté par le nettoyage : l'effet abandonne s'il est démonté.
    const lifecycle = { cancelled: false };
    void (async () => {
      try {
        const vault = await openBrowserKeyVault();
        const exists = await vault.hasPendingRecoveryPhrase(userId);
        if (!lifecycle.cancelled) {
          setReminder(exists ? (hasSyncedPasskey(userId) ? 'discreet' : 'strong') : 'none');
        }
      } catch {
        // Coffre indisponible : pas de bandeau (simple rappel, voir l'en-tête).
      }
    })();
    return () => {
      lifecycle.cancelled = true;
    };
  }, [userId]);

  if (reminder === 'none' || (reminder === 'discreet' && place !== 'settings')) {
    return null;
  }
  if (reminder === 'discreet') {
    return (
      <p className="auth-form__hint" role="note">
        Votre passkey protège vos clés. Pour plus de sûreté, vous pouvez aussi{' '}
        <Link href={RECOVERY_PHRASE_PAGE}>noter votre phrase de récupération</Link>.
      </p>
    );
  }
  return (
    <aside className="recovery-reminder" aria-labelledby={titleId}>
      <p className="recovery-reminder__title" id={titleId}>
        Notez votre phrase de récupération
      </p>
      <p>
        Elle seule permet de retrouver vos photos sur un nouvel appareil. Tant qu’elle n’est pas
        notée, perdre cet appareil vous les ferait perdre.
      </p>
      <p>
        <Link href={RECOVERY_PHRASE_PAGE}>Noter ma phrase maintenant</Link>
      </p>
    </aside>
  );
}
