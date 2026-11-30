'use client';

/**
 * Contacts, invitations reçues et formulaire d'invitation (étape 4b,
 * composant client).
 *
 * - Inviter : un seul champ « email ou pseudo ». La confirmation est la même
 *   que le compte existe ou non (règle 12) : l'interface ne dit jamais si
 *   l'invitation a réellement été créée.
 * - Invitations reçues : accepter ou refuser ; un refus est silencieux pour
 *   l'invitant.
 * - Contacts : retirer, après confirmation ; l'autre compte n'est pas prévenu.
 *
 * La validation Zod faite ici n'est qu'une aide à la saisie : le serveur
 * revalide tout (règle 13).
 */
import {
  contactInvitationInputSchema,
  contactRemovalInputSchema,
  invitationResponseInputSchema,
} from '@lueur/core';
import { useRouter } from 'next/navigation';
import { useId, useState, type ReactNode } from 'react';

import {
  acceptInvitationAction,
  declineInvitationAction,
  inviteContactAction,
  removeContactAction,
  type ContactActionResult,
} from '../actions';

/** Contact tel que la page serveur le transmet. */
export interface ContactItem {
  /** Identifiant du compte du contact, renvoyé à l'action de retrait. */
  readonly userId: string;
  /** Pseudo du contact (seule donnée de profil affichée). */
  readonly pseudo: string;
}

/** Invitation reçue telle que la page serveur la transmet. */
export interface InvitationItem {
  /** Identifiant de l'invitation, renvoyé aux actions accepter / refuser. */
  readonly id: string;
  /** Pseudo de l'invitant. */
  readonly inviterPseudo: string;
}

/** Propriétés du composant. */
export interface ContactsPanelProps {
  /** Contacts du compte, triés par pseudo par le serveur. */
  readonly contacts: readonly ContactItem[];
  /** Invitations reçues en attente, triées par pseudo de l'invitant. */
  readonly invitations: readonly InvitationItem[];
}

/** Motifs de refus renvoyés par les actions serveur. */
type ErrorReason = Extract<ContactActionResult, { status: 'error' }>['reason'];

/** Messages des refus du serveur ; les autres reçoivent le message générique. */
const REFUSAL_MESSAGES: Partial<Record<ErrorReason, string>> = {
  invalid_input: 'Saisissez l’adresse email ou le pseudo de votre proche.',
  not_found: 'Cette invitation ou ce contact n’existe plus. La liste va être mise à jour.',
  forbidden: 'Cette action n’est pas possible depuis cet appareil.',
  // Message neutre : la limite peut être celle des invitations (24 h) ou celle
  // des réponses et retraits (1 h et plus, relecture 4b, N1).
  throttled: 'Trop de demandes depuis votre connexion. Réessayez plus tard.',
  not_signed_in: 'Votre session a expiré. Reconnectez-vous.',
  mfa_required:
    'Votre compte est protégé par la validation en deux étapes : reconnectez-vous et saisissez un code.',
};

/** Message d'une panne ou d'un refus sans détail. */
const GENERIC_ERROR =
  'Le service est momentanément indisponible. Réessayez dans quelques instants.';

/**
 * Confirmation d'un envoi, identique dans tous les cas : elle ne dit pas si un
 * compte correspond (règle 12).
 */
const INVITATION_PROCESSED =
  'C’est noté. Si un compte Lueur correspond et peut recevoir une invitation, votre proche la verra dans « Mes contacts ».';

/**
 * Panneau des contacts.
 *
 * @param props - Voir `ContactsPanelProps`.
 * @returns Le formulaire d'invitation, les invitations reçues et les contacts.
 * @example
 * ```tsx
 * <ContactsPanel contacts={contacts} invitations={invitations} />
 * ```
 */
