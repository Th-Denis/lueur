'use client';

/**
 * Visionneuse d'un jour (ADR 0026, D2) : fenêtre modale plein écran
 * (`<dialog>`) qui montre les photos du jour une à une. Quand plusieurs
 * calendriers ont des photos ce jour-là, chacun est précédé d'une carte
 * intercalaire « {titre} · {pseudo} — N photos » (« Ouvrir », « Passer ») ;
 * avec un seul calendrier, les photos s'ouvrent directement et l'alerte
 * « clé changée » est portée par la photo (ADR 0028, D5, voir
 * `viewer-sequence`).
 *
 * - Navigation : balayage horizontal au doigt, boutons-icônes « Précédent »
 *   et « Suivant », flèches gauche et droite du clavier ; la croix
 *   « Fermer » et Échap reviennent à la grille (le focus est rendu à la case
 *   par l'appelant).
 * - Fond brun très sombre et chaud (ADR 0028, D5) : la photo ressort, l'écran
 *   éblouit moins le soir. Progression en points (en texte au-delà de
 *   `MAX_DOTS` étapes).
 * - Photo fermée : porte avec cadenas et « s'ouvre le … », sans AUCUN appel
 *   au serveur (ADR 0019, D3).
 * - Photo ouverte : exactement le parcours de 7a, par `SlotDoor` (téléchargement
 *   par la route de révélation, vérification de la signature du
 *   PROPRIÉTAIRE, déchiffrement local, animation la première fois, mémoire
 *   « déjà vue », plafond des miniatures). La photo montrée est une URL
 *   `blob:` gardée dans la mémoire de la visionneuse (option B ci-dessous) :
 *   révoquée quand la mémoire la remplace ou l'évince, et toujours à la
 *   fermeture de la visionneuse.
 * - Plein écran (`PhotoZoom`) : toucher la photo l'affiche seule, zoomable
 *   (pincer, double-toucher, molette). Le mode reste actif d'une photo à
 *   l'autre jusqu'à « Quitter le plein écran » ou Échap (qui ne ferme alors
 *   que le plein écran, pas la visionneuse).
 * - Vidéo courte (ADR 0037) : lecteur `<video>` natif (contrôles, sans son
 *   au départ, `playsInline`), choisi d'après le type signé de l'item ; pas
 *   de `PhotoZoom`, le lecteur a son propre plein écran. Le lecteur est
 *   remonté à chaque URL (`key`) : un message « format non lu » ne survit pas
 *   d'une vidéo à l'autre.
 * - Réaction (ADR 0036) : sous une photo ou une vidéo affichée, `ReactionBar` (emoji et
 *   mot, scellés pour l'expéditeur et pour l'auteur seulement ; aucun autre
 *   destinataire ne les lit).
 * - Transitions douces (ADR 0042), toutes natives (View Transitions API par
 *   `<ViewTransition>` de React, CSS `@starting-style`), sans dépendance :
 *   - la visionneuse grandit depuis la case touchée, et se ferme en fondu ;
 *   - d'une étape à l'autre, l'étape glisse dans le sens de la navigation
 *     (flèches, clavier, balayage, « Ouvrir » et « Passer ») ; pendant un
 *     balayage, elle suit le doigt ;
 *   - à l'ouverture d'une case, le cadre de la porte devient le Polaroid, une
 *     fois l'image déchiffrée ET décodée (`SlotDoor`) ;
 *   - `prefers-reduced-motion` : fondus brefs seulement (globals.css), et pas
 *     de suivi du doigt.
 * - Option A (ADR 0042) : une case déjà vue s'ouvre seule à l'arrivée sur son
 *   étape (`SlotDoor`, `autoOpen`), par la route de révélation comme un
 *   toucher. Une case jamais vue attend toujours le geste « Ouvrir ».
 * - Option B (ADR 0042) : les médias déjà déchiffrés pendant cette ouverture
 *   restent en mémoire (`createMediaCache`, bornée) ; revenir sur une photo
 *   l'affiche aussitôt. Toutes leurs URL `blob:` sont révoquées à la
 *   fermeture de la visionneuse.
 */
import { motion } from '@lueur/design-tokens';
import {
  addTransitionType,
  startTransition,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  ViewTransition,
  type KeyboardEvent,
  type ReactNode,
} from 'react';

