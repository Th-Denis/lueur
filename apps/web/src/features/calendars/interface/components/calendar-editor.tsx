'use client';

/**
 * Gestion d'un calendrier par son propriétaire (étape 5c-1, ADR 0016,
 * composant client) : titre, renommage, destinataires, suppression.
 *
 * - Titre : ouvert dans le navigateur (signature, révision minimale), affiché
 *   isolé (`<bdi>`).
 * - Renommage : nouvelle révision, titre rescellé pour le propriétaire et
 *   CHAQUE destinataire actuel. Refusé si un destinataire est à l'état
 *   `changed` (vérification qui ne vaut plus, vérification effacée, clés
 *   épinglées qui ont changé) ou a des clés illisibles (ADR 0016, D4).
 * - Destinataires : ajout parmi les contacts dont la clé n'a pas changé
 *   (copie scellée à la révision actuelle), retrait. Un contact non vérifié
 *   est signalé, avec un lien vers la vérification.
 * - Suppression : après confirmation explicite, définitive.
 * - Photos (étape 5c-2, ADR 0017) : section `CalendarItems`, qui scelle pour
 *   les mêmes destinataires, avec la même règle de clé changée. Un
 *   destinataire ajouté reçoit aussitôt l'accès aux photos déjà prêtes
 *   (`extendGrants`) ; si ce partage échoue, le bouton « Partager les photos »
 *   permet de le reprendre (le dépôt est idempotent côté base). Depuis
 *   l'ADR 0026, la section présente les photos en grille du mois, avec
 *   l'édition d'un jour.
 *
 * Mise en page (ADR 0028, D4) : en-tête compact (retour, titre, crayon qui
 * ouvre le renommage, menu « ⋮ » qui ouvre la suppression), puis la grille
 * et, à côté sur PC (≥ 1024 px) ou dessous sur téléphone, le panneau des
 * destinataires en pastilles. L'ajout d'un destinataire est replié derrière
 * un bouton, ouvert d'office tant qu'il n'y en a aucun.
 *
 * L'état de vérification de chaque contact est recalculé ici, avec la clé du
 * coffre local, puis confronté aux clés épinglées sur cet appareil
 * (`useContactVerification`, étapes 4c et 5c-1) : le serveur ne dit jamais
 * « vérifié ». Les validations faites ici protègent le titre, que le
 * serveur ne voit pas ; le serveur revalide la forme des copies (règle 13).
 */
import { calendarTitleSchema } from '@lueur/core';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';

import { useContactVerification } from '../../../contacts/interface/components/contact-verification';
import {
  decodeContactKeys,
  type VerifiableContact,
  type VerificationStatus,
} from '../../../contacts/interface/verification-status';
import type { OwnedItem } from '../../application/item-ports';
import {
  addCalendarRecipientAction,
  deleteCalendarAction,
  removeCalendarRecipientAction,
  renameCalendarAction,
  type CalendarActionResult,
} from '../actions';
import { addItemKeysAction } from '../item-actions';
import { extendGrants } from '../item-sealing';
import type { ReactionAuthor } from '../../../reactions/interface/owner-reactions';
import {
  canOpenFrom,
  canSealFor,
  openOwnerTitle,
  sealTitleCopies,
  type OwnerTitleCopy,
  type TitleRecipient,
} from '../title-copies';
import {
  ChevronLeftIcon,
  MoreIcon,
  PencilIcon,
  ShieldCheckIcon,
  TrashIcon,
  UserPlusIcon,
} from '../../../../ui/icons';
import { CalendarItems } from './calendar-items';
import { CalendarTitleText } from './calendar-title-text';
import {
  calendarErrorMessage,
  GENERIC_ERROR,
  itemErrorMessage,
  KEYS_UNAVAILABLE,
} from './messages';
import {
  OwnerKeysUnavailableError,
  sharedItemRevisionMemory,
  sharedTitleRevisionMemory,
  withOwnerKeys,
} from './owner-keys';

