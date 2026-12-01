'use server';

/**
 * Actions serveur de l'authentification web (couche interface).
 *
 * Rôle : recevoir les formulaires, assembler les dépendances, appeler le cas
 * d'usage, traduire son résultat en message ou en redirection.
 *
 * Sécurité :
 * - les actions serveur de Next.js n'acceptent que des requêtes POST dont
 *   l'en-tête Origin correspond à Host : protection CSRF native ;
 * - toutes les entrées sont revalidées par Zod dans les cas d'usage, même si
 *   le formulaire les a déjà contrôlées (règle 13) ;
 * - l'identité vient de la session vérifiée, jamais du formulaire (N3) ;
 * - aucune donnée saisie n'est journalisée ni renvoyée (règle 5).
 */
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';

import { requestEmailLink } from '../application/email-links';
import {
  choosePseudo,
  completePasswordReset,
  DEFAULT_NEXT_PAGE,
  MFA_PAGE,
  signOutCurrentSession,
} from '../application/session';
import { signIn } from '../application/sign-in';
import { signUp } from '../application/sign-up';
import {
  createAuthDependencies,
  readDeviceCookie,
  readDeviceName,
  readRequestContext,
  writeDeviceCookie,
} from './composition';
import { SESSION_COOKIE_NAME } from '../../../server/supabase/clients';
import { COPIED_SESSION_NOTICE } from './copied-session';
import { AUTH_MESSAGES, errorState, successState, type FormState } from './form-state';

/**
 * Lit un champ texte d'un formulaire (absent ou fichier → chaîne vide).
 *
 * @param formData - Données du formulaire.
 * @param name - Nom du champ.
 * @returns La valeur texte.
 */
function field(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === 'string' ? value : '';
}

/**
 * Inscription.
 *
 * @param _previous - État précédent (inutilisé).
 * @param formData - Champs `email`, `password`, `timezone`.
 * @returns Le nouvel état du formulaire.
 */
export async function signUpAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const result = await signUp(await createAuthDependencies(), await readRequestContext(), {
    email: field(formData, 'email'),
    password: field(formData, 'password'),
    timezone: field(formData, 'timezone'),
  });
  switch (result.outcome) {
    case 'requested':
      return successState(AUTH_MESSAGES.signUpRequested);
    case 'invalid_input':
      return errorState(result.message);
    case 'pwned_password':
      return errorState(AUTH_MESSAGES.pwnedPassword);
    case 'throttled':
      return errorState(AUTH_MESSAGES.throttled);
    case 'unavailable':
      return errorState(AUTH_MESSAGES.unavailable);
  }
}

/**
 * Connexion par mot de passe ; redirige vers l'espace (ou le choix du pseudo).
 *
 * @param _previous - État précédent (inutilisé).
 * @param formData - Champs `email`, `password`, `timezone`.
 * @returns Le nouvel état du formulaire (en cas d'échec).
 */
export async function signInAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const result = await signIn(await createAuthDependencies(), await readRequestContext(), {
    email: field(formData, 'email'),
    password: field(formData, 'password'),
    timezone: field(formData, 'timezone'),
    deviceCookie: await readDeviceCookie(),
    deviceName: await readDeviceName(),
  });
  switch (result.outcome) {
    case 'signed_in':
      await writeDeviceCookie(result.deviceCookie);
      // `redirect` interrompt l'action (type `never`). Étape MFA d'abord.
      if (result.needsMfa) {
        return redirect(MFA_PAGE);
      }
      return redirect(result.needsPseudo ? '/bienvenue' : DEFAULT_NEXT_PAGE);
    case 'invalid_input':
    case 'rejected':
      return errorState(AUTH_MESSAGES.signInRejected);
    case 'throttled':
      return errorState(AUTH_MESSAGES.throttled);
    case 'device_limit_reached':
      return errorState(AUTH_MESSAGES.deviceLimit);
    case 'unavailable':
      return errorState(AUTH_MESSAGES.unavailable);
  }
}

/**
 * Demande d'un lien par email (lien magique ou réinitialisation).
 *
 * @param kind - Nature du lien.
 * @param formData - Champ `email`.
 * @returns Le nouvel état du formulaire.
 */
async function emailLinkAction(
  kind: 'magic_link' | 'password_reset',
  formData: FormData,
): Promise<FormState> {
  const result = await requestEmailLink(
    await createAuthDependencies(),
    await readRequestContext(),
    kind,
    { email: field(formData, 'email') },
  );
  switch (result.outcome) {
    case 'requested':
      return successState(AUTH_MESSAGES.emailLinkRequested);
    case 'invalid_input':
      return errorState(AUTH_MESSAGES.invalidInput);
    case 'throttled':
      return errorState(AUTH_MESSAGES.throttled);
    case 'unavailable':
      return errorState(AUTH_MESSAGES.unavailable);
  }
}

