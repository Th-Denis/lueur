/**
 * Cas d'usage des contacts et des invitations (étapes 4b et 4c, ADR 0013).
 *
 * - `listContacts` : contacts et invitations reçues du compte ;
 * - `inviteContact` : invitation par email ou pseudo, avec une réponse
 *   IDENTIQUE et de durée CONSTANTE que le compte visé existe ou non
 *   (règle 12, relecture de sécurité 4a, N1) ;
 * - `acceptInvitation`, `declineInvitation`, `removeContact` ;
 * - `verifyContact` (4c) : enregistre la vérification SIGNÉE sur l'appareil
 *   du propriétaire. Le serveur ne vérifie pas la signature et ne décide
 *   jamais qu'un contact est vérifié : l'appareil la revérifie à chaque
 *   affichage avec la clé de son coffre local.
 *
 * Toutes les décisions (appareil vérifié, pseudo, éligibilité du compte visé,
 * délais de 30 jours, plafonds par compte et par invité) sont prises par les
 * fonctions de la base. Ces cas d'usage ajoutent ce que la base ne peut pas
 * faire : session et étape MFA, validation Zod (règle 13), compteur par IP,
 * durée de réponse constante et envoi de l'email après la réponse, et un
 * compteur par IP `contact_change` pour accepter, refuser, retirer et
 * vérifier (relecture de sécurité 4b, N1).
 *
 * Aucun journal ici ne contient d'email, de pseudo ni d'identifiant de compte
 * visé (règle 5) ; la base journalise elle-même les événements de contacts.
 */
import {
  contactInvitationInputSchema,
  contactRemovalInputSchema,
  contactVerificationInputSchema,
  invitationResponseInputSchema,
} from '@lueur/core';

import { reportTechnicalEvent } from '../../../server/observability/technical-events';
import { AttemptLimiterError } from '../../../server/security/attempt-limiter';
import { checkSecondFactor } from '../../auth/application/mfa';
import type { RequestContext, VerifiedSession } from '../../auth/application/ports';
import { waitForMinimumDuration } from '../../auth/application/timing';
import type {
  ContactDependencies,
  ContactSummary,
  ContactWriteResult,
  ReceivedInvitation,
} from './ports';

/**
 * Durée fixe de la réponse à un envoi d'invitation, en millisecondes.
 *
 * Pourquoi 1 s : la base répond en quelques dizaines de millisecondes dans
 * tous les cas, et l'email part après la réponse ; 1 s couvre largement le
 * chemin le plus long (compteur par IP puis fonction de la base) sans gêner
 * l'utilisateur. Un dépassement est signalé (`auth_timing_floor_exceeded`) :
 * la durée redevient alors mesurable.
 */
export const CONTACT_INVITATION_RESPONSE_MS = 1000;

/**
 * Refus communs à toutes les opérations : pas de session, étape MFA non
 * franchie, ou panne (état de la MFA illisible, compteur ou base qui ne
 * répond pas : refus fermé, sans détail).
 */
export type ContactRefusal =
  | { readonly outcome: 'not_signed_in' }
  | { readonly outcome: 'mfa_required' }
  | { readonly outcome: 'unavailable' };

/**
 * Session vérifiée et étape MFA satisfaite.
 * Pourquoi ici et pas seulement dans la page : une action serveur reste
 * appelable par POST sans afficher la page (même raison qu'en 3b-2, D3).
 *
 * @param dependencies - Ports d'infrastructure.
 * @returns La session, ou le refus à renvoyer (refus fermé si l'état de la
 *   MFA ne peut pas être lu).
 */
async function requireContactSession(
  dependencies: ContactDependencies,
): Promise<{ readonly session: VerifiedSession } | ContactRefusal> {
  const session = await dependencies.auth.authProvider.getVerifiedSession();
  if (session === null) {
    return { outcome: 'not_signed_in' };
  }
  const secondFactor = await checkSecondFactor(dependencies.auth, session);
  if (secondFactor !== 'satisfied') {
    return { outcome: secondFactor === 'mfa_required' ? 'mfa_required' : 'unavailable' };
  }
  return { session };
}

/**
 * Compte une tentative par IP pour une opération des contacts, de façon
 * atomique, AVANT tout appel à la base.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête.
 * @param action - Opération limitée.
 * @returns `allowed`, `throttled`, ou `unavailable` si le compteur ne répond
 *   pas (refus fermé, signalé sans détail).
 */
