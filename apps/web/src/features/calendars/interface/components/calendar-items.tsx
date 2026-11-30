'use client';

/**
 * Photos d'un calendrier, côté propriétaire (étape 5c-2, ADR 0017,
 * composant client) : ajouter une photo avec sa date d'ouverture, la
 * remplacer ou la retirer tant que sa case n'est ouverte pour personne.
 *
 * Envoi d'une photo, entièrement dans le navigateur jusqu'au chiffrement :
 * 1. préparation (`preparePhoto`) : format réel, 2 048 px, JPEG sans EXIF ;
 * 2. chiffrement et accès de chaque membre (`sealPhoto`), avec les clés du
 *    coffre local, effacées aussitôt ; refus si la clé d'un destinataire a
 *    changé (ADR 0016, D4) ;
 * 3. création de l'item en attente (action serveur) ;
 * 4. dépôt des deux fichiers chiffrés par la route de notre origine ;
 * 5. confirmation (action serveur) : l'item est prêt.
 *
 * Le serveur ne voit que des fichiers chiffrés, des empreintes, des tailles,
 * des clés enveloppées et des signatures (règle 1).
 *
 * Depuis l'étape 7a (ADR 0019, D5), une photo prête porte un bouton
 * « Aperçu » (`owner-preview.tsx`) : elle n'est téléchargée et déchiffrée
 * qu'au clic, avec l'accès de l'expéditeur, sans rien figer. Aucune photo
 * n'est téléchargée d'office par cette section.
 */
import { generateUuidV7, revealLocalSchema } from '@lueur/core';
import { useRouter } from 'next/navigation';
import { useId, useState, type ReactNode } from 'react';

import type { OwnedItem } from '../../application/item-ports';
import {
  confirmItemUploadAction,
  createItemAction,
  deleteItemAction,
  replaceItemAction,
  type ItemActionResult,
} from '../item-actions';
import { sealPhoto, type SealedPhoto } from '../item-sealing';
import type { TitleRecipient } from '../title-copies';
import { PhotoPreparationError, preparePhoto } from './image-processing';
import {
  GENERIC_ERROR,
  itemErrorMessage,
  KEYS_UNAVAILABLE,
  PHOTO_REJECTION_MESSAGES,
} from './messages';
import { OwnerKeysUnavailableError, sharedItemRevisionMemory, withOwnerKeys } from './owner-keys';
import { OwnerPreview } from './owner-preview';

/** Propriétés du composant. */
export interface CalendarItemsProps {
  /** Compte de la session : expéditeur et clé du coffre local. */
  readonly ownerId: string;
  /** Calendrier affiché. */
  readonly calendarId: string;
  /** Items du calendrier, par date d'ouverture. */
  readonly items: readonly OwnedItem[];
  /**
   * Destinataires actuels à qui sceller, ou `null` si l'un d'eux ne peut pas
   * recevoir de copie (clé changée, clés illisibles, état en cours de calcul).
   */
  readonly sealRecipients: () => readonly TitleRecipient[] | null;
  /** Une autre opération de la page est en cours. */
  readonly disabled: boolean;
}

/**
 * Plancher de révision posé sur un item retiré : la plus grande révision
 * possible en base (`integer` Postgres, 2^31 − 1). `extendItemGrant` refuse
 * alors toute révision servie (`STALE_REVISION`).
 */
const RETIRED_ITEM_REVISION = 2_147_483_647;

/** Message d'un envoi bloqué par la clé d'un destinataire. */
const SEAL_BLOCKED =
  'La clé d’un destinataire a changé ou est illisible : vérifiez-le de nouveau, ou retirez-le, avant d’envoyer une photo.';

/** Format d'affichage d'une date d'ouverture (jamais converti de fuseau). */
const REVEAL_FORMAT = new Intl.DateTimeFormat('fr-FR', {
  dateStyle: 'long',
  timeStyle: 'short',
  // Date « flottante » : lue comme de l'UTC pour ne subir AUCUN décalage.
  timeZone: 'UTC',
});

