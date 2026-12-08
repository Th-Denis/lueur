'use client';

/**
 * Porte d'une case reçue et ouverture de sa photo (étape 7a, ADR 0019, D2 à
 * D4), extraite de l'ancienne page d'un calendrier reçu pour la visionneuse
 * de la vue unifiée (ADR 0026, D2) : le parcours est EXACTEMENT le même.
 *
 * - Case fermée : porte avec cadenas et date « dès le … ». Rien n'est jamais
 *   demandé au serveur pour elle (aucun préchargement, ADR 0019, D3).
 * - Case ouverte, pas encore vue : bouton « Ouvrir ».
 *   Au clic, la photo est téléchargée, vérifiée, déchiffrée (`loadMedia`) et
 *   décodée, puis la porte pivote et la photo est confiée à l'appelant
 *   (`onShow`), qui l'affiche en Polaroid et se charge de révoquer son URL
 *   (dans la visionneuse : sa mémoire bornée, ADR 0042, option B). Une vidéo
 *   courte (ADR 0037, D4) suit le même parcours : `onShow` reçoit aussi le
 *   type de média de l'item signé, pour que l'appelant choisisse entre image
 *   et lecteur. La porte elle-même ne montre que la miniature (un JPEG).
 * - Case déjà vue (état en base, lisible du seul destinataire, ou affichée
 *   pendant cette visite : ADR 0038, D1) : sa miniature, et la photo au clic.
 *   Le nombre de miniatures chargées d'office est plafonné par l'appelant
 *   (`useThumbnailBudget`, `MAX_AUTO_THUMBNAILS`, relecture 7a, N4). Avec
 *   `autoOpen` (la visionneuse), pas de miniature : la photo s'ouvre seule
 *   (voir plus bas).
 *
 * La porte ne parle jamais à la base : elle signale une photo affichée par
 * `seen.add`, et c'est l'appelant qui éteint la pastille et prévient le
 * serveur (`markItemsSeenAction`).
 *
 * Transitions douces (ADR 0042) :
 * - pendant le téléchargement et le déchiffrement, la porte « respire »
 *   (classe `advent-door__leaf--loading`) : rien n'est montré avant la réponse
 *   du serveur ;
 * - une image est DÉCODÉE (`decodeImage`) avant le pivot et avant `onShow` :
 *   l'animation ne part jamais sur une image à moitié prête, et ses dimensions
 *   accompagnent l'URL pour réserver sa place ;
 * - `autoOpen` (visionneuse, option A) : une case déjà vue s'ouvre seule
 *   après 300 ms de présence sur son étape (`AUTO_OPEN_DELAY_MS`), par le
 *   même parcours qu'un toucher (route de révélation, vérification,
 *   déchiffrement), sans miniature préalable, une seule fois et seulement si
 *   personne n'a encore agi sur la porte ; règle dans `slot-auto-open`.
 *
 * L'appelant fournit l'item avec le calendrier et l'expéditeur attendus (le
 * PROPRIÉTAIRE du calendrier, jamais l'expéditeur annoncé par le serveur) et
 * la clé de signature retenue par le contrôle local (`useTrustedSenders`).
 * URL `blob:` : la porte révoque elle-même sa miniature (dès qu'elle n'est
 * plus affichée), une photo arrivée après son départ (aussitôt, relecture 7a,
 * N2) et une photo en attente de la fin du pivot si elle est quittée avant.
 * Une photo confiée par `onShow` appartient à l'appelant, qui la révoque.
 */
import type { MediaType } from '@lueur/core';
import { motion } from '@lueur/design-tokens';
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';

import type { CalendarSlot } from '../../application/received-ports';
import type { OpenableItem } from '../media-opening';
import type { SeenItems } from '../seen-items';
import { formatRevealLocal } from './reveal-local-format';
import { decodeImage } from './media-decode';
import { loadMedia, mediaErrorMessage, type MediaLoadResult } from './media-loader';
import { AUTO_OPEN_DELAY_MS, shouldAutoOpen } from './slot-auto-open';
import type { MediaSize } from './received-month/media-cache';

/**
 * Durée de l'animation d'ouverture, en millisecondes : celle de la transition
 * de `.advent-door__leaf` dans globals.css (`--duration-slow`). Les deux
 * viennent du même jeton (`motion.durationsMs.slow`, ADR 0042) : elles ne
 * peuvent plus diverger. La photo n'est montrée qu'une fois la porte pivotée.
 */