/** Contact tel que la page serveur le transmet. */
export interface CalendarContact extends VerifiableContact {
  /** Pseudo du contact (seule donnée de profil affichée). */
  readonly pseudo: string;
}

/** Propriétés du composant. */
export interface CalendarEditorProps {
  /** Compte de la session (pas un secret). */
  readonly ownerId: string;
  /** Copie du titre du propriétaire et révision actuelle. */
  readonly calendar: OwnerTitleCopy;
  /** Destinataires actuels. */
  readonly recipientIds: readonly string[];
  /** Contacts du compte, triés par pseudo. */
  readonly contacts: readonly CalendarContact[];
  /** Photos du calendrier, par date d'ouverture (étape 5c-2). */
  readonly items: readonly OwnedItem[];
}

/**
 * Issue d'une opération de la page : réponse d'une action, blocage par la clé
 * d'un destinataire, ou message déjà rédigé.
 */
type EditorOutcome =
  CalendarActionResult | 'blocked' | { readonly status: 'message'; readonly message: string };

/** État de l'ouverture du titre. */
type TitleView =
  | { readonly state: 'loading' }
  | { readonly state: 'unavailable' }
  | { readonly state: 'ready'; readonly title: string | null };

/** Libellé de l'état d'un contact, à côté de son pseudo. */
const STATUS_NOTES: Record<VerificationStatus, string> = {
  verified: 'clés vérifiées',
  unverified: 'clés non vérifiées',
  changed: 'clé changée : à vérifier de nouveau avant tout partage',
  unavailable: 'clés illisibles pour le moment',
};

/** Destinataire ajouté, mais photos existantes non partagées. */
const PHOTOS_NOT_SHARED =
  'Le destinataire a été ajouté, mais les photos déjà envoyées n’ont pas pu lui être partagées. Utilisez « Partager les photos » à côté de son nom.';

/** Certaines photos n'ont pas passé la vérification de leur accès. */
const PHOTOS_PARTLY_SHARED =
  'Certaines photos n’ont pas pu être vérifiées sur cet appareil et n’ont pas été partagées. Rechargez la page et réessayez.';

/**
 * Message d'une opération (renommage, ajout, partage des photos) bloquée par
 * la clé d'un destinataire.
 */
const RENAME_BLOCKED =
  'La clé d’un destinataire a changé ou est illisible : vérifiez-le de nouveau, ou retirez-le, avant de continuer.';

/**
 * Ouvre le titre du calendrier dans le navigateur.
 *
 * @param ownerId - Compte de la session.
 * @param calendar - Copie transmise par le serveur.
 * @returns L'état de l'ouverture.
 */
function useOwnerTitle(ownerId: string, calendar: OwnerTitleCopy): TitleView {
  const [view, setView] = useState<TitleView>({ state: 'loading' });
  useEffect(() => {
    const run = { cancelled: false };
    void (async () => {
      try {
        const memory = sharedTitleRevisionMemory();
        const title = await withOwnerKeys(ownerId, (crypto, keys) =>
          openOwnerTitle(crypto, calendar, ownerId, keys, memory.get(ownerId, calendar.id)),
        );
        if (title !== null) {
          // Seule une copie ouverte (signature vérifiée) fait monter le
          // plancher : une révision forgée ne peut pas bloquer les suivantes.
          memory.remember(ownerId, calendar.id, calendar.titleRevision);
        }
        if (!run.cancelled) {
          setView({ state: 'ready', title });
        }
      } catch {
        if (!run.cancelled) {
          setView({ state: 'unavailable' });
        }
      }
    })();
    return () => {
      run.cancelled = true;
    };
  }, [ownerId, calendar]);
  return view;
}

/**
 * Clés publiques d'un contact à qui une copie peut être scellée.
 *
 * @param contact - Contact.
 * @param status - État de sa vérification, recalculé dans le navigateur.
 * @returns Le destinataire, ou `null` si sa clé a changé ou est illisible.
 */
