'use client';

/**
 * Édition d'un jour par le propriétaire (ADR 0026, Conséquences et D4) :
 * fenêtre modale (`<dialog>`), en feuille du bas avec poignée sur téléphone,
 * en panneau centré sur tablette, et en panneau latéral à droite sur PC
 * (≥ 1024 px, ADR 0028, D4) ; la disposition est choisie par la CSS seule.
 *
 * - En-tête : la date ; la croix « Fermer » et Échap reviennent à la grille (le focus
 *   est rendu à la case par l'appelant). Pendant un envoi, la fenêtre reste
 *   ouverte : la progression ne doit pas disparaître en silence.
 * - Photos du jour : miniature (déchiffrée dans le navigateur, chargée à
 *   l'ouverture de la fenêtre, c'est-à-dire au tap), heure, état (« prête »,
 *   « envoi inachevé », « figée ») ; pour une photo non figée,
 *   « Remplacer » (photo prête) et la corbeille « Retirer » (en deux temps :
 *   la corbeille, puis « Retirer définitivement ») ; pour une photo prête,
 *   « Aperçu ». Une photo figée porte un cadenas, expliqué une seule fois
 *   au-dessus de la liste (ADR 0028, D5).
 * - Sous chaque photo, les réactions reçues (pseudo, emoji, mot), déjà
 *   vérifiées et ouvertes dans le navigateur (`ReactionList`, ADR 0036, D4).
 *   Remplacer une photo efface ses réactions (côté base).
 * - « Ajouter des photos » : sélection multiple limitée à la place restante
 *   (5 − photos déjà là) ; au-delà, refus de toute la sélection avec un
 *   message clair, sans rien envoyer. Une heure d'ouverture choisie une fois
 *   pour toute la sélection (minuit par défaut).
 * - Avant l'envoi (ajout comme remplacement, ADR 0033, D2), les photos
 *   choisies sont listées avec leur vignette (`PendingPhotoThumb`) :
 *   « Retoucher » ouvre l'éditeur (`PhotoEditor` : recadrage, rotation,
 *   filtre), la corbeille écarte une photo de la sélection (ajout
 *   seulement : un remplacement n'a qu'une photo). Rien ne part avant
 *   « Envoyer » (ou « Remplacer la photo »). Les photos sont ensuite
 *   préparées avec leurs retouches, scellées et envoyées l'une après l'autre
 *   (`sendInOrder`), avec la progression ; la première erreur arrête l'envoi
 *   et le bilan dit lesquelles sont passées. Jour plein : bouton désactivé,
 *   « 5 photos au plus par jour ».
 * - Vidéos courtes (ADR 0037, D4) : le même sélecteur propose MP4 et MOV
 *   (`ACCEPTED_TYPES`), le type réel est reconnu à l'envoi. Une vidéo de la
 *   sélection porte la mention « Vidéo » au lieu de « Retoucher » (jamais
 *   réencodée, donc pas de retouche) ; dans la liste du jour, son état se lit
 *   « vidéo, prête » et l'aperçu est un lecteur. Les vidéos comptent dans la
 *   même limite de 5 par jour.
 * - L'éditeur est une seconde `<dialog>`, rendue DANS celle du jour : ses
 *   événements `close` et `cancel` ne doivent pas remonter jusqu'ici (voir
 *   `PhotoEditor`).
 *
 * Gel : une photo figée (ouverte pour au moins un destinataire, lu par la
 * base) ne propose plus ni remplacement ni retrait. C'est un confort
 * d'affichage : la base refuse de toute façon (55000) et le message
 * correspondant reste affiché si la vue est périmée.
 */
import { isIdentityEdit, NO_EDITS, type PhotoEdits } from '@lueur/core';
import { useEffect, useId, useRef, useState, type ReactNode, type SyntheticEvent } from 'react';