/**
 * Demande d'un lien magique de connexion.
 *
 * @param _previous - État précédent (inutilisé).
 * @param formData - Champ `email`.
 * @returns Le nouvel état du formulaire.
 */
export async function magicLinkAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  return emailLinkAction('magic_link', formData);
}

/**
 * Demande d'un lien de réinitialisation du mot de passe.
 *
 * @param _previous - État précédent (inutilisé).
 * @param formData - Champ `email`.
 * @returns Le nouvel état du formulaire.
 */
export async function passwordResetRequestAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  return emailLinkAction('password_reset', formData);
}

/**
 * Nouveau mot de passe après un lien de réinitialisation.
 *
 * @param _previous - État précédent (inutilisé).
 * @param formData - Champs `password`, `confirmation`.
 * @returns Le nouvel état du formulaire.
 */
export async function passwordResetAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const result = await completePasswordReset(
    await createAuthDependencies(),
    await readRequestContext(),
    { password: field(formData, 'password'), confirmation: field(formData, 'confirmation') },
  );
  switch (result.outcome) {
    case 'updated':
      return result.othersSignedOut
        ? successState(AUTH_MESSAGES.passwordUpdated)
        : errorState(AUTH_MESSAGES.passwordUpdatedOthersPending);
    case 'invalid_input':
      return errorState(result.message);
    case 'pwned_password':
      return errorState(AUTH_MESSAGES.pwnedPassword);
    case 'not_allowed':
      return errorState(AUTH_MESSAGES.passwordResetNotAllowed);
    case 'mfa_required':
      return errorState(AUTH_MESSAGES.mfaRequiredForReset);
    case 'unavailable':
      return errorState(AUTH_MESSAGES.unavailable);
  }
}

/**
 * Choix du pseudo ; redirige vers l'espace en cas de succès.
 *
 * @param _previous - État précédent (inutilisé).
 * @param formData - Champ `pseudo`.
 * @returns Le nouvel état du formulaire (en cas d'échec).
 */
export async function choosePseudoAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const result = await choosePseudo(await createAuthDependencies(), await readRequestContext(), {
    pseudo: field(formData, 'pseudo'),
  });
  switch (result.outcome) {
    case 'set':
      return redirect(DEFAULT_NEXT_PAGE);
    case 'invalid_input':
      return errorState(result.message);
    case 'unavailable_pseudo':
      return errorState(AUTH_MESSAGES.pseudoUnavailable);
    case 'rejected':
      return errorState(AUTH_MESSAGES.pseudoRejected);
    case 'throttled':
      return errorState(AUTH_MESSAGES.throttled);
    case 'not_signed_in':
      return errorState(AUTH_MESSAGES.notSignedIn);
    case 'mfa_required':
      return errorState(AUTH_MESSAGES.mfaRequired);
    case 'unavailable':
      return errorState(AUTH_MESSAGES.unavailable);
  }
}

/**
 * Déconnexion de la session courante, puis retour à la page de connexion.
 */
export async function signOutAction(): Promise<void> {
  await signOutCurrentSession(await createAuthDependencies(), await readRequestContext());
  redirect('/connexion');
}

/**
 * Quitte, dans CE navigateur seulement, une session copiée d'un autre
 * contexte (ADR 0031) : l'application installée sur iPhone reçoit une copie
 * des cookies de Safari, donc la même session, mais pas les clés du coffre
 * local.
 *
 * Pourquoi n'effacer que les cookies, sans appel à Supabase : révoquer la
 * session déconnecterait aussi Safari, qui la partage. Les cookies de session
 * de la requête sont expirés dans la réponse ; la session reste valable pour
 * Safari. Rien n'est lu ni journalisé ; l'action n'agit que sur les cookies
 * de son appelant. La personne se reconnecte ensuite dans l'application, qui
 * devient un appareil distinct et retrouve ses clés comme tout nouvel
 * appareil.
 *
 * @returns Ne revient pas : redirection vers « /connexion » avec un avis.
 */
export async function leaveCopiedSessionAction(): Promise<void> {
  const store = await cookies();
  for (const { name } of store.getAll()) {
    if (name.startsWith(SESSION_COOKIE_NAME)) {
      // Mêmes attributs que la pose (préfixe __Host- : Secure, chemin /).
      store.set(name, '', { maxAge: 0, path: '/', secure: true, httpOnly: true, sameSite: 'lax' });
    }
  }
  redirect(`/connexion?app=${COPIED_SESSION_NOTICE}`);
}