function toTitleRecipient(
  contact: CalendarContact,
  status: VerificationStatus | undefined,
): TitleRecipient | null {
  if (status === undefined || !canSealFor(status) || contact.keys === null) {
    return null;
  }
  const publicKeys = decodeContactKeys(contact.keys);
  return publicKeys === null ? null : { userId: contact.userId, publicKeys };
}

/**
 * Message d'une erreur levée dans le navigateur (coffre, libsodium).
 *
 * @param caught - Erreur levée.
 * @returns Le message, sans détail.
 */
function browserErrorMessage(caught: unknown): string {
  return caught instanceof OwnerKeysUnavailableError ? KEYS_UNAVAILABLE : GENERIC_ERROR;
}

/**
 * Gestion d'un calendrier.
 *
 * @param props - Propriétés.
 * @returns Le contenu.
 * @example
 * ```tsx
 * <CalendarEditor ownerId={userId} calendar={calendar} recipientIds={ids} contacts={contacts} items={items} />
 * ```
 */
export function CalendarEditor({
  ownerId,
  calendar,
  recipientIds,
  contacts,
  items,
}: CalendarEditorProps): ReactNode {
  const router = useRouter();
  const titleView = useOwnerTitle(ownerId, calendar);
  const verification = useContactVerification(ownerId, contacts);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const recipientSet = useMemo(() => new Set(recipientIds), [recipientIds]);
  const recipients = contacts.filter((contact) => recipientSet.has(contact.userId));
  const candidates = contacts.filter((contact) => !recipientSet.has(contact.userId));
  const statusOf = (userId: string): VerificationStatus | undefined =>
    verification.state === 'ready' ? verification.statuses.get(userId) : undefined;

  /**
   * Auteurs possibles d'une réaction (ADR 0036) : les destinataires actuels,
   * avec leur clé de signature seulement s'ils peuvent être crus
   * (`canOpenFrom`, contrôle local) ; `null` tant que le contrôle tourne.
   */
  const reactionAuthors = useMemo<ReadonlyMap<string, ReactionAuthor> | null>(() => {
    if (verification.state !== 'ready') {
      return null;
    }
    const authors = new Map<string, ReactionAuthor>();
    for (const contact of contacts) {
      if (!recipientSet.has(contact.userId)) {
        continue;
      }
      const status = verification.statuses.get(contact.userId);
      const keys = contact.keys === null ? null : decodeContactKeys(contact.keys);
      authors.set(contact.userId, {
        pseudo: contact.pseudo,
        signingKey:
          status !== undefined && canOpenFrom(status) && keys !== null
            ? keys.signingPublicKey
            : null,
      });
    }
    return authors;
  }, [verification, contacts, recipientSet]);

  /**
   * Exécute une opération : erreurs traduites en message, page rechargée
   * après un succès (sauf suppression, qui quitte la page).
   */
  const run = async (
    operation: () => Promise<EditorOutcome>,
    onSuccess: () => void = () => {
      router.refresh();
    },
  ): Promise<void> => {
    setError(null);
    setPending(true);
    try {
      const result = await operation();
      if (result === 'blocked') {
        setError(RENAME_BLOCKED);
      } else if (result.status === 'message') {
        setError(result.message);
        router.refresh();
      } else if (result.status === 'ok') {
        onSuccess();
      } else {
        setError(calendarErrorMessage(result.reason));
      }
    } catch (caught) {
      setError(browserErrorMessage(caught));
    }
    setPending(false);
  };

  /**
   * Tous les destinataires actuels, prêts à recevoir une copie ; `null` si
   * l'un d'eux ne le peut pas (clé changée, clés illisibles, état en cours de
   * calcul) ou manque des contacts (lecture décalée : la base refuserait
   * l'ensemble incomplet, mieux vaut recharger). Sert au titre et aux photos.
   */
  const sealRecipients = (): readonly TitleRecipient[] | null => {
    const titleRecipients: TitleRecipient[] = [];
    for (const recipient of recipients) {
      const titleRecipient = toTitleRecipient(recipient, statusOf(recipient.userId));
      if (titleRecipient === null) {
        return null;
      }
      titleRecipients.push(titleRecipient);
    }
    return titleRecipients.length === recipientIds.length ? titleRecipients : null;
  };

  /**
   * Donne à un destinataire l'accès aux photos déjà prêtes (étape 5c-2).
   *
   * Chaque accès du propriétaire est revérifié (sa signature, le plancher de
   * révision de cet appareil) avant d'ouvrir la clé (`extendItemGrant`) : un
   * item retiré ou une révision remplacée resservis par le serveur sont
   * refusés et comptés dans `refused`.
   *
   * @param recipient - Destinataire, déjà jugé scellable.
   * @returns `ok`, un refus de l'action, ou un message (partage partiel).
   * @throws {OwnerKeysUnavailableError} si le coffre n'a pas de clés actives.
   * @throws {CryptoError} si libsodium échoue de façon inattendue.
   */
  const shareItems = async (recipient: TitleRecipient): Promise<EditorOutcome> => {
    const memory = sharedItemRevisionMemory();
    const { keys, refused } = await withOwnerKeys(ownerId, (crypto, ownerKeys) =>
      extendGrants(crypto, {
        calendarId: calendar.id,
        ownerId,
        ownerKeys,
        items,
        recipient,
        minimumRevision: (itemId) => memory.get(ownerId, itemId),
      }),
    );
    if (keys.length > 0) {
      const result = await addItemKeysAction({
        calendarId: calendar.id,
        recipientId: recipient.userId,
        keys,
      });
      if (result.status !== 'ok') {
        return { status: 'message', message: itemErrorMessage(result.reason) };
      }
      // Accès vérifiés (signature de l'expéditeur) : leurs révisions peuvent
      // relever le plancher.
      for (const key of keys) {
        memory.remember(ownerId, key.itemId, key.revision);
      }
    }
    return refused > 0 ? { status: 'message', message: PHOTOS_PARTLY_SHARED } : { status: 'ok' };
  };

  const readyItemCount = items.filter((item) => item.status === 'ready').length;

  const rename = (title: string): Promise<void> =>
    run(async () => {
      const titleRecipients = sealRecipients();
      if (titleRecipients === null) {
        return 'blocked';
      }
      const titleRevision = calendar.titleRevision + 1;
      const copies = await withOwnerKeys(ownerId, (crypto, keys) =>
        sealTitleCopies(crypto, {
          calendarId: calendar.id,
          ownerId,
          titleRevision,
          title,
          ownerKeys: keys,
          recipients: titleRecipients,
        }),
      );
      const result = await renameCalendarAction({
        calendarId: calendar.id,
        titleRevision,
        ...copies.owner,
        recipients: copies.recipients,
      });
      if (result.status === 'ok') {
        sharedTitleRevisionMemory().remember(ownerId, calendar.id, titleRevision);
      }
      return result;
    });

  const addRecipient = (contact: CalendarContact): Promise<void> =>
    run(async () => {
      const titleRecipient = toTitleRecipient(contact, statusOf(contact.userId));
      if (titleRecipient === null) {
        return 'blocked';
      }
      // Le titre est rouvert depuis la copie du propriétaire au moment de
      // sceller : jamais depuis l'état affiché, qui pourrait être périmé.
      const copies = await withOwnerKeys(ownerId, (crypto, keys) => {
        const title = openOwnerTitle(
          crypto,
          calendar,
          ownerId,
          keys,
          sharedTitleRevisionMemory().get(ownerId, calendar.id),
        );
        if (title === null) {
          return null;
        }
        return sealTitleCopies(crypto, {
          calendarId: calendar.id,
          ownerId,
          titleRevision: calendar.titleRevision,
          title,
          ownerKeys: keys,
          recipients: [titleRecipient],
        });
      });
      const copy = copies?.recipients[0];
      if (copy === undefined) {
        // Copie du propriétaire refusée à la réouverture (révision dépassée,
        // signature fausse) : rien n'est scellé, et l'utilisateur est invité
        // à recharger la page, comme pour une révision périmée.
        return { status: 'error', reason: 'stale' };
      }
      const added = await addCalendarRecipientAction({
        calendarId: calendar.id,
        titleRevision: calendar.titleRevision,
        ...copy,
      });
      if (added.status !== 'ok' || readyItemCount === 0) {
        return added;
      }
      // Photos déjà prêtes : accès donné aussitôt. Un échec n'annule pas
      // l'ajout ; le bouton « Partager les photos » permet de reprendre.
      try {
        const shared = await shareItems(titleRecipient);
        return shared === 'blocked' || shared.status === 'ok'
          ? shared
          : { status: 'message', message: PHOTOS_NOT_SHARED };
      } catch {
        return { status: 'message', message: PHOTOS_NOT_SHARED };
      }
    });

  const reshareItems = (contact: CalendarContact): Promise<void> =>
    run(async () => {
      const titleRecipient = toTitleRecipient(contact, statusOf(contact.userId));
      return titleRecipient === null ? 'blocked' : shareItems(titleRecipient);
    });

  const removeRecipient = (contact: CalendarContact): Promise<void> =>
    run(() =>
      removeCalendarRecipientAction({ calendarId: calendar.id, recipientId: contact.userId }),
    );

  const deleteCalendar = (): Promise<void> =>
    run(
      () => deleteCalendarAction({ calendarId: calendar.id }),
      () => {
        router.push('/calendriers');
      },
    );

  const keysMissing = titleView.state === 'unavailable' || verification.state === 'unavailable';
  // Panneau ouvert sous l'en-tête : renommage (crayon) ou suppression (« ⋮ »).
  const [panel, setPanel] = useState<'rename' | 'more' | null>(null);
  // Retrait d'un destinataire en deux temps (ADR 0028, D3) : la corbeille
  // est petite et facile à toucher par erreur sur un téléphone.
  const [confirmingRemoval, setConfirmingRemoval] = useState<string | null>(null);

  return (
    <>
      {/* Même balisage que `PageHeader` (ui/page-header), écrit ici parce que
          le titre s'ouvre dans le navigateur et que les actions pilotent
          l'état local `panel`. */}
      <header className="page-header">
        <Link
          href="/calendriers"
          className="icon-button page-header__back"
          aria-label="Retour à mes calendriers"
          title="Retour à mes calendriers"
        >
          <ChevronLeftIcon />
        </Link>
        <h1>
          {titleView.state === 'ready' ? (
            <CalendarTitleText title={titleView.title} />
          ) : (
            'Calendrier'
          )}
        </h1>
        <div className="page-header__actions">
          {titleView.state === 'ready' && titleView.title !== null ? (
            <button
              type="button"
              className="icon-button"
              aria-label="Modifier le titre"
              title="Modifier le titre"
              aria-expanded={panel === 'rename'}
              onClick={() => {
                setPanel(panel === 'rename' ? null : 'rename');
              }}
            >
              <PencilIcon />
            </button>
          ) : null}
          <button
            type="button"
            className="icon-button"
            aria-label="Plus d’actions"
            title="Plus d’actions"
            aria-expanded={panel === 'more'}
            onClick={() => {
              setPanel(panel === 'more' ? null : 'more');
            }}
          >
            <MoreIcon />
          </button>
        </div>
      </header>
      {keysMissing ? (
        <p className="auth-form__message auth-form__message--error" role="alert">
          {KEYS_UNAVAILABLE}
        </p>
      ) : null}
      {error === null ? null : (
        <p className="auth-form__message auth-form__message--error" role="alert">
          {error}
        </p>
      )}

      {panel === 'rename' && titleView.state === 'ready' && titleView.title !== null ? (
        <RenameForm
          currentTitle={titleView.title}
          disabled={pending}
          onRename={async (title) => {
            await rename(title);
            setPanel(null);
          }}
          onInvalid={setError}
        />
      ) : null}
      {panel === 'more' ? <DeleteSection disabled={pending} onDelete={deleteCalendar} /> : null}

      <div className="calendar-layout">
        <div className="calendar-layout__main">
          <CalendarItems
            ownerId={ownerId}
            calendarId={calendar.id}
            items={items}
            sealRecipients={sealRecipients}
            reactionAuthors={reactionAuthors}
            disabled={pending || keysMissing}
          />
        </div>
        <section className="calendar-layout__side" aria-labelledby="calendar-recipients-heading">
          <h2 id="calendar-recipients-heading">Destinataires</h2>
          {recipients.length === 0 ? (
            <p>Aucun destinataire pour l’instant.</p>
          ) : (
            <ul className="contact-list recipient-list" aria-label="Destinataires">
              {recipients.map((recipient) => {
                const status = statusOf(recipient.userId);
                return (
                  <li key={recipient.userId} className="contact-list__item recipient">
                    <span className="person-chip">
                      <span className="person-chip__avatar" aria-hidden="true">
                        {recipient.pseudo.slice(0, 1)}
                      </span>
                      <strong className="person-chip__name">{recipient.pseudo}</strong>
                      {status === 'verified' ? (
                        <span className="verified-badge">
                          <ShieldCheckIcon />
                        </span>
                      ) : null}
                    </span>
                    <ContactStatusNote status={status} />
                    <span className="recipient__actions">
                      {readyItemCount > 0 ? (
                        <button
                          type="button"
                          className="button-ghost"
                          disabled={pending || !canSealFor(status ?? 'unavailable')}
                          onClick={() => {
                            void reshareItems(recipient);
                          }}
                        >
                          Partager les photos avec {recipient.pseudo}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="icon-button icon-button--danger"
                        aria-label={`Retirer ${recipient.pseudo}`}
                        title={`Retirer ${recipient.pseudo}`}
                        aria-expanded={confirmingRemoval === recipient.userId}
                        disabled={pending}
                        onClick={() => {
                          setConfirmingRemoval(
                            confirmingRemoval === recipient.userId ? null : recipient.userId,
                          );
                        }}
                      >
                        <TrashIcon />
                      </button>
                    </span>
                    {confirmingRemoval === recipient.userId ? (
                      <p className="recipient__confirm" role="alert">
                        Retirer {recipient.pseudo} de ce calendrier ? Il ne verra plus ses photos.{' '}
                        <button
                          type="button"
                          className="button-danger"
                          disabled={pending}
                          onClick={() => {
                            setConfirmingRemoval(null);
                            void removeRecipient(recipient);
                          }}
                        >
                          Confirmer le retrait
                        </button>{' '}
                        <button
                          type="button"
                          className="button-ghost"
                          disabled={pending}
                          onClick={() => {
                            setConfirmingRemoval(null);
                          }}
                        >
                          Annuler
                        </button>
                      </p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}

          {/* Ajout replié derrière un « + », ouvert d'office tant qu'il n'y a
              aucun destinataire : c'est alors la première chose à faire. */}
          <details className="disclosure" open={recipients.length === 0}>
            <summary>
              <UserPlusIcon />
              Ajouter un destinataire
            </summary>
            {candidates.length === 0 ? (
              <p>
                Tous vos contacts sont déjà destinataires. Invitez d’autres proches depuis{' '}
                <Link href="/contacts">Mes contacts</Link>.
              </p>
            ) : (
              <ul className="contact-list" aria-label="Contacts à ajouter">
                {candidates.map((contact) => {
                  const status = statusOf(contact.userId);
                  const allowed = status !== undefined && canSealFor(status);
                  return (
                    <li key={contact.userId} className="contact-list__item">
                      <strong>{contact.pseudo}</strong> <ContactStatusNote status={status} />{' '}
                      <button
                        type="button"
                        className="button-secondary"
                        disabled={pending || !allowed || titleView.state !== 'ready'}
                        onClick={() => {
                          void addRecipient(contact);
                        }}
                      >
                        Ajouter {contact.pseudo}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            <p className="auth-form__hint">
              Un contact non vérifié peut recevoir le calendrier ; comparez votre numéro de sécurité
              avec lui depuis <Link href="/contacts">Mes contacts</Link> pour être sûr de ses clés.
            </p>
          </details>
        </section>
      </div>
    </>
  );
}

/** Propriétés de la note d'état d'un contact. */
interface ContactStatusNoteProps {
  readonly status: VerificationStatus | undefined;
}

/**
 * Note d'état de vérification d'un contact.
 *
 * @param props - Propriétés.
 * @returns La note, ou rien pendant le calcul.
 */
function ContactStatusNote({ status }: ContactStatusNoteProps): ReactNode {
  if (status === undefined) {
    return null;
  }
  return <span className="contact-list__status">({STATUS_NOTES[status]})</span>;
}

/** Propriétés du formulaire de renommage. */
interface RenameFormProps {
  readonly currentTitle: string;
  readonly disabled: boolean;
  readonly onRename: (title: string) => Promise<void>;
  readonly onInvalid: (message: string) => void;
}

/**
 * Formulaire de renommage.
 *
 * Pourquoi `maxLength={160}` et non 80 : `maxLength` compte des unités UTF-16
 * (un émoji en vaut deux ou plus). C'est une simple garde de saisie ; la
 * limite réelle (80 caractères, 254 octets) est appliquée par
 * `calendarTitleSchema` avant le scellement.
 *
 * @param props - Propriétés.
 * @returns Le formulaire.
 */
function RenameForm({ currentTitle, disabled, onRename, onInvalid }: RenameFormProps): ReactNode {
  const titleId = useId();
  const [title, setTitle] = useState(currentTitle);
  return (
    <form
      className="auth-form"
      aria-label="Renommer le calendrier"
      onSubmit={(event) => {
        event.preventDefault();
        const parsed = calendarTitleSchema.safeParse(title);
        if (!parsed.success) {
          onInvalid(parsed.error.issues[0]?.message ?? GENERIC_ERROR);
          return;
        }
        void onRename(parsed.data);
      }}
    >
      <div className="auth-form__field">
        <label htmlFor={titleId}>Nouveau titre</label>
        <input
          id={titleId}
          name="title"
          type="text"
          autoComplete="off"
          maxLength={160}
          required
          value={title}
          onChange={(event) => {
            setTitle(event.target.value);
          }}
        />
      </div>
      <button type="submit" disabled={disabled}>
        Renommer
      </button>
    </form>
  );
}

/** Propriétés de la section de suppression. */
interface DeleteSectionProps {
  readonly disabled: boolean;
  readonly onDelete: () => Promise<void>;
}

/**
 * Suppression en deux temps : demander, puis confirmer.
 *
 * @param props - Propriétés.
 * @returns La section.
 */
function DeleteSection({ disabled, onDelete }: DeleteSectionProps): ReactNode {
  const [confirming, setConfirming] = useState(false);
  return (
    <section aria-labelledby="calendar-delete-heading">
      <h2 id="calendar-delete-heading">Supprimer le calendrier</h2>
      {confirming ? (
        <>
          <p role="alert">
            La suppression est définitive : le calendrier et ses photos disparaîtront pour vous et
            pour vos destinataires.
          </p>
          <button
            type="button"
            className="button-danger"
            disabled={disabled}
            onClick={() => {
              void onDelete();
            }}
          >
            Supprimer définitivement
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
          className="button-danger"
          disabled={disabled}
          onClick={() => {
            setConfirming(true);
          }}
        >
          <TrashIcon /> Supprimer ce calendrier
        </button>
      )}
    </section>
  );
}