/**
 * Affiche une date d'ouverture flottante telle qu'elle a été choisie, sans
 * jamais la convertir dans le fuseau de l'appareil. Partagée avec la vue
 * destinataire depuis l'étape 7a (`received-calendar.tsx`).
 *
 * @param revealLocal - Forme AAAA-MM-JJTHH:MM:SS.
 * @returns La date en français, par exemple « 1 décembre 2026 à 08:00 », ou
 *   le texte reçu tel quel s'il n'est pas une date lisible.
 * @example
 * ```ts
 * formatRevealLocal('2026-12-01T08:00:00'); // « 1 décembre 2026 à 08:00 »
 * ```
 */
export function formatRevealLocal(revealLocal: string): string {
  const date = new Date(`${revealLocal}Z`);
  return Number.isNaN(date.getTime()) ? revealLocal : REVEAL_FORMAT.format(date);
}

/**
 * Dépose un fichier chiffré par la route de notre origine.
 *
 * @param itemId - Item.
 * @param revision - Révision.
 * @param part - Rôle du fichier.
 * @param envelope - Fichier chiffré.
 * @returns `true` si le fichier est en place (déposé, ou déjà présent après
 *   une reprise : un fichier n'est jamais remplacé, et la confirmation
 *   vérifiera sa taille).
 */
