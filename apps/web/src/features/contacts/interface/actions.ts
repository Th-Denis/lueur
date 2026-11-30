'use server';

/**
 * Actions serveur des contacts (étapes 4b et 4c) : inviter, accepter,
 * refuser, retirer, enregistrer une vérification signée.
 *
 * Appelées par les composants client de « /contacts ». Protection CSRF native
 * des actions serveur (Origin comparé à Host) ; entrées revalidées par Zod
 * dans les cas d'usage (règle 13).
 *
 * Pourquoi `input: unknown` : une action serveur est un point d'entrée HTTP
 * public, appelable avec n'importe quel corps ; seule la validation Zod
 * compte.
 *
 * Rien n'est journalisé ici ; les réponses sont des codes fermés, sans détail
 * de la base. L'envoi d'une invitation renvoie la même réponse que le compte
 * visé existe ou non (règle 12) ; aucun email ne part pendant la requête
 * (l'invité est prévenu plus tard par le planificateur, ADR 0023, D2).
 */
import { readRequestContext } from '../../auth/interface/composition';
import {
  acceptInvitation,
  declineInvitation,
  inviteContact,
  removeContact,
  verifyContact,
} from '../application/contact-management';
import { createContactDependencies } from './composition';

/** Réponse d'une action, sans donnée sensible (codes fermés). */
export type ContactActionResult =
  | { readonly status: 'ok' }
  | {
      readonly status: 'error';
      /** Motif, dans une liste fermée, traduit en message par le client. */
      readonly reason:
        | 'invalid_input'
        | 'not_found'
        | 'forbidden'
        | 'throttled'
        | 'not_signed_in'
        | 'mfa_required'
        | 'unavailable';
    };

/**
 * Invite un proche par son email ou son pseudo.
 *
 * @param input - `{ target }`.
 * @returns `ok` dans tous les cas où la demande est traitée, que le compte
 *   existe ou non ; un refus seulement pour une saisie invalide, une limite,
 *   une session ou une panne.
 * @throws {ServerConfigurationError} si la configuration du serveur est
 *   invalide ; toute autre erreur inattendue est propagée sans détail.
 * @example
 * ```ts
 * const result = await inviteContactAction({ target: 'bea' });
 * ```
 */
export async function inviteContactAction(input: unknown): Promise<ContactActionResult> {
  const result = await inviteContact(
    await createContactDependencies(),
    await readRequestContext(),
    input,
  );
  return result.outcome === 'processed'
    ? { status: 'ok' }
    : { status: 'error', reason: result.outcome };
}

/**
 * Accepte une invitation reçue.
 *
 * @param input - `{ invitationId }`.
 * @returns `ok`, ou un motif de la liste fermée.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @example
 * ```ts
 * await acceptInvitationAction({ invitationId });
 * ```
 */
export async function acceptInvitationAction(input: unknown): Promise<ContactActionResult> {
  const result = await acceptInvitation(
    await createContactDependencies(),
    await readRequestContext(),
    input,
  );
  return result.outcome === 'done' ? { status: 'ok' } : { status: 'error', reason: result.outcome };
}

/**
 * Refuse une invitation reçue (l'invitant n'est pas prévenu).
 *
 * @param input - `{ invitationId }`.
 * @returns `ok`, ou un motif de la liste fermée.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @example
 * ```ts
 * await declineInvitationAction({ invitationId });
 * ```
 */
export async function declineInvitationAction(input: unknown): Promise<ContactActionResult> {
  const result = await declineInvitation(
    await createContactDependencies(),
    await readRequestContext(),
    input,
  );
  return result.outcome === 'done' ? { status: 'ok' } : { status: 'error', reason: result.outcome };
}

/**
 * Retire un contact (les deux sens ; l'autre compte n'est pas prévenu).
 *
 * @param input - `{ contactId }`.
 * @returns `ok`, ou un motif de la liste fermée.
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @example
 * ```ts
 * await removeContactAction({ contactId });
 * ```
 */
export async function removeContactAction(input: unknown): Promise<ContactActionResult> {
  const result = await removeContact(
    await createContactDependencies(),
    await readRequestContext(),
    input,
  );
  return result.outcome === 'done' ? { status: 'ok' } : { status: 'error', reason: result.outcome };
}

/**
 * Enregistre la vérification signée des clés d'un contact (étape 4c). La
 * signature est produite dans le navigateur, avec la clé privée du coffre
 * local, après comparaison du numéro de sécurité ; le serveur ne fait que la
 * stocker.
 *
 * @param input - `{ contactId, keyId, signature }` (signature en base64url).
 * @returns `ok`, ou un motif de la liste fermée (`not_found` : la relation ou
 *   le jeu de clés a changé, la page doit être rechargée).
 * @throws {ServerConfigurationError} si la configuration du serveur est invalide.
 * @example
 * ```ts
 * await verifyContactAction({ contactId, keyId, signature: bytesToBase64Url(signature) });
 * ```
 */
export async function verifyContactAction(input: unknown): Promise<ContactActionResult> {
  const result = await verifyContact(
    await createContactDependencies(),
    await readRequestContext(),
    input,
  );
  return result.outcome === 'done' ? { status: 'ok' } : { status: 'error', reason: result.outcome };
}