async function consumeIpAttempt(
  dependencies: ContactDependencies,
  context: RequestContext,
  action: 'contact_invitation' | 'contact_change',
): Promise<'allowed' | 'throttled' | 'unavailable'> {
  try {
    const consumption = await dependencies.auth.limiter.consume(
      action,
      'ip',
      dependencies.auth.hasher.hashAttemptSubject('ip', context.clientIp),
    );
    return consumption.allowed ? 'allowed' : 'throttled';
  } catch (error) {
    if (error instanceof AttemptLimiterError) {
      reportTechnicalEvent('error', 'attempt_limiter_unavailable');
      return 'unavailable';
    }
    throw error;
  }
}

/** Résultat de la lecture des contacts. */
export type ContactListOutcome =
  | {
      readonly outcome: 'listed';
      readonly contacts: readonly ContactSummary[];
      readonly invitations: readonly ReceivedInvitation[];
    }
  | ContactRefusal;

/**
 * Lit les contacts et les invitations reçues du compte.
 *
 * La RLS ne montre rien à un appareil non vérifié ; la page qui appelle ce
 * cas d'usage l'exige déjà (garde des clés).
 *
 * @param dependencies - Ports d'infrastructure.
 * @returns Les contacts et invitations triés par pseudo, ou un refus.
 * @example
 * ```ts
 * const result = await listContacts(await createContactDependencies());
 * if (result.outcome === 'listed') render(result.contacts, result.invitations);
 * ```
 */
export async function listContacts(dependencies: ContactDependencies): Promise<ContactListOutcome> {
  const authorization = await requireContactSession(dependencies);
  if (!('session' in authorization)) {
    return authorization;
  }
  const overview = await dependencies.directory.readOverview(authorization.session);
  if (overview === null) {
    return { outcome: 'unavailable' };
  }
  // Tri stable par pseudo, pour un affichage prévisible ; `localeCompare`
  // suffit, les pseudos étant en ASCII minuscule.
  return {
    outcome: 'listed',
    contacts: [...overview.contacts].sort((a, b) => a.pseudo.localeCompare(b.pseudo)),
    invitations: [...overview.invitations].sort((a, b) =>
      a.inviterPseudo.localeCompare(b.inviterPseudo),
    ),
  };
}

/** Résultat d'un envoi d'invitation, tel que le client le voit. */
export type InvitationOutcome =
  /**
   * Demande traitée. Volontairement le même résultat que le compte existe,
   * soit déjà contact, soit en délai… ou non : le client n'en apprend rien.
   */
  | { readonly outcome: 'processed' }
  /** Saisie mal formée (ne dépend que de la saisie, jamais d'un compte). */
  | { readonly outcome: 'invalid_input' }
  /** Trop d'invitations depuis ce compte ou cette adresse IP. */
  | { readonly outcome: 'throttled' }
  /** La base refuse l'invitant (appareil non vérifié, pas de pseudo, compte inerte). */
  | { readonly outcome: 'forbidden' }
  | ContactRefusal;

/**
 * Invite un proche par son email ou son pseudo.
 *
 * La réponse dure toujours au moins `CONTACT_INVITATION_RESPONSE_MS`, quelle
 * que soit l'issue (exception comprise), et l'email de synthèse éventuel part
 * APRÈS la réponse : ni le contenu ni la durée de la réponse ne dépendent du
 * compte visé (relecture de sécurité 4a, N1).
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête.
 * @param input - `{ target }` : email ou pseudo (revalidé par Zod).
 * @returns `processed`, ou un refus qui ne dépend pas du compte visé.
 * @example
 * ```ts
 * await inviteContact(dependencies, context, { target: 'bea' }); // { outcome: 'processed' }
 * ```
 */
export async function inviteContact(
  dependencies: ContactDependencies,
  context: RequestContext,
  input: unknown,
): Promise<InvitationOutcome> {
  const { timing } = dependencies.auth;
  const startedAt = timing.now();
  try {
    return await attemptInvitation(dependencies, context, input);
  } finally {
    await waitForMinimumDuration(timing, startedAt, CONTACT_INVITATION_RESPONSE_MS);
  }
}