import { ReactionBar } from '../../../../reactions/interface/components/reaction-bar';

import type { OpenableItem } from '../../media-opening';
import type { SeenItems } from '../../seen-items';
import { formatRevealLocal } from '../reveal-local-format';
import { formatDay, type DayKey } from '../month-grid/month-calendar';
import { useHorizontalSwipe } from '../month-grid/use-horizontal-swipe';
import { SlotDoor, type ThumbnailBudget } from '../slot-door';
import { ChevronLeftIcon, ChevronRightIcon, CloseIcon, ExpandIcon } from '../../../../../ui/icons';
import { PhotoZoom } from '../photo-zoom/photo-zoom';
import { VideoPlayer } from '../video-player';
import { createMediaCache, type CachedMedia } from './media-cache';
import {
  directionBetween,
  dragOffset,
  MEDIA_SHARE_CLASSES,
  MEDIA_SHOWN_TRANSITION,
  prefersReducedMotion,
  STEP_ENTER_CLASSES,
  STEP_EXIT_CLASSES,
  stepTransitionType,
} from './viewer-motion';
import { nextStep, previousStep, skipCalendar, type ViewerStep } from './viewer-sequence';

/** Alerte affichée quand la clé de l'expéditeur ne peut pas être crue. */
const BLOCKED_SENDER_KEY =
  'La clé de l’expéditeur a changé : rien ne peut être ouvert tant que vous ne l’avez pas vérifiée de nouveau en personne.';

/** Calendrier tel que la visionneuse en a besoin. */
export interface ViewerCalendar {
  /** Nom affiché (titre isolé et pseudo). */
  readonly label: ReactNode;
  /** Propriétaire du calendrier : l'expéditeur de ses photos (V1). */
  readonly ownerId: string;
  /**
   * Clé de signature du propriétaire retenue par le contrôle local, ou
   * `null` (clé changée, illisible, ou contrôle en cours) : rien ne s'ouvre.
   */
  readonly signingKey: Uint8Array | null;
  /**
   * Clé de chiffrement du propriétaire, retenue aux mêmes conditions que sa
   * clé de signature, ou `null` : sans elle, pas de réaction (ADR 0036).
   */
  readonly encryptionKey: Uint8Array | null;
  /** `true` si la clé du propriétaire ne peut pas être crue (à revérifier). */
  readonly blocked: boolean;
  /**
   * Items des cases ouvertes, avec le calendrier et l'expéditeur attendus
   * (le propriétaire, jamais la valeur annoncée par le serveur).
   */
  readonly items: ReadonlyMap<string, OpenableItem>;
}

/** Propriétés de la visionneuse. */
export interface DayViewerProps {
  /** Compte de la session (le destinataire). */
  readonly userId: string;
  /** Jour affiché. */
  readonly day: DayKey;
  /** Séquence du jour (intercalaires et photos). */
  readonly steps: readonly ViewerStep[];
  /** Calendriers, par identifiant. */
  readonly calendars: ReadonlyMap<string, ViewerCalendar>;
  /** Mémoire locale des cases découvertes. */
  readonly seen: SeenItems;
  /** Plafond des miniatures chargées d'office, partagé par la page. */
  readonly thumbnails: ThumbnailBudget;
  /** Fermeture (bouton, Échap, ou « Passer » sur le dernier calendrier). */
  readonly onClose: () => void;
  /**
   * Case de la grille qui a ouvert la visionneuse : elle grandit depuis son
   * centre (ADR 0042). Facultative : sans elle, depuis le centre de l'écran.
   */
  readonly openedFrom?: HTMLElement | null;
}

/**
 * Nom de View Transition du cadre d'une photo : partagé par la porte et le
 * Polaroid d'une même case, pour que l'un devienne l'autre (ADR 0042).
 *
 * @param itemId - Item de la case (UUID : caractères sûrs pour un nom CSS).
 * @returns Le nom.
 */
function mediaFrameName(itemId: string): string {
  return `viewer-media-${itemId}`;
}

/**
 * Visionneuse plein écran d'un jour.
 *
 * @param props - Voir `DayViewerProps`.
 * @returns La fenêtre modale.
 * @example
 * ```tsx
 * <DayViewer userId={id} day={day} steps={steps} calendars={byId} seen={seen}
 *   thumbnails={budget} onClose={close} />
 * ```
 */
