'use client';

/**
 * Porte d'une case reçue et ouverture de sa photo (étape 7a, ADR 0019, D2 à
 * D4), extraite de l'ancienne page d'un calendrier reçu pour la visionneuse
 * de la vue unifiée (ADR 0026, D2) : le parcours est EXACTEMENT le même.
 *
 * - Case fermée : porte avec cadenas et date « dès le … ». Rien n'est jamais
 *   demandé au serveur pour elle (aucun préchargement, ADR 0019, D3).
 * - Case ouverte, pas encore vue : bouton « Ouvrir ».
 *   Au clic, la photo est téléchargée, vérifiée et déchiffrée
 *   (`loadMedia`), puis la porte pivote et la photo est confiée à l'appelant
 *   (`onShow`), qui l'affiche en Polaroid et révoque son URL. Une vidéo
 *   courte (ADR 0037, D4) suit le même parcours : `onShow` reçoit aussi le
 *   type de média de l'item signé, pour que l'appelant choisisse entre image
 *   et lecteur. La porte elle-même ne montre que la miniature (un JPEG).
 * - Case déjà vue (état en base, lisible du seul destinataire, ou affichée
 *   pendant cette visite : ADR 0038, D1) : sa miniature, et la photo au clic.
 *   Le nombre de miniatures chargées d'office est plafonné par l'appelant
 *   (`useThumbnailBudget`, `MAX_AUTO_THUMBNAILS`, relecture 7a, N4).
 *
 * La porte ne parle jamais à la base : elle signale une photo affichée par
 * `seen.add`, et c'est l'appelant qui éteint la pastille et prévient le
 * serveur (`markItemsSeenAction`).
 *
 * L'appelant fournit l'item avec le calendrier et l'expéditeur attendus (le
 * PROPRIÉTAIRE du calendrier, jamais l'expéditeur annoncé par le serveur) et
 * la clé de signature retenue par le contrôle local (`useTrustedSenders`).
 * Les URL `blob:` sont révoquées dès qu'elles ne sont plus affichées, ou
 * aussitôt si elles arrivent après le départ de la porte (relecture 7a, N2).
 */
import type { MediaType } from '@lueur/core';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';

import type { CalendarSlot } from '../../application/received-ports';
import type { OpenableItem } from '../media-opening';
import type { SeenItems } from '../seen-items';
import { formatRevealLocal } from './reveal-local-format';
import { loadMedia, mediaErrorMessage, type MediaLoadResult } from './media-loader';

/**
 * Durée de l'animation d'ouverture, en millisecondes : celle de la transition
 * de `.advent-door__leaf` dans globals.css (à garder égales). La photo n'est
 * montrée qu'une fois la porte pivotée.
 */
export const DOOR_OPENING_MS = 700;

/**
 * Révoque une URL `blob:` à la fin de son affichage : au remplacement par une
 * autre URL, ou au démontage du composant.
 *
 * Pourquoi : tant qu'une URL `blob:` n'est pas révoquée, le navigateur garde
 * l'image déchiffrée en mémoire et toute page de la même origine pourrait la
 * relire.
 *
 * @param url - URL affichée, ou `null`.
 * @example
 * ```ts
 * useRevokedOnChange(shown?.url ?? null);
 * ```
 */