/**
 * Corps de `inviteContact`, sans la durée constante.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête.
 * @param input - Saisie brute.
 * @returns Le résultat vu par le client.
 */
async function attemptInvitation(
  dependencies: ContactDependencies,
  context: RequestContext,
  input: unknown,
): Promise<InvitationOutcome> {
  const authorization = await requireContactSession(dependencies);
  if (!('session' in authorization)) {
    return authorization;
  }
  const parsed = contactInvitationInputSchema.safeParse(input);
  if (!parsed.success) {
    return { outcome: 'invalid_input' };
  }
  // Compteur par IP AVANT la base : un réseau qui multiplie les comptes ne
  // multiplie pas les essais (50 / 24 h, règle de la base).
  const ipCheck = await consumeIpAttempt(dependencies, context, 'contact_invitation');
  if (ipCheck !== 'allowed') {
    return { outcome: ipCheck };
  }
  const result = await dependencies.writer.sendInvitation(
    authorization.session,
    parsed.data.target,
  );
  if (result.outcome === 'failed') {
    return { outcome: 'unavailable' };
  }
  if (result.outcome !== 'processed') {
    return { outcome: result.outcome };
  }
  if (result.notifyUserId !== null) {
    scheduleInvitationEmail(dependencies, result.notifyUserId);
  }
  return { outcome: 'processed' };
}

/**
 * Planifie l'email de synthèse « nouvelles invitations » après la réponse.
 * L'adresse est lue dans Supabase Auth (jamais dans la saisie de
 * l'invitant), et n'est ni journalisée ni renvoyée (règle 5).
 *
 * @param dependencies - Ports d'infrastructure.
 * @param userId - Compte à prévenir, désigné par la base.
 */
function scheduleInvitationEmail(dependencies: ContactDependencies, userId: string): void {
  dependencies.background.schedule(async () => {
    try {
      const email = await dependencies.auth.administration.getEmail(userId);
      if (email === null) {
        reportTechnicalEvent('warn', 'security_mail_unavailable');
        return;
      }
      await dependencies.auth.mailer.send(email, 'contact_invitation_received');
    } catch {
      // Tâche après la réponse : rien ne doit remonter, et aucun détail de
      // l'erreur (qui pourrait contenir l'adresse) n'est journalisé.
      reportTechnicalEvent('warn', 'security_mail_unavailable');
    }
  });
}

/** Résultat d'une réponse à une invitation ou d'un retrait de contact. */
export type ContactChangeOutcome =
  | { readonly outcome: 'done' }
  | { readonly outcome: 'invalid_input' }
  /** Invitation inconnue, close, expirée, d'un invitant inerte, ou contact absent. */
  | { readonly outcome: 'not_found' }
  /** La base refuse le compte (appareil non vérifié, pseudo manquant). */
  | { readonly outcome: 'forbidden' }
  /** Trop d'opérations depuis cette adresse IP (relecture 4b, N1). */
  | { readonly outcome: 'throttled' }
  | ContactRefusal;

/**
 * Traduit le résultat de la base en issue du cas d'usage.
 *
 * @param result - Résultat de l'écriture.
 * @returns L'issue renvoyée au client.
 */
function toChangeOutcome(result: ContactWriteResult): ContactChangeOutcome {
  return result === 'failed' ? { outcome: 'unavailable' } : { outcome: result };
}

/**
 * Accepte une invitation reçue : la relation est créée dans les deux sens.
 * Aucun email n'est envoyé à l'invitant (ADR 0013).
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête (compteur `contact_change`).
 * @param input - `{ invitationId }`.
 * @returns `done`, ou un refus (`not_found` indistinct pour toute invitation
 *   qui n'est pas une invitation en attente adressée à ce compte).
 * @example
 * ```ts
 * await acceptInvitation(dependencies, context, { invitationId });
 * ```
 */
export async function acceptInvitation(
  dependencies: ContactDependencies,
  context: RequestContext,
  input: unknown,
): Promise<ContactChangeOutcome> {
  return respondToInvitation(dependencies, context, input, 'accept');
}

/**
 * Refuse une invitation reçue, en silence : l'invitant n'est pas prévenu et
 * ne peut pas réinviter pendant 30 jours (règle de la base).
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête (compteur `contact_change`).
 * @param input - `{ invitationId }`.
 * @returns `done`, ou un refus.
 * @example
 * ```ts
 * await declineInvitation(dependencies, context, { invitationId });
 * ```
 */