export function DayViewer({
  userId,
  day,
  steps,
  calendars,
  seen,
  thumbnails,
  onClose,
  openedFrom = null,
}: DayViewerProps): ReactNode {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [index, setIndex] = useState(0);
  const [shown, setShown] = useState<CachedMedia | null>(null);
  // Médias déchiffrés pendant cette ouverture (option B) : une seule mémoire
  // par visionneuse, vidée (URL révoquées) au démontage.
  const [cache] = useState(createMediaCache);
  useEffect(
    () => () => {
      cache.clear();
    },
    [cache],
  );
  // Fermeture animée en cours (fondu de sortie, ADR 0042).
  const [closing, setClosing] = useState(false);
  const closingTimer = useRef<number | null>(null);
  // Étape affichée : elle suit le doigt pendant un balayage.
  const stepElement = useRef<HTMLDivElement>(null);
  // Plein écran demandé : il s'applique à chaque photo affichée de la séquence.
  const [immersive, setImmersive] = useState(false);
  const expandButton = useRef<HTMLButtonElement>(null);
  /** Quitte le plein écran ; le focus revient sur la photo. */
  const leaveImmersive = (): void => {
    setImmersive(false);
    // Après le rendu : le bouton de la photo est de nouveau focalisable.
    requestAnimationFrame(() => {
      expandButton.current?.focus();
    });
  };

  // Ouverture en modale (focus piégé, fond inerte, Échap natif) au montage ;
  // fermeture au démontage. L'origine de l'animation d'ouverture (centre de la
  // case touchée) est posée AVANT `showModal`, pour que `@starting-style` la
  // connaisse dès la première image.
  useEffect(() => {
    const element = dialog.current;
    if (element !== null && !element.open) {
      const rect = openedFrom?.getBoundingClientRect();
      if (rect !== undefined && rect.width > 0) {
        element.style.setProperty('--viewer-origin-x', `${String(rect.left + rect.width / 2)}px`);
        element.style.setProperty('--viewer-origin-y', `${String(rect.top + rect.height / 2)}px`);
      }
      element.showModal();
    }
    return () => {
      if (closingTimer.current !== null) {
        window.clearTimeout(closingTimer.current);
        closingTimer.current = null;
      }
      if (element?.open === true) {
        element.close();
      }
    };
  }, [openedFrom]);

  /**
   * Ferme la visionneuse après un bref fondu de sortie ; aussitôt si
   * l'utilisateur demande moins de mouvement.
   */
  const close = (): void => {
    if (closingTimer.current !== null) {
      return;
    }
    if (prefersReducedMotion()) {
      dialog.current?.close();
      return;
    }
    setClosing(true);
    closingTimer.current = window.setTimeout(() => {
      closingTimer.current = null;
      dialog.current?.close();
    }, motion.durationsMs.fast);
  };

  /**
   * Fait suivre le doigt à l'étape pendant un balayage (sauf mouvement
   * réduit), ou la remet en place (`null`). Écrit directement sur l'élément :
   * aucun rendu React à chaque mouvement du doigt.
   *
   * @param dx - Déplacement du doigt en pixels, ou `null`.
   */
  const followFinger = (dx: number | null): void => {
    const element = stepElement.current;
    if (element === null) {
      return;
    }
    if (dx === null || prefersReducedMotion()) {
      element.classList.remove('day-viewer__step--dragging');
      element.style.removeProperty('translate');
      return;
    }
    element.classList.add('day-viewer__step--dragging');
    element.style.translate = `${String(dragOffset(dx, index > 0, index < steps.length - 1))}px 0`;
  };

  // Changement d'étape, animé dans le sens de la navigation. La photo de
  // l'étape d'arrivée est reprise de la mémoire si elle a déjà été déchiffrée
  // pendant cette ouverture (option B) ; sinon sa porte s'affiche (et s'ouvre
  // seule si la case est déjà vue, option A).
  const goTo = (target: number): void => {
    const direction = directionBetween(index, target);
    if (direction === null) {
      followFinger(null);
      return;
    }
    const arrival = steps[target];
    const remembered = arrival?.kind === 'photo' ? (cache.get(arrival.slot.itemId) ?? null) : null;
    startTransition(() => {
      addTransitionType(stepTransitionType(direction));
      setShown(remembered);
      setIndex(target);
    });
  };
  const swipe = useHorizontalSwipe((direction) => {
    goTo(direction === 'next' ? nextStep(steps, index) : previousStep(index));
  }, followFinger);

  // Focus perdu au changement d'étape : l'élément focalisé (porte, photo,
  // bouton « Ouvrir ») appartenait à l'étape partie, ou « Suivant » vient
  // d'être désactivé (et masqué). Le navigateur renvoie alors le focus au
  // document, parfois APRÈS le rendu (correction différée) : hors de la
  // visionneuse, les flèches n'y changeraient plus d'étape. Deux remèdes :
  // le focus est rendu à la scène une fois la transition passée, et, en
  // attendant, les flèches reçues par le document sont traitées ici.
  const stage = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const active = document.activeElement;
      if (dialog.current?.open === true && (active === null || active === document.body)) {
        stage.current?.focus({ preventScroll: true });
      }
    }, motion.durationsMs.base);
    return () => {
      window.clearTimeout(timer);
    };
  }, [index]);
  const onOrphanKey = useEffectEvent((event: globalThis.KeyboardEvent) => {
    if (event.target !== document.body || dialog.current?.open !== true || immersive) {
      return;
    }
    if (event.key === 'ArrowRight') {
      goTo(nextStep(steps, index));
    } else if (event.key === 'ArrowLeft') {
      goTo(previousStep(index));
    }
  });
  useEffect(() => {
    const listener = (event: globalThis.KeyboardEvent): void => {
      onOrphanKey(event);
    };
    document.addEventListener('keydown', listener);
    return () => {
      document.removeEventListener('keydown', listener);
    };
  }, []);
  const onKeyDown = (event: KeyboardEvent<HTMLDialogElement>): void => {
    // Les flèches déplacent le curseur dans le mot d'une réaction : elles ne
    // changent pas de photo pendant la saisie.
    if (event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement) {
      return;
    }
    if (event.key === 'ArrowRight') {
      goTo(nextStep(steps, index));
    } else if (event.key === 'ArrowLeft') {
      goTo(previousStep(index));
    }
  };

  const step = steps[index];
  const calendar = step === undefined ? undefined : calendars.get(step.calendarId);
  // Photo de l'étape courante, déchiffrée et affichée : seule à pouvoir passer
  // en plein écran.
  const shownHere = step?.kind === 'photo' && shown?.itemId === step.slot.itemId ? shown : null;
  // Item de la photo affichée : sa révision (signée, vérifiée à l'ouverture)
  // entre dans la signature d'une réaction (ADR 0036).
  const shownItem =
    shownHere !== null && calendar !== undefined ? calendar.items.get(shownHere.itemId) : undefined;

  return (
    <dialog
      ref={dialog}
      className={closing ? 'day-viewer day-viewer--closing' : 'day-viewer'}
      aria-labelledby={titleId}
      onClose={onClose}
      onCancel={(event) => {
        // Échap en plein écran : on revient à la visionneuse, sans la fermer.
        if (immersive) {
          event.preventDefault();
          leaveImmersive();
          return;
        }
        // Échap : même fondu de sortie que la croix, quand le navigateur
        // laisse retenir la fermeture ; sinon, fermeture immédiate.
        if (event.cancelable) {
          event.preventDefault();
          close();
        }
      }}
      onKeyDown={onKeyDown}
    >
      <div className="day-viewer__bar">
        <h2 id={titleId} className="day-viewer__title">
          {formatDay(day)}
        </h2>
        <button
          type="button"
          className="icon-button day-viewer__close"
          aria-label="Fermer"
          title="Fermer"
          onClick={close}
        >
          <CloseIcon />
        </button>
      </div>
      <div ref={stage} className="day-viewer__stage swipe-area" tabIndex={-1} {...swipe}>
        {/* Une View Transition par étape (clé = index) : l'étape qui part et
            celle qui arrive glissent selon le type de transition (sens) ;
            une simple mise à jour de l'étape n'anime rien. */}
        <ViewTransition
          key={index}
          enter={STEP_ENTER_CLASSES}
          exit={STEP_EXIT_CLASSES}
          update="none"
          default="none"
        >
          <div ref={stepElement} className="day-viewer__step">
            {step === undefined || calendar === undefined ? (
              <p>Aucune photo ce jour-là.</p>
            ) : step.kind === 'divider' ? (
              <section className="viewer-divider" aria-live="polite">
                <h3 className="viewer-divider__title">{calendar.label}</h3>
                <p>{step.photoCount > 1 ? `${String(step.photoCount)} photos` : '1 photo'}</p>
                {calendar.blocked ? (
                  <p className="auth-form__message auth-form__message--error">
                    {BLOCKED_SENDER_KEY}
                  </p>
                ) : null}
                <div className="viewer-divider__actions">
                  <button
                    type="button"
                    onClick={() => {
                      goTo(nextStep(steps, index));
                    }}
                  >
                    Ouvrir
                  </button>
                  <button
                    type="button"
                    className="button-secondary"
                    onClick={() => {
                      const next = skipCalendar(steps, index);
                      if (next === null) {
                        close();
                      } else {
                        goTo(next);
                      }
                    }}
                  >
                    Passer
                  </button>
                </div>
              </section>
            ) : (
              <section className="viewer-photo">
                <p className="viewer-photo__context" aria-live="polite">
                  {calendar.label} — photo {step.position} sur {step.photoCount}
                </p>
                {/* Alerte « clé changée » sur chaque photo du calendrier : il n'y a
                pas toujours d'intercalaire pour la porter (un seul calendrier
                ce jour-là), et on peut arriver sur la photo sans le lire. */}
                {calendar.blocked ? (
                  <p className="auth-form__message auth-form__message--error">
                    {BLOCKED_SENDER_KEY}
                  </p>
                ) : null}
                {shownHere?.mediaType === 'video' ? (
                  // Vidéo (ADR 0037) : lecteur natif, avec son propre plein écran ;
                  // choisi d'après le type SIGNÉ, vérifié à l'ouverture (N7).
                  <ViewTransition
                    name={mediaFrameName(step.slot.itemId)}
                    share={MEDIA_SHARE_CLASSES}
                    enter="none"
                    exit="none"
                    update="none"
                    default="none"
                  >
                    <figure className="polaroid polaroid--video">
                      <VideoPlayer
                        key={shownHere.url}
                        url={shownHere.url}
                        label={`Vidéo du ${formatRevealLocal(step.slot.revealLocal)}`}
                      />
                      <figcaption>{formatRevealLocal(step.slot.revealLocal)}</figcaption>
                    </figure>
                  </ViewTransition>
                ) : shownHere !== null ? (
                  // Même nom que la porte de la case : à l'apparition de la photo,
                  // le cadre de la porte devient ce Polaroid (ADR 0042).
                  <ViewTransition
                    name={mediaFrameName(step.slot.itemId)}
                    share={MEDIA_SHARE_CLASSES}
                    enter="none"
                    exit="none"
                    update="none"
                    default="none"
                  >
                    <figure className="polaroid">
                      <button
                        ref={expandButton}
                        type="button"
                        className="polaroid__expand"
                        aria-label="Voir la photo en plein écran"
                        title="Voir en plein écran"
                        onClick={() => {
                          setImmersive(true);
                        }}
                      >
                        {/* Dimensions de l'image décodée : sa place est réservée,
                            la mise en page ne saute pas (ADR 0042). */}
                        {/* URL blob: d'une image déchiffrée en mémoire : next/image ne s'applique pas. */}
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img
                          src={shownHere.url}
                          alt={`Photo du ${formatRevealLocal(step.slot.revealLocal)}`}
                          width={shownHere.size?.width}
                          height={shownHere.size?.height}
                        />
                        <span className="polaroid__expand-icon" aria-hidden="true">
                          <ExpandIcon />
                        </span>
                      </button>
                      <figcaption>{formatRevealLocal(step.slot.revealLocal)}</figcaption>
                    </figure>
                  </ViewTransition>
                ) : (
                  <ViewTransition
                    name={mediaFrameName(step.slot.itemId)}
                    share={MEDIA_SHARE_CLASSES}
                    enter="none"
                    exit="none"
                    update="none"
                    default="none"
                  >
                    <div className="viewer-photo__door advent-grid__cell">
                      <SlotDoor
                        key={step.slot.itemId}
                        userId={userId}
                        slot={step.slot}
                        item={
                          step.slot.isOpen ? (calendar.items.get(step.slot.itemId) ?? null) : null
                        }
                        signingKey={calendar.signingKey}
                        seen={seen}
                        takeThumbnailSlot={thumbnails.take}
                        releaseThumbnailSlot={thumbnails.release}
                        autoOpen
                        onShow={(url, mediaType, size) => {
                          // Gardée en mémoire (option B), qui révoquera l'URL ; puis
                          // affichée en transformant la porte en Polaroid.
                          const media: CachedMedia = {
                            itemId: step.slot.itemId,
                            url,
                            mediaType,
                            size,
                          };
                          cache.put(media);
                          startTransition(() => {
                            addTransitionType(MEDIA_SHOWN_TRANSITION);
                            setShown(media);
                          });
                        }}
                      />
                    </div>
                  </ViewTransition>
                )}
                {step.slot.isOpen ? null : (
                  <p className="viewer-photo__hint">
                    S’ouvre le {formatRevealLocal(step.slot.revealLocal)} (heure de chez vous).
                  </p>
                )}
                {/* Réaction (ADR 0036) : seulement sous une photo déchiffrée et
                affichée, pour un expéditeur dont la clé est crue. */}
                {shownHere !== null &&
                calendar.encryptionKey !== null &&
                !calendar.blocked &&
                shownItem !== undefined ? (
                  <ReactionBar
                    key={step.slot.itemId}
                    userId={userId}
                    itemId={step.slot.itemId}
                    itemRevision={shownItem.revision}
                    senderId={calendar.ownerId}
                    senderEncryptionKey={calendar.encryptionKey}
                  />
                ) : null}
              </section>
            )}
          </div>
        </ViewTransition>
      </div>
      <div className="day-viewer__nav">
        <button
          type="button"
          className="icon-button"
          aria-label="Précédent"
          title="Précédent"
          disabled={index === 0}
          onClick={() => {
            goTo(previousStep(index));
          }}
        >
          <ChevronLeftIcon />
        </button>
        <ViewerProgress index={index} count={steps.length} />
        <button
          type="button"
          className="icon-button"
          aria-label="Suivant"
          title="Suivant"
          disabled={index >= steps.length - 1}
          onClick={() => {
            goTo(nextStep(steps, index));
          }}
        >
          <ChevronRightIcon />
        </button>
      </div>
      {immersive &&
      shownHere !== null &&
      shownHere.mediaType !== 'video' &&
      step?.kind === 'photo' ? (
        <PhotoZoom
          key={shownHere.url}
          url={shownHere.url}
          alt={`Photo du ${formatRevealLocal(step.slot.revealLocal)}`}
          onClose={leaveImmersive}
          onSwipe={(direction) => {
            goTo(direction === 'next' ? nextStep(steps, index) : previousStep(index));
          }}
        />
      ) : null}
    </dialog>
  );
}

