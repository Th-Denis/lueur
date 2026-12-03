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
 *   `blob:` révoquée dès qu'on change d'étape ou qu'on ferme.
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
 */
import type { MediaType } from '@lueur/core';
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

import { ReactionBar } from '../../../../reactions/interface/components/reaction-bar';

import type { OpenableItem } from '../../media-opening';
import type { SeenItems } from '../../seen-items';
import { formatRevealLocal } from '../reveal-local-format';
import { formatDay, type DayKey } from '../month-grid/month-calendar';
import { useHorizontalSwipe } from '../month-grid/use-horizontal-swipe';
import { SlotDoor, useRevokedOnChange, type ThumbnailBudget } from '../slot-door';
import { ChevronLeftIcon, ChevronRightIcon, CloseIcon, ExpandIcon } from '../../../../../ui/icons';
import { PhotoZoom } from '../photo-zoom/photo-zoom';
import { VideoPlayer } from '../video-player';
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
}

/** Photo affichée en grand. */
interface ShownPhoto {
  /** Item de la photo : elle n'est montrée que sur l'étape de sa case. */
  readonly itemId: string;
  /** URL `blob:` de l'image ou de la vidéo déchiffrée, révoquée au changement d'étape. */
  readonly url: string;
  /** Type signé de l'item déchiffré : image ou lecteur vidéo (ADR 0037). */
  readonly mediaType: MediaType;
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
}: DayViewerProps): ReactNode {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [index, setIndex] = useState(0);
  const [shown, setShown] = useState<ShownPhoto | null>(null);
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
  useRevokedOnChange(shown?.url ?? null);

  // Ouverture en modale (focus piégé, fond inerte, Échap natif) au montage ;
  // fermeture au démontage.
  useEffect(() => {
    const element = dialog.current;
    if (element !== null && !element.open) {
      element.showModal();
    }
    return () => {
      if (element?.open === true) {
        element.close();
      }
    };
  }, []);

  const close = (): void => {
    dialog.current?.close();
  };
  // Chaque changement d'étape retire la photo affichée : son URL est révoquée.
  const goTo = (target: number): void => {
    setShown(null);
    setIndex(target);
  };
  const swipe = useHorizontalSwipe((direction) => {
    goTo(direction === 'next' ? nextStep(steps, index) : previousStep(index));
  });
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
      className="day-viewer"
      aria-labelledby={titleId}
      onClose={onClose}
      onCancel={(event) => {
        // Échap en plein écran : on revient à la visionneuse, sans la fermer.
        if (immersive) {
          event.preventDefault();
          leaveImmersive();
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
      <div className="day-viewer__stage swipe-area" {...swipe}>
        {step === undefined || calendar === undefined ? (
          <p>Aucune photo ce jour-là.</p>
        ) : step.kind === 'divider' ? (
          <section className="viewer-divider" aria-live="polite">
            <h3 className="viewer-divider__title">{calendar.label}</h3>
            <p>{step.photoCount > 1 ? `${String(step.photoCount)} photos` : '1 photo'}</p>
            {calendar.blocked ? (
              <p className="auth-form__message auth-form__message--error">{BLOCKED_SENDER_KEY}</p>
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
              <p className="auth-form__message auth-form__message--error">{BLOCKED_SENDER_KEY}</p>
            ) : null}
            {shownHere?.mediaType === 'video' ? (
              // Vidéo (ADR 0037) : lecteur natif, avec son propre plein écran ;
              // choisi d'après le type SIGNÉ, vérifié à l'ouverture (N7).
              <figure className="polaroid polaroid--video">
                <VideoPlayer
                  key={shownHere.url}
                  url={shownHere.url}
                  label={`Vidéo du ${formatRevealLocal(step.slot.revealLocal)}`}
                />
                <figcaption>{formatRevealLocal(step.slot.revealLocal)}</figcaption>
              </figure>
            ) : shownHere !== null ? (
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
                  {/* URL blob: d'une image déchiffrée en mémoire : next/image ne s'applique pas. */}
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={shownHere.url}
                    alt={`Photo du ${formatRevealLocal(step.slot.revealLocal)}`}
                  />
                  <span className="polaroid__expand-icon" aria-hidden="true">
                    <ExpandIcon />
                  </span>
                </button>
                <figcaption>{formatRevealLocal(step.slot.revealLocal)}</figcaption>
              </figure>
            ) : (
              <div className="viewer-photo__door advent-grid__cell">
                <SlotDoor
                  key={step.slot.itemId}
                  userId={userId}
                  slot={step.slot}
                  item={step.slot.isOpen ? (calendar.items.get(step.slot.itemId) ?? null) : null}
                  signingKey={calendar.signingKey}
                  seen={seen}
                  takeThumbnailSlot={thumbnails.take}
                  releaseThumbnailSlot={thumbnails.release}
                  onShow={(url, mediaType) => {
                    setShown({ itemId: step.slot.itemId, url, mediaType });
                  }}
                />
              </div>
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