import type { OwnedItem } from '../../../application/item-ports';
import { deleteItemAction, type ItemActionResult } from '../../item-actions';
import { formatRevealLocal } from '../reveal-local-format';
import { GENERIC_ERROR, PHOTO_REJECTION_MESSAGES } from '../messages';
import { formatDay, type DayKey } from '../month-grid/month-calendar';
import { OwnerPreview } from '../owner-preview';
import { sharedItemRevisionMemory } from '../owner-keys';
import {
  checkSelection,
  DEFAULT_REVEAL_TIME,
  describeInterruption,
  formatProgress,
  MAX_PHOTOS_PER_DAY,
  revealLocalOf,
  sendInOrder,
  type SequenceReport,
} from './owner-days';
import {
  photoErrorMessage,
  photoOutcomeMessage,
  sendPhoto,
  type PhotoOutcome,
  type PhotoSendingContext,
} from './photo-sending';
import { CameraCapture, cameraLikelyAvailable } from '../camera/camera-capture';
import { PendingPhotoThumb } from './pending-photo-thumb';
import { looksLikeVideo } from '../video-processing';
import { PhotoEditor } from './photo-editor';
import type { OwnerThumbnails } from './use-owner-thumbnails';
import { CloseIcon, EyeIcon, TrashIcon } from '../../../../../ui/icons';
import { ReactionList } from '../../../../reactions/interface/components/reaction-list';
import type { OpenedReaction } from '../../../../reactions/interface/owner-reactions';

/** Aucune réaction : valeur stable. */
const NO_REACTIONS: readonly OpenedReaction[] = [];

/** Photo choisie, pas encore envoyée, avec ses retouches. */
interface PendingEntry {
  readonly file: File;
  readonly edits: PhotoEdits;
}

/** Sélection montrée avant l'envoi : nouvelles photos, ou remplacement. */
type PendingSelection =
  | { readonly kind: 'add'; readonly entries: readonly PendingEntry[] }
  | {
      readonly kind: 'replace';
      readonly item: OwnedItem;
      readonly entries: readonly PendingEntry[];
    };

/**
 * Types proposés par le sélecteur de fichier : photos JPEG, PNG, HEIC et
 * vidéos MP4, MOV (ADR 0037). Simple filtre de confort : le contrôle réel,
 * à la signature binaire, a lieu à l'envoi. Les extensions doublent les
 * types MIME parce que certains navigateurs n'annoncent ni HEIC ni MOV.
 */
export const ACCEPTED_TYPES =
  'image/jpeg,image/png,image/heic,image/heif,.heic,.heif,video/mp4,video/quicktime,video/x-m4v,.mp4,.mov,.m4v';

/**
 * Plancher de révision posé sur un item retiré : la plus grande révision
 * possible en base (`integer` Postgres, 2^31 − 1). `extendItemGrant` refuse
 * alors toute révision servie (`STALE_REVISION`, relecture 5c-2, N3).
 */
const RETIRED_ITEM_REVISION = 2_147_483_647;

/** Message d'une date d'ouverture refusée (même texte que `revealLocalSchema`). */
const INVALID_REVEAL = 'Choisissez une date et une heure d’ouverture valides.';

/** Message d'un jour plein (bouton désactivé). */
export const DAY_FULL_HINT = `${String(MAX_PHOTOS_PER_DAY)} photos au plus par jour`;

/** Propriétés de l'édition d'un jour. */
export interface DayEditorProps {
  /** Jour édité. */
  readonly day: DayKey;
  /** Photos de ce jour, par heure d'ouverture. */
  readonly items: readonly OwnedItem[];
  /** Compte, calendrier et destinataires à qui sceller. */
  readonly sending: Omit<PhotoSendingContext, 'onStep'>;
  /** Une autre opération de la page est en cours, ou les clés manquent. */
  readonly disabled: boolean;
  /** Miniatures de la page. */
  readonly thumbnails: OwnerThumbnails;
  /** Réactions ouvertes, par photo (ADR 0036). */
  readonly reactions?: ReadonlyMap<string, readonly OpenedReaction[]>;
  /** Une photo a été ajoutée, remplacée ou retirée : relire la page. */
  readonly onChanged: () => void;
  /** Fermeture (bouton ou Échap). */
  readonly onClose: () => void;
}

/** État d'un fichier de la sélection en cours d'envoi. */
type QueueState = 'waiting' | 'sending' | 'sent' | 'failed' | 'skipped';

/** Libellé de l'état d'un fichier de la sélection. */
const QUEUE_LABELS: Record<QueueState, string> = {
  waiting: 'en attente',
  sending: 'en cours d’envoi',
  sent: 'envoyée',
  failed: 'échec',
  skipped: 'non tentée',
};