export function ContactsPanel({ contacts, invitations }: ContactsPanelProps): ReactNode {
  const router = useRouter();
  const targetId = useId();
  const [target, setTarget] = useState('');
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  // Contact dont le retrait attend une confirmation.
  const [confirmingRemoval, setConfirmingRemoval] = useState<string | null>(null);

  /**
   * Exécute une action serveur et affiche son résultat.
   *
   * @param run - Appel de l'action.
   * @param success - Message affiché en cas de succès.
   * @returns `true` si l'action a réussi.
   */
  async function perform(
    run: () => Promise<ContactActionResult>,
    success: string,
  ): Promise<boolean> {
    setPending(true);
    setMessage(null);
    try {
      const result = await run();
      if (result.status === 'ok') {
        setMessage({ text: success, error: false });
        router.refresh();
        return true;
      }
      setMessage({ text: REFUSAL_MESSAGES[result.reason] ?? GENERIC_ERROR, error: true });
      if (result.reason === 'not_found') {
        router.refresh();
      }
      return false;
    } finally {
      setPending(false);
    }
  }

  /**
   * Valide l'entrée d'une action par Zod avant de l'appeler (règle 13, côté
   * client aussi), puis l'exécute. Les identifiants viennent du serveur : un
   * échec ne peut venir que d'une page modifiée, d'où le message générique.
   *
   * @param schema - Schéma de l'entrée.
   * @param input - Entrée de l'action.
   * @param action - Action serveur.
   * @param success - Message affiché en cas de succès.
   * @returns Une promesse résolue une fois le message affiché.
   */
  async function performValidated<T>(
    schema: { safeParse(value: unknown): { success: boolean } },
    input: T,
    action: (value: T) => Promise<ContactActionResult>,
    success: string,
  ): Promise<void> {
    if (!schema.safeParse(input).success) {
      setMessage({ text: GENERIC_ERROR, error: true });
      return;
    }
    await perform(() => action(input), success);
  }

  /** Envoi du formulaire d'invitation. */
  async function onInvite(): Promise<void> {
    const parsed = contactInvitationInputSchema.safeParse({ target });
    if (!parsed.success) {
      setMessage({
        text: parsed.error.issues[0]?.message ?? 'Saisie invalide.',
        error: true,
      });
      return;
    }
    // La saisie brute est envoyée : le serveur refait la même normalisation.
    // La saisie n'est effacée qu'après une demande traitée : après une limite
    // ou une panne, l'utilisateur peut réessayer sans retaper.
    if (await perform(() => inviteContactAction({ target }), INVITATION_PROCESSED)) {
      setTarget('');
    }
  }

  return (
    <section>
      <h2>Inviter un proche</h2>
      <form
        className="auth-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void onInvite();
        }}
      >
        <div className="auth-form__field">
          <label htmlFor={targetId}>Email ou pseudo</label>
          <input
            id={targetId}
            name="target"
            type="text"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            maxLength={254}
            value={target}
            aria-describedby={`${targetId}-hint`}
            onChange={(event) => {
              setTarget(event.target.value);
            }}
          />
          <p className="auth-form__hint" id={`${targetId}-hint`}>
            Votre proche doit avoir un compte Lueur. Il verra votre pseudo et pourra accepter ou
            refuser.
          </p>
        </div>
        <button type="submit" disabled={pending}>
          Inviter
        </button>
      </form>

      {message === null ? null : (
        <p
          className={
            message.error ? 'auth-form__message auth-form__message--error' : 'auth-form__message'
          }
          role={message.error ? 'alert' : 'status'}
        >
          {message.text}
        </p>
      )}

      <h2>Invitations reçues</h2>
      {invitations.length === 0 ? (
        <p>Aucune invitation en attente.</p>
      ) : (
        <ul className="contact-list">
          {invitations.map((invitation) => (
            <li key={invitation.id} className="contact-list__item">
              <p>
                <strong>{invitation.inviterPseudo}</strong> vous invite à devenir son contact.
              </p>
              <button
                type="button"
                disabled={pending}
                onClick={() => {
                  void performValidated(
                    invitationResponseInputSchema,
                    { invitationId: invitation.id },
                    acceptInvitationAction,
                    'Invitation acceptée.',
                  );
                }}
              >
                Accepter
              </button>{' '}
              <button
                type="button"
                disabled={pending}
                onClick={() => {
                  void performValidated(
                    invitationResponseInputSchema,
                    { invitationId: invitation.id },
                    declineInvitationAction,
                    'Invitation refusée.',
                  );
                }}
              >
                Refuser
              </button>
            </li>
          ))}
        </ul>
      )}

      <h2>Mes contacts</h2>
      {contacts.length === 0 ? (
        <p>Vous n’avez pas encore de contact.</p>
      ) : (
        <ul className="contact-list">
          {contacts.map((contact) => (
            <li key={contact.userId} className="contact-list__item">
              <p>
                <strong>{contact.pseudo}</strong>
              </p>
              {confirmingRemoval === contact.userId ? (
                <p>
                  Retirer {contact.pseudo} de vos contacts ? Il n’en sera pas prévenu.{' '}
                  <button
                    type="button"
                    disabled={pending}
                    onClick={() => {
                      setConfirmingRemoval(null);
                      void performValidated(
                        contactRemovalInputSchema,
                        { contactId: contact.userId },
                        removeContactAction,
                        'Contact retiré.',
                      );
                    }}
                  >
                    Confirmer le retrait
                  </button>{' '}
                  <button
                    type="button"
                    disabled={pending}
                    onClick={() => {
                      setConfirmingRemoval(null);
                    }}
                  >
                    Annuler
                  </button>
                </p>
              ) : (
                <button
                  type="button"
                  disabled={pending}
                  onClick={() => {
                    setConfirmingRemoval(contact.userId);
                  }}
                >
                  Retirer
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
