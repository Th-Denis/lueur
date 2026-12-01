'use client';

/**
 * Visionneuse d'un jour (ADR 0026, D2) : fenêtre modale plein écran
 * (`<dialog>`), avec pour chaque calendrier du jour une carte intercalaire
 * « {titre} · {pseudo} — N photos » (« Ouvrir », « Passer »), puis ses
 * photos une à une.
 *
 * - Navigation : balayage horizontal au doigt, boutons « Précédent » et
 *   « Suivant », flèches gauche et droite du clavier ; « Fermer » et Échap
 *   reviennent à la grille (le focus est rendu à la case par l'appelant).
 * - Photo fermée : porte avec cadenas et « s'ouvre le … », sans AUCUN appel
 *   au serveur (ADR 0019, D3).
 * - Photo ouverte : exactement le parcours de 7a, par `SlotDoor` (téléchargement
 *   par la route de révélation, vérification de la signature du
 *   PROPRIÉTAIRE, déchiffrement local, animation la première fois, mémoire
 *   « déjà vue », plafond des miniatures). La photo montrée est une URL
 *   `blob:` révoquée dès qu'on change d'étape ou qu'on ferme.
 */
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

import type { OpenableItem } from '../../media-opening';
import type { SeenItems } from '../../seen-items';
import { formatRevealLocal } from '../reveal-local-format';
import { formatDay, type DayKey } from '../month-grid/month-calendar';
import { useHorizontalSwipe } from '../month-grid/use-horizontal-swipe';
import { SlotDoor, useRevokedOnChange, type ThumbnailBudget } from '../slot-door';
import { nextStep, previousStep, skipCalendar, type ViewerStep } from './viewer-sequence';

/** Calendrier tel que la visionneuse en a besoin. */
export interface ViewerCalendar {
  /** Nom affiché (titre isolé et pseudo). */
  readonly label: ReactNode;
  /**
   * Clé de signature du propriétaire retenue par le contrôle local, ou
   * `null` (clé changée, illisible, ou contrôle en cours) : rien ne s'ouvre.
   */
  readonly signingKey: Uint8Array | null;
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
  /** URL `blob:` de l'image déchiffrée, révoquée au changement d'étape. */
  readonly url: string;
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
    if (event.key === 'ArrowRight') {
      goTo(nextStep(steps, index));
    } else if (event.key === 'ArrowLeft') {
      goTo(previousStep(index));
    }
  };

  const step = steps[index];
  const calendar = step === undefined ? undefined : calendars.get(step.calendarId);

  return (
    <dialog
      ref={dialog}
      className="day-viewer"
      aria-labelledby={titleId}
      onClose={onClose}
      onKeyDown={onKeyDown}
    >
      <div className="day-viewer__bar">
        <h2 id={titleId} className="day-viewer__title">
          {formatDay(day)}
        </h2>
        <button type="button" className="day-viewer__close" onClick={close}>
          Fermer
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
              <p className="auth-form__message auth-form__message--error">
                La clé de l’expéditeur a changé : rien ne peut être ouvert tant que vous ne l’avez
                pas vérifiée de nouveau en personne.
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
            {shown?.itemId === step.slot.itemId ? (
              <figure className="polaroid">
                {/* URL blob: d'une image déchiffrée en mémoire : next/image ne s'applique pas. */}
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={shown.url} alt={`Photo du ${formatRevealLocal(step.slot.revealLocal)}`} />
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
                  onShow={(url) => {
                    setShown({ itemId: step.slot.itemId, url });
                  }}
                />
              </div>
            )}
            {step.slot.isOpen ? null : (
              <p className="viewer-photo__hint">
                S’ouvre le {formatRevealLocal(step.slot.revealLocal)} (heure de chez vous).
              </p>
            )}
          </section>
        )}
      </div>
      <div className="day-viewer__nav">
        <button
          type="button"
          className="button-secondary"
          disabled={index === 0}
          onClick={() => {
            goTo(previousStep(index));
          }}
        >
          Précédent
        </button>
        <span className="day-viewer__progress">
          {String(Math.min(index + 1, steps.length))} / {String(steps.length)}
        </span>
        <button
          type="button"
          className="button-secondary"
          disabled={index >= steps.length - 1}
          onClick={() => {
            goTo(nextStep(steps, index));
          }}
        >
          Suivant
        </button>
      </div>
    </dialog>
  );
}