export function useRevokedOnChange(url: string | null): void {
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
export const MAX_AUTO_THUMBNAILS = 25;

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
 * Abonnement vide : la mémoire des cases vues ne change que par une action de
 * cette page ou par de nouvelles données de la page serveur, qui provoquent
 * déjà un rendu.
 *
 * @returns La fonction de désabonnement.
 */
function subscribeNever(): () => void {
  return () => undefined;
}

/** Plafond partagé des miniatures chargées d'office. */
export interface ThumbnailBudget {
  /** Réserve une place ; `false` si le plafond est atteint. */
  readonly take: () => boolean;
  /** Rend une place réservée mais pas utilisée. */
  readonly release: () => void;
}

/**
 * Plafond des miniatures chargées d'office pendant un affichage de la page
 * (relecture 7a, N4) : au-delà, la porte montre son numéro et la photo se
 * charge au clic.
 *
 * Pourquoi une référence et non un état : le compteur ne doit provoquer
 * aucun rendu, et toutes les portes de la page le partagent.
 *
 * @param max - Nombre de places (par défaut `MAX_AUTO_THUMBNAILS`).
 * @returns Les fonctions de réservation, stables entre deux rendus.
 * @example
 * ```ts
 * const budget = useThumbnailBudget();
 * ```
 */
export function useThumbnailBudget(max: number = MAX_AUTO_THUMBNAILS): ThumbnailBudget {
  const loaded = useRef(0);
  const take = useCallback((): boolean => {
    if (loaded.current >= max) {
      return false;
    }
    loaded.current += 1;
    return true;
  }, [max]);
  const release = useCallback((): void => {
    loaded.current = Math.max(0, loaded.current - 1);
  }, []);
  return { take, release };
}

/** Propriétés d'une case. */
export interface SlotDoorProps {
  /** Compte de la session (le destinataire). */
  readonly userId: string;
  /** Case affichée (date et état décidés par la base). */
  readonly slot: CalendarSlot;
  /** Item de la case, seulement si elle est ouverte. */
  readonly item: OpenableItem | null;
  /** Clé de signature retenue de l'expéditeur, ou `null` (bloqué ou en cours). */
  readonly signingKey: Uint8Array | null;
  /** Mémoire des cases déjà vues (base, puis visite ; ADR 0038). */
  readonly seen: SeenItems;
  /** Réserve une des miniatures chargeables d'office sur cette page. */
  readonly takeThumbnailSlot: () => boolean;
  /** Rend une place réservée mais pas utilisée. */
  readonly releaseThumbnailSlot: () => void;
  /**
   * Affiche une photo ou une vidéo en grand ; l'URL est alors révoquée par la
   * vue. Le type est celui de l'item SIGNÉ qui a servi au déchiffrement
   * (ADR 0037) : la vue choisit image ou lecteur d'après lui, même si la
   * liste a changé entre-temps (relecture de l'interface vidéo, N3).
   */
  readonly onShow: (url: string, mediaType: MediaType) => void;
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
 * @example
 * ```tsx
 * <SlotDoor userId={id} slot={slot} item={item} signingKey={key} seen={seen}
 *   takeThumbnailSlot={budget.take} releaseThumbnailSlot={budget.release} onShow={show} />
 * ```
 */
export function SlotDoor({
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
  // Lu après l'hydratation seulement (instantané serveur à `false`). Pourquoi
  // à l'origine (7a) : le rendu serveur ne connaissait pas le `localStorage`,
  // et lire au premier rendu donnait des attributs différents que React ne
  // corrige pas (relecture des tests 7a, bug 1). Depuis l'ADR 0038, l'état
  // vient de la base et de la visite ; la lecture tardive est conservée, sans
  // effet visible tant que la porte n'est montée que par la visionneuse,
  // ouverte après l'hydratation.
  const alreadySeen = useSyncExternalStore(
    subscribeNever,
    () => item !== null && seen.has(item.id),
    () => false,
  );
  const [door, setDoor] = useState<DoorPhase>({ phase: 'closed' });
  // Une case déjà vue (base ou visite) s'affiche ouverte d'emblée.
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

  // Case déjà vue selon la base (sur n'importe quel appareil du compte) : sa
  // miniature, une fois. Une case ouverte pendant cette visite a déjà
  // `thumbnailRequested` : sa miniature n'est pas redemandée.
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
      // transition de `.advent-door__leaf` dans globals.css : à garder égales
      // (constante `DOOR_OPENING_MS`).
      setDoor({ phase: 'opening' });
      pendingUrl.current = result.url;
      openingTimer.current = window.setTimeout(() => {
        openingTimer.current = null;
        pendingUrl.current = null;
        setDoor({ phase: 'open' });
        onShow(result.url, item.mediaType);
      }, DOOR_OPENING_MS);
      return;
    }
    setDoor({ phase: 'open' });
    onShow(result.url, item.mediaType);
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