/** Au-delà de ce nombre d'étapes, la progression s'écrit « 3 / 14 ». */
const MAX_DOTS = 12;

/** Propriétés de la progression. */
interface ViewerProgressProps {
  /** Étape affichée, à partir de 0. */
  readonly index: number;
  /** Nombre d'étapes. */
  readonly count: number;
}

/**
 * Progression dans la séquence : des points (étape courante en clair), ou
 * « 3 / 14 » quand il y en a trop. Le texte reste lu par les lecteurs d'écran.
 *
 * @param props - Étape courante et nombre d'étapes.
 * @returns La progression.
 */
function ViewerProgress({ index, count }: ViewerProgressProps): ReactNode {
  const position = String(Math.min(index + 1, count));
  if (count > MAX_DOTS || count <= 1) {
    return (
      <span className="day-viewer__progress">
        {count <= 1 ? null : `${position} / ${String(count)}`}
      </span>
    );
  }
  return (
    <span className="day-viewer__progress">
      <span className="sr-only">
        Étape {position} sur {String(count)}
      </span>
      <ol className="viewer-dots" aria-hidden="true">
        {Array.from({ length: count }, (_, step) => (
          <li key={step} aria-current={step === index ? 'step' : undefined} />
        ))}
      </ol>
    </span>
  );
}
