/**
 * Cas d'usage de la suppression du compte (ADR 0049).
 *
 * Contrôles, dans cet ordre :
 * 1. entrée validée par Zod (règle 13) : confirmation tapée exacte, mot de
 *    passe, code TOTP borné ; rien n'est appelé avec une entrée invalide ;
 * 2. session vérifiée (identité tirée du JWT, jamais du corps de la requête,
 *    ADR 0008, N3) et étape MFA revérifiée (`aal2` si le compte l'a activée) :
 *    une action serveur s'appelle sans passer par sa page (3b-2, D3) ;
 * 3. appareil actif et vérifié (lu sous RLS) AVANT la réauthentification :
 *    un appareil sans clés ne teste pas le mot de passe (relecture N4) ; puis
 *    adresse email lue dans Supabase Auth AVANT la suppression, pour l'alerte
 *    de confirmation (le compte n'existe plus ensuite) ;
 * 4. réauthentification par le mot de passe (et le TOTP si MFA) : session de
 *    preuve vérifiée en base, compteurs `sign_in` et `mfa_verify`, anti-rejeu
 *    (ADR 0012, `reauthenticateWithPassword`) ;
 * 5. suppression décidée par la base (`public.delete_own_account`) : appareil
 *    actif et vérifié, authentification de moins de 10 minutes, `aal2` si
 *    MFA ; journal `account_deleted` et cascades dans la même transaction.
 *
 * Pourquoi redemander le mot de passe même juste après une connexion : une
 * action irréversible mérite une saisie explicite (ADR 0049, D2), et la
 * preuve attachée à la session satisfait la base sans dépendre de l'âge de
 * la connexion.
 */
import { accountDeletionInputSchema } from '@lueur/core';

import { checkSecondFactor } from '../../auth/application/mfa';
import type { RequestContext } from '../../auth/application/ports';
import { sendSecurityAlert } from '../../auth/application/security-alerts';
import { reauthenticateWithPassword } from '../../devices/application/device-management';
import type { AccountDeletionDependencies } from './ports';

/** Résultat d'une demande de suppression du compte. */
export type AccountDeletionOutcome =
  | { readonly outcome: 'deleted' }
  | { readonly outcome: 'invalid_input' }
  | { readonly outcome: 'not_signed_in' }
  | { readonly outcome: 'mfa_required' }
  /** Le compte a la MFA : le code TOTP est exigé en plus du mot de passe. */
  | { readonly outcome: 'code_required' }
  /** Mot de passe ou code incorrect (indistincts), ou code déjà présenté. */
  | { readonly outcome: 'rejected' }
  | { readonly outcome: 'throttled' }
  /**
   * Session sans appareil actif et vérifié : la base refuse (ADR 0049, D1).
   * L'utilisateur doit d'abord retrouver ses clés sur cet appareil, ou écrire
   * à l'adresse de contact s'il les a toutes perdues.
   */
  | { readonly outcome: 'device_not_verified' }
  | { readonly outcome: 'unavailable' };

/**
 * Supprime définitivement le compte de la session courante, puis prévient le
 * titulaire par email (texte fixe, sans contenu : règle 10).
 *
 * @param dependencies - Ports d'infrastructure.
 * @param context - IP de la requête (compteurs et journal de la
 *   réauthentification).
 * @param input - Corps de la requête (`{ confirmation, currentPassword,
 *   code? }`), non fiable.
 * @returns Le résultat ; `unavailable` si un port ne répond pas (refus
 *   fermé : rien n'est supprimé sans réponse positive de la base). Un échec
 *   d'envoi de l'email ne change pas le résultat (la suppression est faite).
 * @throws Toute erreur inattendue d'un port est propagée sans détail.
 * @example
 * ```ts
 * const result = await deleteOwnAccount(deps, context, {
 *   confirmation: 'SUPPRIMER',
 *   currentPassword,
 *   code, // exigé si le compte a la MFA (sinon `code_required`)
 * });
 * if (result.outcome === 'deleted') wipeThisDeviceThenLeave();
 * ```
 */
export async function deleteOwnAccount(
  dependencies: AccountDeletionDependencies,
  context: RequestContext,
  input: unknown,
): Promise<AccountDeletionOutcome> {
  // 1. Forme de l'entrée d'abord : une demande mal formée ne coûte aucun appel.
  const parsed = accountDeletionInputSchema.safeParse(input);
  if (!parsed.success) {
    return { outcome: 'invalid_input' };
  }
  const { auth } = dependencies.devices;

  // 2. Session vérifiée et étape MFA satisfaite.
  const session = await auth.authProvider.getVerifiedSession();
  if (session === null) {
    return { outcome: 'not_signed_in' };
  }
  const secondFactor = await checkSecondFactor(auth, session);
  if (secondFactor !== 'satisfied') {
    return { outcome: secondFactor === 'mfa_required' ? 'mfa_required' : 'unavailable' };
  }

  // 3. Appareil vérifié AVANT tout secret (relecture de sécurité ADR 0049, N4) :
  // un appareil sans clés ne doit ni tester le mot de passe ni consommer une
  // tentative. Lecture impossible : refus fermé.
  const deviceVerified = await dependencies.accounts.currentDeviceIsVerified(session);
  if (deviceVerified === null) {
    return { outcome: 'unavailable' };
  }
  if (!deviceVerified) {
    return { outcome: 'device_not_verified' };
  }

  // 3 (suite). Adresse lue avant : après la suppression, l'API d'administration ne
  // connaît plus le compte. Illisible : refus fermé, plutôt qu'une suppression
  // sans aucune trace envoyée au titulaire.
  const email = await auth.administration.getEmail(session.userId);
  if (email === null) {
    return { outcome: 'unavailable' };
  }

  // 4. Réauthentification (ADR 0012). Ses propres contrôles (session, MFA,
  // Zod) se répètent : c'est voulu, le cas d'usage reste sûr appelé seul.
  const { currentPassword, code } = parsed.data;
  const reauthentication = await reauthenticateWithPassword(
    dependencies.devices,
    context,
    code === undefined ? { currentPassword } : { currentPassword, code },
  );
  if (reauthentication.outcome !== 'reauthenticated') {
    return reauthentication;
  }

  // 5. La base décide et supprime.
  const removal = await dependencies.accounts.deleteOwnAccount();
  switch (removal) {
    case 'deleted':
      break;
    case 'refused':
      return { outcome: 'device_not_verified' };
    case 'reauthentication_required':
      // Preuve tout juste enregistrée mais refusée : course avec une
      // déconnexion, ou horloge. Rien n'a été supprimé ; l'utilisateur
      // réessaie.
      return { outcome: 'unavailable' };
    case 'failed':
      return { outcome: 'unavailable' };
  }

  // L'alerte suit la base, jamais l'inverse : elle ne décrit qu'une
  // suppression réellement faite. Hors plafond (un seul envoi possible).
  await sendSecurityAlert(auth, session.userId, 'account_deleted', email);
  return { outcome: 'deleted' };
}
