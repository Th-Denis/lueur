'use client';

/**
 * Vue d'un calendrier reçu (étape 7a, ADR 0019) : titre, grille des cases et
 * ouverture des photos, dans le navigateur.
 *
 * - Titre et photos ne s'ouvrent qu'avec la clé de signature de l'expéditeur
 *   retenue par le contrôle local (`useTrustedSenders`) : une clé changée
 *   bloque tout, avec un renvoi vers la vérification en personne (D2).
 * - Case fermée : porte avec cadenas et date « s'ouvre le … ». Rien n'est
 *   jamais demandé au serveur pour elle (aucun préchargement, D3).
 * - Case ouverte, pas encore découverte sur cet appareil : bouton « Ouvrir ».
 *   Au clic, la photo est téléchargée, vérifiée et déchiffrée, puis la porte
 *   pivote et la photo apparaît en Polaroid (D4).
 * - Case déjà découverte sur cet appareil (`seen-items.ts`, jamais en base) :
 *   sa miniature, et la photo au clic. Au plus `MAX_AUTO_THUMBNAILS` (25)
 *   miniatures sont chargées d'office par affichage de la page ; au-delà, la
 *   case montre son numéro et la photo se charge au clic (relecture 7a, N4).
 *
 * L'expéditeur attendu par les vérifications est toujours le propriétaire du
 * calendrier, jamais l'expéditeur annoncé par le serveur. Les URL `blob:` des
 * images sont révoquées dès qu'elles ne sont plus affichées, ou aussitôt si
 * elles arrivent après le départ de la page (relecture 7a, N2). Rien de ce
 * qui est déchiffré ne quitte le navigateur.
 */
import Link from 'next/link';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';

import type { VerifiableContact } from '../../../contacts/interface/verification-status';
import type { CalendarSlot, OpenedItem } from '../../application/received-ports';
import type { OpenableItem } from '../media-opening';
import { browserSeenItems, type SeenItems } from '../seen-items';
import type { RecipientTitleCopy } from '../title-copies';
import { CalendarTitleText } from './calendar-title-text';
import { formatRevealLocal } from './calendar-items';
import { loadMedia, mediaErrorMessage, type MediaLoadResult } from './media-loader';
import { KEYS_UNAVAILABLE } from './messages';
import { useRecipientTitles, useTrustedSenders } from './received-trust';

/** Expéditeur tel que la page le transmet (contact du destinataire). */
export interface ReceivedOwner extends VerifiableContact {
  readonly pseudo: string;
}

/** Propriétés du composant. */
export interface ReceivedCalendarProps {
  /** Compte de la session (le destinataire). */
  readonly userId: string;
  /** Copie du titre du destinataire. */
  readonly calendar: RecipientTitleCopy;
  /** Propriétaire du calendrier, ou `null` s'il n'est plus un contact. */
  readonly owner: ReceivedOwner | null;
  /** Cases, de la plus proche à la plus lointaine. */
  readonly slots: readonly CalendarSlot[];
  /** Items des cases ouvertes. */
  readonly openedItems: readonly OpenedItem[];
}

/** Photo affichée en grand. */
interface ShownPhoto {
  readonly itemId: string;
  readonly url: string;
  readonly revealLocal: string;
}

/**
 * Révoque une URL `blob:` à la fin de son affichage : au remplacement par une
 * autre URL, ou au démontage du composant.
 *
 * Pourquoi : tant qu'une URL `blob:` n'est pas révoquée, le navigateur garde
 * l'image déchiffrée en mémoire et toute page de la même origine pourrait la
 * relire.
 *
 * @param url - URL affichée, ou `null`.
 */
function useRevokedOnChange(url: string | null): void {
  useEffect(
    () => () => {
      if (url !== null) {
        URL.revokeObjectURL(url);
      }
    },
    [url],
  );
}

/**
 * Jour du mois d'une date flottante, affiché sur la porte (calendrier de
 * l'Avent) : lu dans le texte, sans aucune conversion de fuseau.
 *
 * @param revealLocal - Forme AAAA-MM-JJTHH:MM:SS.
 * @returns Le jour (« 1 » à « 31 »).
 */
function dayOf(revealLocal: string): string {
  return String(Number(revealLocal.slice(8, 10)));
}

/**
 * Miniatures chargées d'office par affichage de la page (relecture 7a, N4) :
 * un calendrier de l'Avent entier, sans qu'une suite de rechargements
 * n'épuise vite le plafond quotidien des téléchargements (2 000).
 */