/** Fichier de la sélection, avec son état. */
interface QueueEntry {
  readonly name: string;
  readonly state: QueueState;
}

/**
 * Nom d'une photo dans les noms accessibles : sa date et son heure, et sa
 * place quand le jour en a plusieurs (deux photos peuvent avoir la même
 * heure : minuit par défaut).
 *
 * @param item - Photo.
 * @param position - Place dans le jour (à partir de 1).
 * @param total - Photos du jour.
 * @returns « photo du 24 décembre 2026 à 08:00 » ou « photo 2 sur 3 du … ».
 */
function photoNameOf(item: OwnedItem, position: number, total: number): string {
  const when = formatRevealLocal(item.revealLocal);
  return total > 1
    ? `photo ${String(position)} sur ${String(total)} du ${when}`
    : `photo du ${when}`;
}

/**
 * Fenêtre d'édition d'un jour.
 *
 * @param props - Voir `DayEditorProps`.
 * @returns La fenêtre modale.
 * @example
 * ```tsx
 * <DayEditor day="2026-12-24" items={items} sending={context} disabled={false}
 *   thumbnails={thumbnails} onChanged={refresh} onClose={close} />
 * ```
 */
export function DayEditor({
  day,
  items,
  sending,
  disabled,
  thumbnails,
  reactions,
  onChanged,
  onClose,
}: DayEditorProps): ReactNode {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const timeId = useId();
  const timeHintId = useId();
  const addId = useId();
  const addHintId = useId();
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  const [queue, setQueue] = useState<readonly QueueEntry[]>([]);
  // Photos choisies, pas encore envoyées : ajout, ou remplacement d'un item.
  const [pending, setPending] = useState<PendingSelection | null>(null);
  // Photo de la sélection ouverte dans l'éditeur (position), ou aucune.
  const [editing, setEditing] = useState<number | null>(null);
  // Appareil photo de Lueur (ADR 0035) : proposé si le navigateur le permet
  // (lu après le montage : le rendu serveur ne connaît pas la caméra).
  const [cameraAvailable, setCameraAvailable] = useState(false);
  const [cameraOpen, setCameraOpen] = useState(false);
  useEffect(() => {
    // Lecture d'une capacité du navigateur, une seule fois après le montage.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setCameraAvailable(cameraLikelyAvailable());
  }, []);
  // Heure choisie une fois pour toute la sélection ; gardée d'une sélection
  // à l'autre tant que la fenêtre est ouverte (comme l'ancien formulaire).
  const [time, setTime] = useState(DEFAULT_REVEAL_TIME);
  const busy = disabled || progress !== null;
  const allowed = Math.max(0, MAX_PHOTOS_PER_DAY - items.length);
  const full = allowed === 0;
  const dayLabel = formatDay(day);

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

  /**
   * Échap pendant un envoi : la fenêtre reste ouverte (la progression et le
   * bilan ne doivent pas disparaître).
   *
   * @param event - Événement `cancel` du dialogue.
   */
  const onCancel = (event: SyntheticEvent<HTMLDialogElement>): void => {
    if (progress !== null) {
      event.preventDefault();
    }
  };

  /**
   * Exécute une opération sur une photo (remplacement, retrait) et traduit
   * son issue en message.
   *
   * @param operation - Opération.
   */
  const runOne = async (operation: () => Promise<PhotoOutcome>): Promise<void> => {
    setError(null);
    setQueue([]);
    setProgress('…');
    try {
      const outcome = await operation();
      if (outcome !== 'blocked' && outcome !== 'upload_failed' && outcome.status === 'ok') {
        onChanged();
      } else {
        setError(photoOutcomeMessage(outcome));
      }
    } catch (caught) {
      setError(photoErrorMessage(caught));
    }
    setProgress(null);
  };

  /**
   * Contrôle une sélection de photos pour ce jour, puis la montre avant
   * l'envoi (retouches possibles).
   *
   * @param files - Fichiers choisis.
   */
  const choosePhotos = (files: readonly File[]): void => {
    setError(null);
    setQueue([]);
    const check = checkSelection(items.length, files.length);
    if (check.status === 'empty') {
      setError(PHOTO_REJECTION_MESSAGES.unsupported);
      return;
    }
    if (check.status === 'too_many') {
      setError(
        check.allowed === 0
          ? `Ce jour a déjà ${String(MAX_PHOTOS_PER_DAY)} photos : retirez-en une pour en ajouter une autre.`
          : `Vous avez choisi ${String(files.length)} photos, mais ce jour ne peut plus en recevoir que ${String(check.allowed)} (${DAY_FULL_HINT}). Choisissez-en moins.`,
      );
      return;
    }
    setPending({
      kind: 'add',
      entries: files.map((file) => ({ file, edits: NO_EDITS })),
    });
  };

  /**
   * Ajoute une photo prise avec l'appareil de Lueur à la sélection en cours
   * (ou en commence une), avec le même contrôle de place que le sélecteur.
   *
   * @param file - Photo prise.
   */
  const addCapturedPhoto = (file: File): void => {
    setCameraOpen(false);
    if (pending?.kind !== 'add') {
      choosePhotos([file]);
      return;
    }
    const check = checkSelection(items.length, pending.entries.length + 1);
    if (check.status !== 'ok') {
      setError(
        `Ce jour ne peut plus recevoir qu’une sélection de ${String(allowed)} ${allowed > 1 ? 'photos' : 'photo'} (${DAY_FULL_HINT}).`,
      );
      return;
    }
    setError(null);
    setPending({ ...pending, entries: [...pending.entries, { file, edits: NO_EDITS }] });
  };

  /**
   * Envoie la sélection, l'une après l'autre, avec les retouches choisies.
   *
   * @param entries - Photos choisies et leurs retouches.
   */
  const addPhotos = async (entries: readonly PendingEntry[]): Promise<void> => {
    setError(null);
    setQueue([]);
    const revealLocal = revealLocalOf(day, time);
    if (revealLocal === null) {
      setError(INVALID_REVEAL);
      return;
    }
    setPending(null);
    const files = entries.map((entry) => entry.file);
    const total = files.length;
    const setEntry = (index: number, state: QueueState): void => {
      setQueue((previous) =>
        previous.map((entry, position) => (position === index ? { ...entry, state } : entry)),
      );
    };
    setQueue(files.map((file) => ({ name: file.name, state: 'waiting' })));
    setProgress(`Envoi de la photo 1 sur ${String(total)}…`);
    const report: SequenceReport<File, PhotoOutcome> = await sendInOrder(
      files,
      (file, index) => {
        setEntry(index, 'sending');
        // « 2 sur 4 envoyées ; envoi de la photo 3… » : ce qui est fait, puis
        // ce qui est en cours.
        setProgress(
          index === 0
            ? `Envoi de la photo 1 sur ${String(total)}…`
            : `${formatProgress(index, total)} ; envoi de la photo ${String(index + 1)}…`,
        );
        return sendPhoto(
          sending,
          file,
          { kind: 'create', revealLocal },
          entries[index]?.edits ?? NO_EDITS,
        );
      },
      (outcome) => outcome !== 'blocked' && outcome !== 'upload_failed' && outcome.status === 'ok',
      (count) => {
        setEntry(count - 1, 'sent');
        setProgress(`${formatProgress(count, total)}.`);
        // Chaque photo confirmée apparaît aussitôt dans la grille et la liste.
        onChanged();
      },
    );
    if (report.failure === null) {
      setProgress(null);
      setQueue([]);
      return;
    }
    const failedIndex = report.sent.length;
    setQueue((previous) =>
      previous.map((entry, position) =>
        position === failedIndex
          ? { ...entry, state: 'failed' }
          : position > failedIndex
            ? { ...entry, state: 'skipped' }
            : entry,
      ),
    );
    const { cause } = report.failure;
    const reason =
      cause.kind === 'thrown'
        ? photoErrorMessage(cause.error)
        : cause.result === 'blocked' ||
            cause.result === 'upload_failed' ||
            cause.result.status !== 'ok'
          ? photoOutcomeMessage(cause.result)
          : GENERIC_ERROR;
    setError(describeInterruption(report, reason));
    setProgress(null);
    if (report.sent.length > 0) {
      onChanged();
    }
  };

  return (
    <dialog
      ref={dialog}
      className="day-editor"
      aria-labelledby={titleId}
      onClose={onClose}
      onCancel={onCancel}
    >
      <div className="day-editor__bar">
        <h2 id={titleId} className="day-editor__title">
          {dayLabel}
        </h2>
        <button
          type="button"
          className="icon-button day-editor__close"
          aria-label="Fermer"
          title="Fermer"
          disabled={progress !== null}
          onClick={() => {
            dialog.current?.close();
          }}
        >
          <CloseIcon />
        </button>
      </div>
      <div className="day-editor__body">
        {error === null ? null : (
          <p className="auth-form__message auth-form__message--error" role="alert">
            {error}
          </p>
        )}
        {progress === null ? null : (
          <p className="auth-form__hint" role="status">
            {progress}
          </p>
        )}
        {queue.length === 0 ? null : (
          <ol className="day-editor__queue" aria-label="Photos sélectionnées">
            {queue.map((entry, index) => (
              <li key={`${String(index)}-${entry.name}`}>
                <span className="day-editor__file">{entry.name}</span>{' '}
                <span className="contact-list__status">({QUEUE_LABELS[entry.state]})</span>
              </li>
            ))}
          </ol>
        )}

        {pending === null ? null : (
          <section className="day-editor__pending" aria-labelledby={`${addId}-pending`}>
            <h3 id={`${addId}-pending`} className="day-editor__subtitle">
              {pending.kind === 'add' ? 'Avant l’envoi' : 'Photo de remplacement'}
            </h3>
            <p className="auth-form__hint">
              Recadrez, pivotez ou appliquez un filtre si besoin : les retouches sont faites sur cet
              appareil, avant le chiffrement.
            </p>
            <ul className="pending-photos">
              {pending.entries.map((entry, index) => (
                <li key={`${String(index)}-${entry.file.name}`} className="pending-photos__item">
                  <PendingPhotoThumb file={entry.file} edits={entry.edits} />
                  <span className="pending-photos__name">
                    {entry.file.name}
                    {isIdentityEdit(entry.edits) ? null : (
                      <span className="contact-list__status"> (retouchée)</span>
                    )}
                  </span>
                  {/* Une vidéo n'est jamais réencodée (ADR 0037) : pas de retouche. */}
                  {looksLikeVideo(entry.file) ? (
                    <span className="contact-list__status">Vidéo</span>
                  ) : (
                    <button
                      type="button"
                      className="button-secondary"
                      aria-label={`Retoucher ${entry.file.name}`}
                      disabled={busy}
                      onClick={() => {
                        setEditing(index);
                      }}
                    >
                      Retoucher
                    </button>
                  )}
                  {pending.kind === 'add' ? (
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`Retirer ${entry.file.name} de la sélection`}
                      title="Retirer de la sélection"
                      disabled={busy}
                      onClick={() => {
                        const entries = pending.entries.filter((_, position) => position !== index);
                        setPending(entries.length === 0 ? null : { ...pending, entries });
                      }}
                    >
                      <TrashIcon />
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
            <div className="pending-photos__actions">
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  if (pending.kind === 'add') {
                    void addPhotos(pending.entries);
                    return;
                  }
                  const [entry] = pending.entries;
                  const { item } = pending;
                  setPending(null);
                  if (entry !== undefined) {
                    void runOne(() =>
                      sendPhoto(sending, entry.file, { kind: 'replace', item }, entry.edits),
                    );
                  }
                }}
              >
                {pending.kind === 'replace'
                  ? 'Remplacer la photo'
                  : pending.entries.length > 1
                    ? `Envoyer les ${String(pending.entries.length)} photos`
                    : 'Envoyer la photo'}
              </button>
              <button
                type="button"
                className="button-secondary"
                disabled={busy}
                onClick={() => {
                  setPending(null);
                }}
              >
                Annuler
              </button>
            </div>
          </section>
        )}
        {pending !== null && editing !== null && pending.entries[editing] !== undefined ? (
          <PhotoEditor
            file={pending.entries[editing].file}
            initial={pending.entries[editing].edits}
            onCancel={() => {
              setEditing(null);
            }}
            onDone={(edits) => {
              setPending({
                ...pending,
                entries: pending.entries.map((entry, position) =>
                  position === editing ? { ...entry, edits } : entry,
                ),
              });
              setEditing(null);
            }}
          />
        ) : null}

        {items.some((item) => item.frozen) ? (
          <p className="auth-form__hint">
            <EyeIcon /> Les photos marquées d’un œil sont déjà ouvertes chez un destinataire : elles
            ne peuvent plus être remplacées ni retirées.
          </p>
        ) : null}
        {items.length === 0 ? (
          <p>Aucune photo ce jour-là.</p>
        ) : (
          <ul className="item-list day-editor__list" aria-label={`Photos du ${dayLabel}`}>
            {items.map((item, index) => (
              <DayPhotoRow
                key={item.id}
                item={item}
                photoName={photoNameOf(item, index + 1, items.length)}
                ownerId={sending.ownerId}
                calendarId={sending.calendarId}
                thumbnails={thumbnails}
                reactions={reactions?.get(item.id) ?? NO_REACTIONS}
                disabled={busy}
                onReplace={(file) => {
                  setError(null);
                  setPending({ kind: 'replace', item, entries: [{ file, edits: NO_EDITS }] });
                  return Promise.resolve();
                }}
                onDelete={() =>
                  runOne(async (): Promise<ItemActionResult> => {
                    const result = await deleteItemAction({ itemId: item.id });
                    if (result.status === 'ok') {
                      // Plancher au maximum : un serveur qui resservirait cet
                      // item retiré ne pourrait plus le faire repartager depuis
                      // cet appareil (relecture 5c-2, N3).
                      sharedItemRevisionMemory().remember(
                        sending.ownerId,
                        item.id,
                        RETIRED_ITEM_REVISION,
                      );
                    }
                    return result;
                  })
                }
              />
            ))}
          </ul>
        )}

        <section className="day-editor__add" aria-labelledby={`${addId}-heading`}>
          <h3 id={`${addId}-heading`} className="day-editor__subtitle">
            Nouvelles photos
          </h3>
          <div className="auth-form__field">
            <label htmlFor={timeId}>Heure d’ouverture</label>
            <input
              id={timeId}
              className="day-editor__time"
              name="revealTime"
              type="time"
              step={60}
              aria-describedby={timeHintId}
              value={time}
              disabled={busy || full}
              onChange={(event) => {
                setTime(event.target.value);
              }}
            />
            <p id={timeHintId} className="auth-form__hint">
              Même heure pour toute la sélection (minuit par défaut), à l’heure de chez chaque
              destinataire. Les photos sont chiffrées sur cet appareil avant l’envoi.
            </p>
          </div>
          <input
            id={addId}
            className="sr-only"
            name="photos"
            type="file"
            multiple
            accept={ACCEPTED_TYPES}
            aria-describedby={addHintId}
            disabled={busy || full}
            onChange={(event) => {
              const files = [...(event.target.files ?? [])];
              // Vidé aussitôt : la même sélection peut être refaite après
              // une erreur.
              event.target.value = '';
              choosePhotos(files);
            }}
          />
          {/* Après le champ : son focus clavier se voit sur le libellé (CSS). */}
          <label
            htmlFor={addId}
            className={busy || full ? 'file-button file-button--disabled' : 'file-button'}
          >
            Ajouter des photos
          </label>
          {cameraAvailable ? (
            <button
              type="button"
              className="button-secondary day-editor__camera"
              disabled={busy || full}
              onClick={() => {
                setCameraOpen(true);
              }}
            >
              Prendre une photo
            </button>
          ) : null}
          {cameraOpen ? (
            <CameraCapture
              onCaptured={addCapturedPhoto}
              onClose={() => {
                setCameraOpen(false);
              }}
            />
          ) : null}
          <p id={addHintId} className="auth-form__hint">
            {full
              ? DAY_FULL_HINT
              : `Jusqu’à ${String(allowed)} ${allowed > 1 ? 'photos' : 'photo'} de plus ce jour-là (${DAY_FULL_HINT}).`}
          </p>
        </section>
      </div>
    </dialog>
  );
}

/** Propriétés d'une photo du jour. */
interface DayPhotoRowProps {
  /** Photo affichée. */
  readonly item: OwnedItem;
  /** Nom de la photo dans les noms accessibles. */
  readonly photoName: string;
  /** Compte de la session (expéditeur attendu de l'aperçu). */
  readonly ownerId: string;
  /** Calendrier de la photo. */
  readonly calendarId: string;
  /** Miniatures de la page. */
  readonly thumbnails: OwnerThumbnails;
  /** Réactions reçues sur cette photo (ADR 0036). */
  readonly reactions: readonly OpenedReaction[];
  /** Une opération est en cours. */
  readonly disabled: boolean;
  /** Remplacement par un nouveau fichier (photo prête et non figée). */
  readonly onReplace: (file: File) => Promise<void>;
  /** Retrait, après confirmation (photo non figée). */
  readonly onDelete: () => Promise<void>;
}

/**
 * Une photo du jour : miniature, heure, état et actions permises.
 *
 * @param props - Voir `DayPhotoRowProps`.
 * @returns La ligne.
 */
function DayPhotoRow({
  item,
  photoName,
  ownerId,
  calendarId,
  thumbnails,
  reactions,
  disabled,
  onReplace,
  onDelete,
}: DayPhotoRowProps): ReactNode {
  const replaceId = useId();
  const [confirming, setConfirming] = useState(false);
  const { request } = thumbnails;
  // Ouverture de la fenêtre = tap : la miniature est chargée hors plafond.
  useEffect(() => {
    request(item, 'tap');
  }, [item, request]);
  const url = thumbnails.urlOf(item);
  const status = item.frozen ? 'figée' : item.status === 'ready' ? 'prête' : 'envoi inachevé';
  return (
    <li className="item-list__item day-photo">
      <span className="day-photo__thumb" aria-hidden="true">
        {url === null ? null : (
          // eslint-disable-next-line @next/next/no-img-element -- URL blob: d'une image déchiffrée
          <img src={url} alt="" />
        )}
        {item.frozen ? (
          <span className="photo-seen">
            <EyeIcon size="0.8rem" />
          </span>
        ) : null}
      </span>
      {/* div et non span : la liste des réactions (ul) ne peut pas être
          dans un élément en ligne. */}
      <div className="day-photo__text">
        <strong>{formatRevealLocal(item.revealLocal)}</strong>{' '}
        <span className="contact-list__status">
          ({item.mediaType === 'video' ? `vidéo, ${status}` : status})
        </span>
        <ReactionList reactions={reactions} photoName={photoName} />
      </div>
      <div className="item-list__actions">
        {item.status === 'ready' && item.ownerGrant !== null ? (
          <OwnerPreview
            ownerId={ownerId}
            calendarId={calendarId}
            item={{ ...item, ownerGrant: item.ownerGrant }}
            photoName={photoName}
          />
        ) : null}
        {item.status === 'ready' && !item.frozen ? (
          <>
            <input
              id={replaceId}
              className="sr-only"
              type="file"
              accept={ACCEPTED_TYPES}
              disabled={disabled}
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (file !== undefined) {
                  void onReplace(file);
                }
              }}
            />
            {/* Texte court à l'écran ; le nom complet (date, place) pour les
                lecteurs d'écran, qui distinguent ainsi les photos du jour. */}
            <label
              htmlFor={replaceId}
              className={
                disabled
                  ? 'file-button button-secondary file-button--disabled'
                  : 'file-button button-secondary'
              }
            >
              Remplacer<span className="sr-only"> la {photoName}</span>
            </label>
          </>
        ) : null}
        {item.frozen ? null : confirming ? (
          <>
            <button
              type="button"
              className="button-danger"
              disabled={disabled}
              onClick={() => {
                setConfirming(false);
                void onDelete();
              }}
            >
              Retirer définitivement
            </button>{' '}
            <button
              type="button"
              className="button-ghost"
              disabled={disabled}
              onClick={() => {
                setConfirming(false);
              }}
            >
              Annuler
            </button>
          </>
        ) : (
          <button
            type="button"
            className="icon-button icon-button--danger"
            aria-label={`Retirer la ${photoName}`}
            title="Retirer"
            disabled={disabled}
            onClick={() => {
              setConfirming(true);
            }}
          >
            <TrashIcon />
          </button>
        )}
      </div>
    </li>
  );
}