async function uploadEnvelope(
  itemId: string,
  revision: number,
  part: 'photo' | 'thumbnail',
  envelope: Uint8Array,
): Promise<boolean> {
  let response: Response;
  try {
    response = await fetch(`/api/item-media/${itemId}/${String(revision)}/${part}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      // Blob : type de corps accepté partout, sans copie du contenu en texte.
      body: new Blob([envelope as Uint8Array<ArrayBuffer>], { type: 'application/octet-stream' }),
      credentials: 'same-origin',
      cache: 'no-store',
    });
  } catch {
    // Coupure réseau : même issue qu'un dépôt refusé (« envoi inachevé »).
    return false;
  }
  return response.status === 204 || response.status === 409;
}

/** Issue d'une opération de la section. */
type Outcome = ItemActionResult | 'blocked' | 'upload_failed';

/**
 * Photos d'un calendrier.
 *
 * @param props - Propriétés.
 * @returns La section.
 * @example
 * ```tsx
 * <CalendarItems ownerId={ownerId} calendarId={id} items={items} sealRecipients={seal} disabled={pending} />
 * ```
 */
export function CalendarItems({
  ownerId,
  calendarId,
  items,
  sealRecipients,
  disabled,
}: CalendarItemsProps): ReactNode {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  const busy = disabled || progress !== null;

  /**
   * Chiffre puis envoie une photo : création (révision 1) ou remplacement.
   *
   * @param file - Fichier choisi.
   * @param target - Nouvel item (avec sa date) ou item remplacé.
   * @returns L'issue.
   */
  const sendPhoto = async (
    file: File,
    target:
      | { readonly kind: 'create'; readonly revealLocal: string }
      | { readonly kind: 'replace'; readonly item: OwnedItem },
  ): Promise<Outcome> => {
    const recipients = sealRecipients();
    if (recipients === null) {
      return 'blocked';
    }
    setProgress('Préparation de la photo…');
    const prepared = await preparePhoto(file);
    setProgress('Chiffrement…');
    const revision = target.kind === 'create' ? 1 : target.item.revision + 1;
    // Au remplacement, la date reprise est celle de la liste du serveur, sans
    // revérifier l'ancienne signature : limite assumée (relecture 5c-2, N4).
    const revealLocal = target.kind === 'create' ? target.revealLocal : target.item.revealLocal;
    const { itemId, sealed } = await withOwnerKeys(ownerId, (crypto, keys) => {
      // Aléa de libsodium (règle 2) ; l'identifiant est signé avec l'item.
      const id =
        target.kind === 'create'
          ? generateUuidV7((bytes) => {
              bytes.set(crypto.randomBytes(bytes.length));
            })
          : target.item.id;
      try {
        const result: { itemId: string; sealed: SealedPhoto } = {
          itemId: id,
          sealed: sealPhoto(crypto, {
            calendarId,
            itemId: id,
            revision,
            ownerId,
            revealLocal,
            photo: prepared.photo,
            thumbnail: prepared.thumbnail,
            ownerKeys: keys,
            recipients,
          }),
        };
        return result;
      } finally {
        // Les octets en clair ne servent plus, même après un échec
        // (relecture 5c-2, N5).
        crypto.wipe(prepared.photo);
        crypto.wipe(prepared.thumbnail);
      }
    });
    setProgress('Envoi…');
    const created =
      target.kind === 'create'
        ? await createItemAction({
            calendarId,
            itemId,
            revealLocal,
            mediaType: 'photo',
            ...sealed.media,
          })
        : await replaceItemAction({ itemId, revision, ...sealed.media });
    if (created.status !== 'ok') {
      return created;
    }
    // Un fichier à la fois (la route n'accorde que 2 places par compte) ; la
    // miniature n'est pas envoyée si la photo a échoué.
    const uploaded =
      (await uploadEnvelope(itemId, revision, 'photo', sealed.photoEnvelope)) &&
      (await uploadEnvelope(itemId, revision, 'thumbnail', sealed.thumbnailEnvelope));
    if (!uploaded) {
      return 'upload_failed';
    }
    const confirmed = await confirmItemUploadAction({ itemId, revision });
    if (confirmed.status === 'ok') {
      sharedItemRevisionMemory().remember(ownerId, itemId, revision);
    }
    return confirmed;
  };

  /**
   * Exécute une opération et traduit son issue en message.
   *
   * @param operation - Opération.
   */
  const run = async (operation: () => Promise<Outcome>): Promise<void> => {
    setError(null);
    setProgress('…');
    try {
      const outcome = await operation();
      if (outcome === 'blocked') {
        setError(SEAL_BLOCKED);
      } else if (outcome === 'upload_failed') {
        setError(itemErrorMessage('incomplete'));
      } else if (outcome.status === 'ok') {
        router.refresh();
      } else {
        setError(itemErrorMessage(outcome.reason));
      }
    } catch (caught) {
      if (caught instanceof PhotoPreparationError) {
        setError(PHOTO_REJECTION_MESSAGES[caught.reason]);
      } else if (caught instanceof OwnerKeysUnavailableError) {
        setError(KEYS_UNAVAILABLE);
      } else {
        setError(GENERIC_ERROR);
      }
    }
    setProgress(null);
  };

  return (
    <section aria-labelledby="calendar-items-heading">
      <h2 id="calendar-items-heading">Photos</h2>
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
      <AddPhotoForm
        disabled={busy}
        onSubmit={(file, revealLocal) =>
          run(() => sendPhoto(file, { kind: 'create', revealLocal }))
        }
        onInvalid={setError}
      />
      {items.length === 0 ? (
        <p>Aucune photo pour l’instant.</p>
      ) : (
        <ul className="item-list" aria-label="Photos du calendrier">
          {items.map((item) => (
            <ItemRow
              key={item.id}
              ownerId={ownerId}
              calendarId={calendarId}
              item={item}
              disabled={busy}
              onReplace={(file) => run(() => sendPhoto(file, { kind: 'replace', item }))}
              onDelete={() =>
                run(async () => {
                  const result = await deleteItemAction({ itemId: item.id });
                  if (result.status === 'ok') {
                    // Plancher au maximum : un serveur qui resservirait cet
                    // item retiré ne pourrait plus le faire repartager depuis
                    // cet appareil (relecture 5c-2, N3).
                    sharedItemRevisionMemory().remember(ownerId, item.id, RETIRED_ITEM_REVISION);
                  }
                  return result;
                })
              }
            />
          ))}
        </ul>
      )}
    </section>
  );
}

/** Propriétés du formulaire d'ajout. */
interface AddPhotoFormProps {
  /** Une opération est en cours. */
  readonly disabled: boolean;
  /** Envoi d'un fichier avec sa date d'ouverture déjà validée. */
  readonly onSubmit: (file: File, revealLocal: string) => Promise<void>;
  /** Affiche un message de saisie refusée. */
  readonly onInvalid: (message: string) => void;
}

/** Types proposés par le sélecteur de fichier (le contrôle réel est binaire). */
const ACCEPTED_TYPES = 'image/jpeg,image/png,image/heic,image/heif,.heic,.heif';

/**
 * Formulaire d'ajout d'une photo : fichier et date d'ouverture.
 *
 * @param props - Propriétés.
 * @returns Le formulaire.
 */
function AddPhotoForm({ disabled, onSubmit, onInvalid }: AddPhotoFormProps): ReactNode {
  const fileId = useId();
  const dateId = useId();
  const hintId = useId();
  const [file, setFile] = useState<File | null>(null);
  const [when, setWhen] = useState('');
  return (
    <form
      className="auth-form"
      aria-label="Ajouter une photo"
      onSubmit={(event) => {
        event.preventDefault();
        // Le champ donne AAAA-MM-JJTHH:MM ; la forme signée ajoute les secondes.
        const parsed = revealLocalSchema.safeParse(when.length === 16 ? `${when}:00` : when);
        if (file === null) {
          onInvalid(PHOTO_REJECTION_MESSAGES.unsupported);
          return;
        }
        if (!parsed.success) {
          onInvalid(parsed.error.issues[0]?.message ?? GENERIC_ERROR);
          return;
        }
        void onSubmit(file, parsed.data);
      }}
    >
      <div className="auth-form__field">
        <label htmlFor={fileId}>Photo</label>
        <input
          id={fileId}
          name="photo"
          type="file"
          accept={ACCEPTED_TYPES}
          required
          onChange={(event) => {
            setFile(event.target.files?.[0] ?? null);
          }}
        />
      </div>
      <div className="auth-form__field">
        <label htmlFor={dateId}>Date et heure d’ouverture</label>
        <input
          id={dateId}
          name="revealLocal"
          type="datetime-local"
          step={60}
          required
          aria-describedby={hintId}
          value={when}
          onChange={(event) => {
            setWhen(event.target.value);
          }}
        />
        <p id={hintId} className="auth-form__hint">
          La case s’ouvrira à cette heure-là chez chaque destinataire, dans son propre fuseau
          horaire. La photo est chiffrée sur cet appareil avant l’envoi.
        </p>
      </div>
      <button type="submit" disabled={disabled}>
        Ajouter la photo
      </button>
    </form>
  );
}

/** Propriétés d'une ligne. */
interface ItemRowProps {
  /** Compte de la session (aperçu, étape 7a). */
  readonly ownerId: string;
  /** Calendrier affiché (aperçu, étape 7a). */
  readonly calendarId: string;
  /** Item affiché. */
  readonly item: OwnedItem;
  /** Une opération est en cours. */
  readonly disabled: boolean;
  /** Remplacement par un nouveau fichier (item prêt seulement). */
  readonly onReplace: (file: File) => Promise<void>;
  /** Retrait, après confirmation. */
  readonly onDelete: () => Promise<void>;
}

/**
 * Ligne d'un item : date, état, aperçu (photo prête dont l'expéditeur a son
 * propre accès, étape 7a), remplacement, retrait en deux temps.
 *
 * @param props - Voir `ItemRowProps`.
 * @returns La ligne.
 */
function ItemRow({
  ownerId,
  calendarId,
  item,
  disabled,
  onReplace,
  onDelete,
}: ItemRowProps): ReactNode {
  const replaceId = useId();
  const [confirming, setConfirming] = useState(false);
  const when = formatRevealLocal(item.revealLocal);
  return (
    <li className="item-list__item">
      <strong>{when}</strong>{' '}
      <span className="contact-list__status">
        {item.status === 'ready' ? '(photo envoyée)' : '(envoi inachevé)'}
      </span>
      <div className="item-list__actions">
        {item.status === 'ready' && item.ownerGrant !== null ? (
          <OwnerPreview
            ownerId={ownerId}
            calendarId={calendarId}
            item={{ ...item, ownerGrant: item.ownerGrant }}
            when={when}
          />
        ) : null}
        {item.status === 'ready' ? (
          <label htmlFor={replaceId} className="item-list__replace">
            Remplacer la photo du {when}
            <input
              id={replaceId}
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
          </label>
        ) : null}
        {confirming ? (
          <>
            <button
              type="button"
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
            disabled={disabled}
            onClick={() => {
              setConfirming(true);
            }}
          >
            Retirer la photo du {when}
          </button>
        )}
      </div>
    </li>
  );
}