const MAX_AUTO_THUMBNAILS = 25;

/** Format court d'une date d'ouverture sur une case fermée (jamais converti). */
const SHORT_REVEAL_FORMAT = new Intl.DateTimeFormat('fr-FR', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  // Date « flottante » : lue comme de l'UTC pour ne subir AUCUN décalage.
  timeZone: 'UTC',
});

/**
 * Date d'ouverture en format court (« 24 déc. 2099 »), pour tenir dans une
 * case ; la date complète, avec l'heure, est dans le nom accessible.
 *
 * @param revealLocal - Forme AAAA-MM-JJTHH:MM:SS.
 * @returns La date courte.
 */
function formatRevealShort(revealLocal: string): string {
  const parsed = new Date(`${revealLocal}Z`);
  return Number.isNaN(parsed.getTime()) ? revealLocal : SHORT_REVEAL_FORMAT.format(parsed);
}

/**
 * Abonnement vide : la mémoire des cases découvertes ne change que par une
 * action de cette page, qui provoque déjà un rendu.
 *
 * @returns La fonction de désabonnement.
 */
function subscribeNever(): () => void {
  return () => undefined;
}

/**
 * Vue d'un calendrier reçu : titre, avertissement si la clé de l'expéditeur
 * ne peut pas être crue, photo affichée en grand et grille des cases.
 *
 * @param props - Voir `ReceivedCalendarProps`.
 * @returns Le contenu de la page.
 * @example
 * ```tsx
 * <ReceivedCalendar userId={id} calendar={copy} owner={owner} slots={slots} openedItems={items} />
 * ```
 */
