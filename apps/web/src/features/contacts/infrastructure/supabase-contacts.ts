/**
 * Adaptateurs Supabase des contacts et des invitations (étape 4b, ADR 0013).
 *
 * - `createSupabaseContactDirectory` : lecture sous le JWT de l'utilisateur.
 *   La RLS ne montre que ses lignes de contacts et ses invitations reçues en
 *   attente ; la vue `contact_profiles` ne donne que `user_id` et `pseudo`,
 *   et seulement pour ses contacts et ses invitants. Rien n'est visible sans
 *   appareil vérifié.
 * - `createSupabaseContactWriter` : appels RPC aux fonctions `service_role`
 *   (`send_contact_invitation`, `accept_contact_invitation`,
 *   `decline_contact_invitation`, `remove_contact`), qui reçoivent la session
 *   du JWT vérifié et décident seules.
 *
 * Codes d'erreur de la base (contrat de la migration 20261130100000) :
 * - 42501 : opération non autorisée (appareil non vérifié, pas de pseudo,
 *   compte inerte) ;
 * - 23514 : plafond d'invitations du compte atteint ;
 * - P0002 : invitation introuvable (inconnue, close, expirée, d'un autre
 *   compte ou d'un invitant inerte : indistincts).
 * Toute autre erreur est une panne, signalée par un code technique anonyme ;
 * aucun message de la base n'est relayé (règle 5).
 */
// Fait échouer le build si ce module est importé côté client (relecture 3b, N5).
import 'server-only';

import { reportTechnicalEvent } from '../../../server/observability/technical-events';
import type { LueurSupabaseClient } from '../../../server/supabase/clients';
import type {
  ContactDirectory,
  ContactSummary,
  ContactWriter,
  ContactWriteResult,
  ReceivedInvitation,
} from '../application/ports';

/**
 * Plafonds de lecture. Pourquoi : une page ne doit jamais charger une liste
 * sans borne ; ces valeurs dépassent largement l'usage visé (une famille).
 */
const MAX_CONTACTS = 500;
const MAX_INVITATIONS = 100;

/** Erreur PostgREST réduite à son code SQLSTATE. */
interface DatabaseError {
  readonly code?: string;
}

/**
 * Traduit une erreur d'écriture de la base en résultat fermé.
 *
 * @param error - Erreur renvoyée par PostgREST.
 * @returns `forbidden`, `not_found`, ou `failed` (signalé) pour toute autre erreur.
 */
function toWriteFailure(error: DatabaseError): Exclude<ContactWriteResult, 'done'> {
  if (error.code === '42501') {
    return 'forbidden';
  }
  if (error.code === 'P0002') {
    return 'not_found';
  }
  reportTechnicalEvent('error', 'contact_store_unavailable');
  return 'failed';
}

/**
 * Crée le port de lecture des contacts.
 *
 * @param userClient - Client Supabase sous le JWT de l'utilisateur.
 * @returns Le port `ContactDirectory`.
 * @example
 * ```ts
 * const directory = createSupabaseContactDirectory(await createUserSupabaseClient());
 * ```
 */
export function createSupabaseContactDirectory(userClient: LueurSupabaseClient): ContactDirectory {
  return {
    async readOverview(session) {
      // Trois lectures indépendantes, en parallèle ; colonnes toujours
      // nommées (jamais de `select *`, ADR 0013).
      const [contacts, invitations, profiles] = await Promise.all([
        userClient
          .from('contacts')
          .select('contact_id')
          .eq('owner_id', session.userId)
          .limit(MAX_CONTACTS),
        userClient
          .from('contact_invitations')
          .select('id, inviter_id')
          .eq('invitee_id', session.userId)
          .eq('status', 'pending')
          .order('created_at', { ascending: false })
          .limit(MAX_INVITATIONS),
        userClient
          .from('contact_profiles')
          .select('user_id, pseudo')
          .limit(MAX_CONTACTS + MAX_INVITATIONS),
      ]);
      if (contacts.error !== null || invitations.error !== null || profiles.error !== null) {
        reportTechnicalEvent('error', 'contact_store_unavailable');
        return null;
      }
      const pseudos = new Map<string, string>();
      for (const profile of profiles.data) {
        if (profile.user_id !== null && profile.pseudo !== null) {
          pseudos.set(profile.user_id, profile.pseudo);
        }
      }
      // Une ligne sans pseudo visible est ignorée plutôt qu'affichée sans
      // nom : la vue la masque (invitant devenu inerte, invitation expirée
      // entre les lectures), et la base refuserait de toute façon d'y répondre.
      const contactSummaries: ContactSummary[] = [];
      for (const row of contacts.data) {
        const pseudo = pseudos.get(row.contact_id);
        if (pseudo !== undefined) {
          contactSummaries.push({ userId: row.contact_id, pseudo });
        }
      }
      const received: ReceivedInvitation[] = [];
      for (const row of invitations.data) {
        const pseudo = pseudos.get(row.inviter_id);
        if (pseudo !== undefined) {
          received.push({ id: row.id, inviterPseudo: pseudo });
        }
      }
      return { contacts: contactSummaries, invitations: received };
    },
  };
}

/**
 * Crée le port d'écriture des contacts.
 *
 * @param serviceClient - Client Supabase `service_role` (serveur seulement).
 * @returns Le port `ContactWriter`.
 * @example
 * ```ts
 * const writer = createSupabaseContactWriter(createServiceSupabaseClient());
 * ```
 */
export function createSupabaseContactWriter(serviceClient: LueurSupabaseClient): ContactWriter {
  return {
    async sendInvitation(session, target) {
      const { data, error } = await serviceClient.rpc('send_contact_invitation', {
        p_inviter_id: session.userId,
        p_session_id: session.sessionId,
        ...(target.kind === 'email'
          ? { p_invitee_email: target.email }
          : { p_invitee_pseudo: target.pseudo }),
      });
      if (error !== null) {
        if (error.code === '23514') {
          return { outcome: 'throttled' };
        }
        const failure = toWriteFailure(error);
        // P0002 n'est pas un résultat prévu de l'envoi : traité comme une panne.
        return { outcome: failure === 'forbidden' ? 'forbidden' : 'failed' };
      }
      // Les types générés disent `string`, mais la fonction renvoie NULL dans
      // tous les cas silencieux (rapport du data-architect, 4a) : on vérifie
      // la forme plutôt que de croire le type.
      return { outcome: 'processed', notifyUserId: typeof data === 'string' ? data : null };
    },

    async acceptInvitation(session, invitationId) {
      const { error } = await serviceClient.rpc('accept_contact_invitation', {
        p_user_id: session.userId,
        p_session_id: session.sessionId,
        p_invitation_id: invitationId,
      });
      return error === null ? 'done' : toWriteFailure(error);
    },

    async declineInvitation(session, invitationId) {
      const { error } = await serviceClient.rpc('decline_contact_invitation', {
        p_user_id: session.userId,
        p_session_id: session.sessionId,
        p_invitation_id: invitationId,
      });
      return error === null ? 'done' : toWriteFailure(error);
    },

    async removeContact(session, contactId) {
      const { data, error } = await serviceClient.rpc('remove_contact', {
        p_user_id: session.userId,
        p_session_id: session.sessionId,
        p_contact_id: contactId,
      });
      if (error !== null) {
        return toWriteFailure(error);
      }
      // `false` : ce compte n'était pas un contact (ou l'IDOR d'un tiers).
      return data ? 'done' : 'not_found';
    },
  };
}