export const DOOR_OPENING_MS = motion.durationsMs.slow;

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
 * useRevokedOnChange(thumbnail); // miniature de la porte, ou `null`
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
   * Affiche une photo ou une vidéo en grand ; l'URL appartient alors à la vue,
   * qui la révoque (la visionneuse : à l'éviction de sa mémoire bornée ou à sa
   * fermeture, ADR 0042). Le type est celui de l'item SIGNÉ qui a servi au déchiffrement
   * (ADR 0037) : la vue choisit image ou lecteur d'après lui, même si la
   * liste a changé entre-temps (relecture de l'interface vidéo, N3).
   * `size` : dimensions de l'image décodée (ADR 0042), ou `null` (vidéo, ou
   * décodage impossible).
   */
  readonly onShow: (url: string, mediaType: MediaType, size: MediaSize | null) => void;
  /**
   * Ouvre seule une case DÉJÀ VUE après `AUTO_OPEN_DELAY_MS` (300 ms) de
   * présence (visionneuse, ADR 0042, option A), sans attendre un toucher et
   * sans charger sa miniature. Sans
   * effet sur une case fermée ou jamais vue : celle-ci attend toujours le
   * geste « Ouvrir ».
   */
  readonly autoOpen?: boolean;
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
 * porte à ouvrir, porte déjà ouverte avec sa miniature, ou (avec `autoOpen`)
 * porte déjà vue qui s'ouvre seule.
 *
 * @param props - Voir `SlotDoorProps`.
 * @returns La case.
 * @example
 * ```tsx
 * <SlotDoor userId={id} slot={slot} item={item} signingKey={key} seen={seen}
 *   takeThumbnailSlot={budget.take} releaseThumbnailSlot={budget.release}
 *   autoOpen onShow={(url, mediaType, size) => show(url, mediaType, size)} />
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
  autoOpen = false,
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
    // Ouverture automatique (ADR 0042, A) : la photo elle-même arrive ; une
    // miniature serait un téléchargement de plus, aussitôt remplacé.
    if (
      autoOpen ||
      !alreadySeen ||
      item === null ||
      signingKey === null ||
      thumbnailRequested.current
    ) {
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
  }, [autoOpen, alreadySeen, item, signingKey, userId, takeThumbnailSlot, releaseThumbnailSlot]);

  // Lecture de `mounted` par une fonction : après un `await`, TypeScript
  // garderait sinon la valeur déduite avant l'attente.
  const isMounted = (): boolean => mounted.current;
  /**
   * Télécharge, vérifie, déchiffre puis décode la photo de la case, fait
   * pivoter la porte la première fois, et la confie à l'appelant.
   */
  const show = async (): Promise<void> => {
    if (signingKey === null || item === null || !slot.isOpen) {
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
    // Décodée AVANT toute animation (ADR 0042) : la porte pivote et le
    // Polaroid apparaît sur une image prête à peindre. Une vidéo n'a rien à
    // décoder ici : son lecteur affiche sa première image lui-même.
    pendingUrl.current = result.url;
    const size = item.mediaType === 'video' ? null : await decodeImage(result.url);
    // Relu après l'attente : la porte a pu partir pendant le décodage
    // (`isMounted` évite que TypeScript ne fige la valeur lue plus haut).
    if (!isMounted()) {
      // Porte quittée pendant le décodage : l'URL a déjà été révoquée par le
      // démontage (`pendingUrl`).
      return;
    }
    thumbnailRequested.current = true;
    seen.add(item.id);
    if (firstTime) {
      // La porte pivote, puis la photo apparaît (animation CSS, réduite à un
      // fondu si l'utilisateur le demande). `DOOR_OPENING_MS` est la durée de
      // la transition de `.advent-door__leaf` dans globals.css : même jeton.
      setDoor({ phase: 'opening' });
      openingTimer.current = window.setTimeout(() => {
        openingTimer.current = null;
        pendingUrl.current = null;
        setDoor({ phase: 'open' });
        onShow(result.url, item.mediaType, size);
      }, DOOR_OPENING_MS);
      return;
    }
    pendingUrl.current = null;
    setDoor({ phase: 'open' });
    onShow(result.url, item.mediaType, size);
  };

  // Ouverture automatique d'une case déjà vue (ADR 0042, option A). Un
  // « événement d'effet » : l'effet ne dépend pas de `show`, recréée à chaque
  // rendu, et ne relance donc pas un téléchargement à chaque rendu.
  const openAutomatically = useEffectEvent(() => {
    void show();
  });
  const autoOpened = useRef(false);
  const wantsAutoOpen = shouldAutoOpen({
    autoOpen,
    // La tentative déjà faite est relue dans l'effet (une référence ne se lit
    // pas pendant le rendu).
    alreadyAttempted: false,
    // Phase PROPRE de la porte : une porte que l'on vient d'ouvrir à la main
    // passe par `loading`, puis `open`, et ne doit pas se rouvrir seule
    // (relecture de sécurité, N1 : second téléchargement).
    doorPhase: door.phase,
    alreadySeen,
    slotIsOpen: slot.isOpen,
    hasItem: item !== null,
    hasSigningKey: signingKey !== null,
  });
  useEffect(() => {
    if (!wantsAutoOpen || autoOpened.current) {
      return undefined;
    }
    // Après un court temps de présence sur l'étape (N2) : un balayage rapide
    // ne télécharge pas chaque case traversée. Le minuteur est annulé si la
    // porte part avant (et au double passage du mode strict, qui le relance).
    const timer = window.setTimeout(() => {
      autoOpened.current = true;
      openAutomatically();
    }, AUTO_OPEN_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [wantsAutoOpen]);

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
          phase === 'opening'
            ? 'advent-door__leaf advent-door__leaf--opening'
            : phase === 'loading'
              ? 'advent-door__leaf advent-door__leaf--loading'
              : 'advent-door__leaf'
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
