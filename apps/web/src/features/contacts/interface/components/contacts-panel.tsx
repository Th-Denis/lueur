'use client';

/**
 * Contacts, invitations reçues et formulaire d'invitation (étapes 4b et 4c,
 * composant client).
 *
 * - Inviter : un seul champ « email ou pseudo ». La confirmation est la même
 *   que le compte existe ou non (règle 12) : l'interface ne dit jamais si
 *   l'invitation a réellement été créée.
 * - Invitations reçues : accepter ou refuser ; un refus est silencieux pour
 *   l'invitant.
 * - Contacts : retirer, après confirmation ; l'autre compte n'est pas prévenu.
 * - Vérification (4c) : état de chaque contact calculé dans le navigateur
 *   (signature revérifiée avec la clé du coffre local), numéro de sécurité à
 *   comparer en personne, confirmation signée ; alerte si la vérification
 *   d'un contact ne vaut plus pour ses clés actuelles.
 *
 * La validation Zod faite ici n'est qu'une aide à la saisie : le serveur
 * revalide tout (règle 13).
 */
import {
  contactInvitationInputSchema,
  contactRemovalInputSchema,
  contactVerificationInputSchema,
  invitationResponseInputSchema,
} from '@lueur/core';
import { useRouter } from 'next/navigation';
import { useId, useState, type ReactNode } from 'react';

import type { ContactKeySet, StoredContactVerification } from '../../application/ports';

import {
  acceptInvitationAction,
  declineInvitationAction,
  inviteContactAction,
  removeContactAction,
  verifyContactAction,
  type ContactActionResult,
} from '../actions';
import type { VerificationStatus } from '../verification-status';
import {
  SafetyNumberCheck,
  safetyNumberLines,
  signContactVerification,
  useContactVerification,
} from './contact-verification';
import { ShieldCheckIcon } from '../../../../ui/icons';