export function ReceivedCalendar({
  userId,
  calendar,
  owner,
  slots,
  openedItems,
}: ReceivedCalendarProps): ReactNode {
  const owners = useMemo(() => (owner === null ? [] : [owner]), [owner]);
  const ownerIds = useMemo(() => [calendar.ownerId], [calendar.ownerId]);
  const copies = useMemo(() => [calendar], [calendar]);
  const senders = useTrustedSenders(userId, owners, ownerIds);
  const titles = useRecipientTitles(userId, copies, senders);
  const seen = useMemo(() => browserSeenItems(userId), [userId]);
  // Compteur partagé par toute la page des miniatures chargées d'office.
  const thumbnailsLoaded = useRef(0);
  const takeThumbnailSlot = useCallback((): boolean => {
    if (thumbnailsLoaded.current >= MAX_AUTO_THUMBNAILS) {
      return false;
    }
    thumbnailsLoaded.current += 1;
    return true;
  }, []);
  const releaseThumbnailSlot = useCallback((): void => {
    thumbnailsLoaded.current = Math.max(0, thumbnailsLoaded.current - 1);
  }, []);
  const [shown, setShown] = useState<ShownPhoto | null>(null);
  useRevokedOnChange(shown?.url ?? null);

  const signingKey =
    senders.state === 'ready' ? (senders.signingKeys.get(calendar.ownerId) ?? null) : null;
  const items = useMemo(() => {
    const byId = new Map<string, OpenableItem>();
    for (const item of openedItems) {
      // L'expéditeur attendu est le PROPRIÉTAIRE du calendrier (celui dont la
      // clé a été retenue), jamais la valeur annoncée par le serveur.
      byId.set(item.id, { ...item, calendarId: calendar.id, senderId: calendar.ownerId });
    }
    return byId;
  }, [openedItems, calendar.id, calendar.ownerId]);
  const title = titles.state === 'ready' ? titles.titles.get(calendar.id) : undefined;
  const ownerName = owner?.pseudo ?? 'un ancien contact';

  return (
    <>
      <h1>
        {title === undefined || title.blocked ? (
          'Calendrier reçu'
        ) : (
          <CalendarTitleText title={title.text} />
        )}
      </h1>
      <p>Offert par {ownerName}. Chaque case s’ouvre à sa date, à l’heure de chez vous.</p>
      {senders.state === 'unavailable' ? (
        <p className="auth-form__message auth-form__message--error" role="alert">
          {KEYS_UNAVAILABLE}
        </p>
      ) : null}
      {senders.state === 'ready' && signingKey === null ? (
        <p className="auth-form__message auth-form__message--error" role="alert">
          La clé de {ownerName} a changé ou est illisible : rien ne peut être ouvert tant que vous
          ne l’avez pas vérifiée de nouveau en personne.{' '}
          <Link href="/contacts">Voir mes contacts</Link>
        </p>
      ) : null}
      {shown === null ? null : (
        <figure className="polaroid" aria-live="polite">
          {/* URL blob: d'une image déchiffrée en mémoire : next/image ne s'applique pas. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={shown.url} alt={`Photo du ${formatRevealLocal(shown.revealLocal)}`} />
          <figcaption>{formatRevealLocal(shown.revealLocal)}</figcaption>
          <button
            type="button"
            onClick={() => {
              setShown(null);
            }}
          >
            Fermer
          </button>
        </figure>
      )}
      {slots.length === 0 ? (
        <p>Ce calendrier n’a pas encore de case.</p>
      ) : (
        <ol className="advent-grid" aria-label="Cases du calendrier">
          {slots.map((slot) => (
            <li key={slot.itemId} className="advent-grid__cell">
              <SlotDoor
                userId={userId}
                slot={slot}
                item={items.get(slot.itemId) ?? null}
                signingKey={signingKey}
                seen={seen}
                takeThumbnailSlot={takeThumbnailSlot}
                releaseThumbnailSlot={releaseThumbnailSlot}
                onShow={(url) => {
                  setShown({ itemId: slot.itemId, url, revealLocal: slot.revealLocal });
                }}
              />
            </li>
          ))}
        </ol>
      )}
    </>
  );
}

/** Propriétés d'une case. */
interface SlotDoorProps {
  readonly userId: string;
  readonly slot: CalendarSlot;
  /** Item de la case, seulement si elle est ouverte. */
  readonly item: OpenableItem | null;
  /** Clé de signature retenue de l'expéditeur, ou `null` (bloqué ou en cours). */
  readonly signingKey: Uint8Array | null;
  readonly seen: SeenItems;
  /** Réserve une des miniatures chargeables d'office sur cette page. */
  readonly takeThumbnailSlot: () => boolean;
  /** Rend une place réservée mais pas utilisée. */
  readonly releaseThumbnailSlot: () => void;
  /** Affiche une photo en grand ; l'URL est alors révoquée par la vue. */
  readonly onShow: (url: string) => void;
}

/** État d'une case ouverte. */
type DoorPhase =
  | { readonly phase: 'closed' }
  | { readonly phase: 'loading' }
  | { readonly phase: 'opening' }
  | { readonly phase: 'open' }
  | { readonly phase: 'error'; readonly message: string };

/**
 * Une case du calendrier : porte verrouillée (rien n'est demandé au serveur),
 * porte à ouvrir, ou porte déjà ouverte avec sa miniature.
 *
 * @param props - Voir `SlotDoorProps`.
 * @returns La case.
 */
function SlotDoor({
  userId,
  slot,
  item,
  signingKey,
  seen,
  takeThumbnailSlot,
  releaseThumbnailSlot,
  onShow,
}: SlotDoorProps): ReactNode {
  const date = formatRevealLocal(slot.revealLocal);
  const day = dayOf(slot.revealLocal);
  // Lu après l'hydratation seulement : le rendu serveur ne connaît pas le
  // `localStorage` ; lire au premier rendu donnerait des attributs différents
  // que React ne corrige pas (relecture des tests 7a, bug 1).
  const alreadySeen = useSyncExternalStore(
    subscribeNever,
    () => item !== null && seen.has(item.id),
    () => false,
  );
  const [door, setDoor] = useState<DoorPhase>({ phase: 'closed' });
  // Une case découverte sur cet appareil s'affiche ouverte d'emblée.
  const phase = door.phase === 'closed' && alreadySeen ? 'open' : door.phase;
  // Miniature tenue à part de l'état de la porte : elle survit au
  // chargement de la photo (sinon son URL serait révoquée puis réaffichée).
  const [thumbnail, setThumbnail] = useState<string | null>(null);
  useRevokedOnChange(thumbnail);
  // Évite de recharger la miniature d'une case déjà demandée, ou que l'on
  // vient d'ouvrir (la photo vient d'être téléchargée : pas de second envoi).
  const thumbnailRequested = useRef<boolean>(false);
  // Composant encore affiché, et minuteur de l'animation : une photo arrivée
  // après le départ de la page est révoquée aussitôt (relecture 7a, N2).
  const mounted = useRef(true);
  const openingTimer = useRef<number | null>(null);
  // Photo déchiffrée en attente de la fin de l'animation : révoquée si la
  // page est quittée avant (relecture de la documentation 7a, point 1).
  const pendingUrl = useRef<string | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (openingTimer.current !== null) {
        window.clearTimeout(openingTimer.current);
        openingTimer.current = null;
      }
      if (pendingUrl.current !== null) {
        URL.revokeObjectURL(pendingUrl.current);
        pendingUrl.current = null;
      }
    };
  }, []);

  // Case découverte lors d'une visite précédente : sa miniature, une fois.
  useEffect(() => {
    if (!alreadySeen || item === null || signingKey === null || thumbnailRequested.current) {
      return undefined;
    }
    thumbnailRequested.current = true;
    // Plafond des miniatures chargées d'office par page (relecture 7a, N4) :
    // au-delà, la case affiche son numéro et la photo se charge au clic.
    if (!takeThumbnailSlot()) {
      return undefined;
    }
    const run = { cancelled: false, settled: false };
    void loadMedia(userId, item, 'thumbnail', signingKey).then((result) => {
      run.settled = true;
      if (result.status !== 'ok') {
        return;
      }
      if (run.cancelled) {
        URL.revokeObjectURL(result.url);
        return;
      }
      setThumbnail(result.url);
    });
    return () => {
      run.cancelled = true;
      if (!run.settled) {
        // Effet annulé avant la réponse (double passage du mode strict, ou
        // nouvelle clé) : la miniature pourra être redemandée, et sa place
        // dans le plafond est rendue.
        thumbnailRequested.current = false;
        releaseThumbnailSlot();
      }
    };
  }, [alreadySeen, item, signingKey, userId, takeThumbnailSlot, releaseThumbnailSlot]);

  if (!slot.isOpen || item === null) {
    return (
      <div
        className="advent-door advent-door--locked"
        role="group"
        aria-label={`Case du ${date}, fermée`}
      >
        <span className="advent-door__day" aria-hidden="true">
          {day}
        </span>
        <span className="advent-door__lock" aria-hidden="true" />
        <span className="advent-door__hint" aria-hidden="true">
          dès le {formatRevealShort(slot.revealLocal)}
        </span>
      </div>
    );
  }

  const show = async (): Promise<void> => {
    if (signingKey === null) {
      return;
    }
    const firstTime = phase !== 'open';
    setDoor({ phase: 'loading' });
    const result: MediaLoadResult = await loadMedia(userId, item, 'photo', signingKey);
    if (!mounted.current) {
      if (result.status === 'ok') {
        URL.revokeObjectURL(result.url);
      }
      return;
    }
    if (result.status !== 'ok') {
      setDoor({ phase: 'error', message: mediaErrorMessage(result.status) });
      return;
    }
    thumbnailRequested.current = true;
    seen.add(item.id);
    if (firstTime) {
      // La porte pivote, puis la photo apparaît (animation CSS, réduite à un
      // fondu si l'utilisateur le demande). Les 700 ms sont la durée de la
      // transition de `.advent-door__leaf` dans globals.css : à garder égales.
      setDoor({ phase: 'opening' });
      pendingUrl.current = result.url;
      openingTimer.current = window.setTimeout(() => {
        openingTimer.current = null;
        pendingUrl.current = null;
        setDoor({ phase: 'open' });
        onShow(result.url);
      }, 700);
      return;
    }
    setDoor({ phase: 'open' });
    onShow(result.url);
  };

  const label =
    phase === 'open'
      ? `Voir la photo du ${date}`
      : phase === 'loading'
        ? `Ouverture de la case du ${date}…`
        : `Ouvrir la case du ${date}`;

  return (
    <div className={`advent-door advent-door--${phase === 'open' ? 'open' : 'ready'}`}>
      <button
        type="button"
        className={
          phase === 'opening' ? 'advent-door__leaf advent-door__leaf--opening' : 'advent-door__leaf'
        }
        aria-label={label}
        disabled={signingKey === null || phase === 'loading' || phase === 'opening'}
        onClick={() => {
          void show();
        }}
      >
        {thumbnail === null ? (
          <span className="advent-door__face" aria-hidden="true">
            <span className="advent-door__day">{day}</span>
            <span className="advent-door__action">{phase === 'open' ? 'Revoir' : 'Ouvrir'}</span>
          </span>
        ) : (
          // eslint-disable-next-line @next/next/no-img-element -- URL blob: d'une image déchiffrée
          <img className="advent-door__thumbnail" src={thumbnail} alt="" />
        )}
      </button>
      {door.phase === 'error' ? (
        <p className="auth-form__message auth-form__message--error" role="alert">
          {door.message}
        </p>
      ) : null}
    </div>
  );
}