export async function declineInvitation(
  dependencies: ContactDependencies,
  context: RequestContext,
  input: unknown,
): Promise<ContactChangeOutcome> {
  return respondToInvitation(dependencies, context, input, 'decline');
}

/**
 * Corps commun d'acceptation et de refus.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête.
 * @param input - Saisie brute.
 * @param response - Réponse choisie.
 * @returns L'issue renvoyée au client.
 */
async function respondToInvitation(
  dependencies: ContactDependencies,
  context: RequestContext,
  input: unknown,
  response: 'accept' | 'decline',
): Promise<ContactChangeOutcome> {
  const authorization = await requireContactSession(dependencies);
  if (!('session' in authorization)) {
    return authorization;
  }
  const parsed = invitationResponseInputSchema.safeParse(input);
  if (!parsed.success) {
    return { outcome: 'invalid_input' };
  }
  const ipCheck = await consumeIpAttempt(dependencies, context, 'contact_change');
  if (ipCheck !== 'allowed') {
    return { outcome: ipCheck };
  }
  const { session } = authorization;
  const result =
    response === 'accept'
      ? await dependencies.writer.acceptInvitation(session, parsed.data.invitationId)
      : await dependencies.writer.declineInvitation(session, parsed.data.invitationId);
  return toChangeOutcome(result);
}

/**
 * Retire un contact : les deux sens de la relation disparaissent, et l'autre
 * compte ne peut pas réinviter pendant 30 jours. Il n'est pas prévenu.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête (compteur `contact_change`).
 * @param input - `{ contactId }`.
 * @returns `done`, ou `not_found` si ce compte n'est pas un contact.
 * @example
 * ```ts
 * await removeContact(dependencies, context, { contactId });
 * ```
 */
export async function removeContact(
  dependencies: ContactDependencies,
  context: RequestContext,
  input: unknown,
): Promise<ContactChangeOutcome> {
  const authorization = await requireContactSession(dependencies);
  if (!('session' in authorization)) {
    return authorization;
  }
  const parsed = contactRemovalInputSchema.safeParse(input);
  if (!parsed.success) {
    return { outcome: 'invalid_input' };
  }
  const ipCheck = await consumeIpAttempt(dependencies, context, 'contact_change');
  if (ipCheck !== 'allowed') {
    return { outcome: ipCheck };
  }
  return toChangeOutcome(
    await dependencies.writer.removeContact(authorization.session, parsed.data.contactId),
  );
}

/**
 * Enregistre la vérification signée des clés d'un contact (étape 4c), après
 * comparaison du numéro de sécurité en personne.
 *
 * Pourquoi le compteur `contact_change` : même nature que les autres
 * opérations sur ses propres contacts (borner le martèlement de l'API, pas
 * l'usage), sans nouvelle règle en base.
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête (compteur `contact_change`).
 * @param input - `{ contactId, keyId, signature }` (signature en base64url).
 * @returns `done`, ou `not_found` si ce compte n'est pas un contact ou si le
 *   jeu de clés n'est plus son jeu actif (la page doit être rechargée) ; les
 *   autres motifs fermés (session, MFA, `invalid_input` si la signature n'a pas
 *   64 octets, `throttled`, `forbidden`, `unavailable`) comme pour un retrait.
 *   Le contenu de la signature n'est jamais examiné ici.
 * @example
 * ```ts
 * await verifyContact(dependencies, context, { contactId, keyId, signature });
 * ```
 */
export async function verifyContact(
  dependencies: ContactDependencies,
  context: RequestContext,
  input: unknown,
): Promise<ContactChangeOutcome> {
  const authorization = await requireContactSession(dependencies);
  if (!('session' in authorization)) {
    return authorization;
  }
  const parsed = contactVerificationInputSchema.safeParse(input);
  if (!parsed.success) {
    return { outcome: 'invalid_input' };
  }
  const ipCheck = await consumeIpAttempt(dependencies, context, 'contact_change');
  if (ipCheck !== 'allowed') {
    return { outcome: ipCheck };
  }
  const { contactId, keyId, signature } = parsed.data;
  return toChangeOutcome(
    await dependencies.writer.verifyContact(authorization.session, contactId, keyId, signature),
  );
}