/** Contact tel que la page serveur le transmet. */
export interface ContactItem {
  /** Identifiant du compte du contact, renvoyé à l'action de retrait. */
  readonly userId: string;
  /** Pseudo du contact (seule donnée de profil affichée). */
  readonly pseudo: string;
  /** Jeu de clés actif du contact (base64url), ou `null`. */
  readonly keys: ContactKeySet | null;
  /** Vérification enregistrée (simple donnée, revérifiée ici), ou `null`. */
  readonly verification: StoredContactVerification | null;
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
  /** Compte de la session : propriétaire des vérifications (pas un secret). */
  readonly ownerId: string;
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

/** Comparaison du numéro de sécurité en cours. */
interface VerificationInProgress {
  /** Compte du contact. */
  readonly userId: string;
  /** Jeu de clés du contact au moment de l'ouverture. */
  readonly keys: ContactKeySet;
  /** Numéro de sécurité calculé sur ces clés. */
  readonly safetyNumber: readonly string[];
}

/**
 * Vrai si deux jeux de clés transmis sont identiques (même jeu, mêmes
 * octets).
 *
 * @param a - Premier jeu.
 * @param b - Second jeu, ou `null`.
 * @returns `true` si les deux jeux sont identiques.
 */
function sameKeySet(a: ContactKeySet, b: ContactKeySet | null): boolean {
  return (
    b !== null &&
    a.keyId === b.keyId &&
    a.encryptionPublicKey === b.encryptionPublicKey &&
    a.signingPublicKey === b.signingPublicKey
  );
}

/** Libellé de l'état de vérification d'un contact. */
const STATUS_LABELS: Record<VerificationStatus, string> = {
  verified: 'Vérifié',
  unverified: 'Non vérifié',
  changed: 'Clé changée : à vérifier de nouveau',
  unavailable: 'Vérification impossible pour le moment',
};

/** Message d'une panne ou d'un refus sans détail. */
const GENERIC_ERROR =
  'Le service est momentanément indisponible. Réessayez dans quelques instants.';

/** Numéro de sécurité incalculable : aucune confirmation proposée. */
const VERIFICATION_IMPOSSIBLE =
  'La vérification de ce contact est impossible pour le moment. Rechargez la page et réessayez.';

/** Clés de cet appareil illisibles : aucune vérification possible ici. */
const KEYS_UNAVAILABLE =
  'Les clés de cet appareil sont introuvables : la vérification des contacts n’est pas possible ici.';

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
 * @returns Les invitations reçues, les contacts, puis le formulaire
 *   d'invitation.
 * @example
 * ```tsx
 * <ContactsPanel ownerId={session.userId} contacts={contacts} invitations={invitations} />
 * ```
 */
export function ContactsPanel({ ownerId, contacts, invitations }: ContactsPanelProps): ReactNode {
  const router = useRouter();
  const targetId = useId();
  const [target, setTarget] = useState('');
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  // Contact dont le retrait attend une confirmation.
  const [confirmingRemoval, setConfirmingRemoval] = useState<string | null>(null);
  // Comparaison en cours (4c) : clés et numéro FIGÉS à l'ouverture (relecture
  // 4c, N4), pour que la signature porte exactement sur les clés affichées,
  // même si la liste est rafraîchie entre-temps.
  const [verifying, setVerifying] = useState<VerificationInProgress | null>(null);
  const verification = useContactVerification(ownerId, contacts);
  // Contacts dont la vérification ne vaut plus pour les clés actuelles.
  const changedContacts =
    verification.state === 'ready'
      ? contacts.filter((contact) => verification.statuses.get(contact.userId) === 'changed')
      : [];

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
    } catch {
      // Requête interrompue ou serveur injoignable : message générique plutôt
      // qu'une page muette (rapport test-writer 4c).
      setMessage({ text: GENERIC_ERROR, error: true });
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

  /**
   * Signe la vérification d'un contact dans le navigateur, puis la confie au
   * serveur (qui ne fait que la stocker).
   *
   * @param contact - Contact dont le numéro vient d'être comparé.
   * @param keys - Clés figées à l'ouverture de la comparaison : ce sont
   *   elles, et elles seules, qui sont signées.
   * @returns Une promesse résolue une fois le message affiché. Aucune
   *   exception : un échec de signature ou du coffre donne un message sans
   *   détail.
   */
  async function onConfirmVerification(contact: ContactItem, keys: ContactKeySet): Promise<void> {
    if (verification.state !== 'ready') {
      setMessage({ text: GENERIC_ERROR, error: true });
      return;
    }
    setPending(true);
    let signature: string | null;
    try {
      signature = await signContactVerification(verification.crypto, ownerId, contact.userId, keys);
    } catch {
      signature = null;
    } finally {
      setPending(false);
    }
    if (signature === null) {
      setMessage({ text: KEYS_UNAVAILABLE, error: true });
      return;
    }
    setVerifying(null);
    await performValidated(
      contactVerificationInputSchema,
      { contactId: contact.userId, keyId: keys.keyId, signature },
      verifyContactAction,
      `${contact.pseudo} est vérifié.`,
    );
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
                className="button-ghost"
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
      {changedContacts.length === 0 ? null : (
        <p className="auth-form__message auth-form__message--error" role="alert">
          Les clés de sécurité de {changedContacts.map((contact) => contact.pseudo).join(', ')} ont
          changé depuis votre vérification, ou la vérification a été altérée. Comparez à nouveau
          votre numéro de sécurité avant de {changedContacts.length === 1 ? 'lui' : 'leur'} confier
          des photos.
        </p>
      )}
      {verification.state === 'unavailable' && contacts.length > 0 ? (
        <p className="auth-form__hint">{KEYS_UNAVAILABLE}</p>
      ) : null}
      {contacts.length === 0 ? (
        <p>Vous n’avez pas encore de contact.</p>
      ) : (
        <ul className="contact-list">
          {contacts.map((contact) => (
            <li key={contact.userId} className="contact-list__item">
              <p>
                <strong>{contact.pseudo}</strong>
                {verification.state === 'ready' &&
                verification.statuses.get(contact.userId) === 'verified' ? (
                  <span className="verified-badge">
                    {' '}
                    <ShieldCheckIcon />
                  </span>
                ) : null}
                {verification.state === 'ready' ? (
                  <>
                    {' · '}
                    <span className="contact-list__status">
                      {STATUS_LABELS[verification.statuses.get(contact.userId) ?? 'unavailable']}
                    </span>
                  </>
                ) : null}
              </p>
              {/* Comparaison masquée si les clés du contact ont changé depuis
                  son ouverture (relecture 4c, N4). */}
              {verification.state === 'ready' &&
              verifying !== null &&
              verifying.userId === contact.userId &&
              sameKeySet(verifying.keys, contact.keys) ? (
                <SafetyNumberCheck
                  pseudo={contact.pseudo}
                  safetyNumber={verifying.safetyNumber}
                  pending={pending}
                  onConfirm={() => {
                    void onConfirmVerification(contact, verifying.keys);
                  }}
                  onCancel={() => {
                    setVerifying(null);
                  }}
                />
              ) : null}
              {verification.state === 'ready' &&
              // Bouton visible dès que la comparaison n'est pas affichée,
              // y compris si elle a été masquée par un changement de clés
              // (relecture 4c, N5).
              !(
                verifying !== null &&
                verifying.userId === contact.userId &&
                sameKeySet(verifying.keys, contact.keys)
              ) &&
              contact.keys !== null &&
              verification.statuses.get(contact.userId) !== 'verified' &&
              verification.statuses.get(contact.userId) !== 'unavailable' ? (
                <>
                  <button
                    type="button"
                    className="button-secondary"
                    disabled={pending}
                    onClick={() => {
                      setConfirmingRemoval(null);
                      if (contact.keys === null) {
                        return;
                      }
                      // Sans numéro calculable, aucune confirmation n'est
                      // proposée : on ne signe jamais sans avoir comparé
                      // (relecture 4c, N2).
                      const safetyNumber = safetyNumberLines(
                        verification.crypto,
                        ownerId,
                        verification.ownerKeys,
                        contact.userId,
                        contact.keys,
                      );
                      if (safetyNumber === null) {
                        setMessage({ text: VERIFICATION_IMPOSSIBLE, error: true });
                        return;
                      }
                      setVerifying({ userId: contact.userId, keys: contact.keys, safetyNumber });
                    }}
                  >
                    {verification.statuses.get(contact.userId) === 'changed'
                      ? 'Vérifier de nouveau'
                      : 'Vérifier'}
                  </button>{' '}
                </>
              ) : null}
              {confirmingRemoval === contact.userId ? (
                <p>
                  Retirer {contact.pseudo} de vos contacts ? Il n’en sera pas prévenu.{' '}
                  <button
                    type="button"
                    className="button-danger"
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
                    className="button-ghost"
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
                  className="button-ghost"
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
    </section>
  );
}
