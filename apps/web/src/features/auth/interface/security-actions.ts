'use server';

/**
 * Actions serveur de la sécurité du compte (étape 3b-2) : étape MFA de la
 * connexion, activation et retrait de la MFA, changement du mot de passe,
 * déconnexion de tous les appareils.
 *
 * Mêmes règles que `actions.ts` : protection CSRF native des actions serveur
 * (Origin comparé à Host), entrées revalidées par Zod dans les cas d'usage,
 * identité tirée de la session vérifiée, aucune donnée saisie journalisée ni
 * renvoyée (règle 5). Seule exception voulue : les codes de secours générés,
 * renvoyés UNE fois au formulaire d'activation pour être notés.
 */
import { redirect } from 'next/navigation';

import { changePassword, signOutEverywhere } from '../application/account-security';
import {
  confirmTotpEnrollment,
  disableTotp,
  startTotpEnrollment,
  redeemRecoveryCodeAtSignIn,
  verifyTotpAtSignIn,
} from '../application/mfa';
import { resolveNextPage } from '../application/session';
import { createAuthDependencies, readRequestContext } from './composition';
import {
  AUTH_MESSAGES,
  errorState,
  successState,
  type EnrollmentFormState,
  type FormState,
} from './form-state';

/** Page des réglages de sécurité. */
const SECURITY_SETTINGS_PAGE = '/reglages/securite';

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
 * Étape MFA de la connexion : code de l'application d'authentification.
 *
 * @param _previous - État précédent (inutilisé).
 * @param formData - Champs `code` et `next` (page demandée, liste fermée).
 * @returns Le nouvel état du formulaire (en cas d'échec).
 */
export async function verifyTotpAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const next = resolveNextPage(field(formData, 'next'));
  const result = await verifyTotpAtSignIn(
    await createAuthDependencies(),
    await readRequestContext(),
    { code: field(formData, 'code') },
  );
  switch (result.outcome) {
    case 'verified':
      return redirect(result.needsPseudo && next === '/espace' ? '/bienvenue' : next);
    case 'not_required':
      return redirect(next);
    case 'recovered':
    case 'invalid_input':
    case 'rejected':
      return errorState(AUTH_MESSAGES.mfaRejected);
    case 'throttled':
      return errorState(AUTH_MESSAGES.throttled);
    case 'not_signed_in':
      return errorState(AUTH_MESSAGES.notSignedIn);
    case 'unavailable':
      return errorState(AUTH_MESSAGES.unavailable);
  }
}

/**
 * Étape MFA de la connexion : code de secours (retire la MFA du compte).
 *
 * @param _previous - État précédent (inutilisé).
 * @param formData - Champ `code`.
 * @returns Le nouvel état du formulaire (en cas d'échec).
 */
export async function recoveryCodeAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const next = resolveNextPage(field(formData, 'next'));
  const result = await redeemRecoveryCodeAtSignIn(
    await createAuthDependencies(),
    await readRequestContext(),
    { code: field(formData, 'code') },
  );
  switch (result.outcome) {
    case 'recovered':
      // Réinitialisation en cours : y retourner ; sinon, réglages (réactiver).
      return redirect(next === '/espace' ? `${SECURITY_SETTINGS_PAGE}?secours=utilise` : next);
    case 'not_required':
    case 'verified':
      return redirect(next);
    case 'invalid_input':
    case 'rejected':
      return errorState(AUTH_MESSAGES.recoveryCodeRejected);
    case 'throttled':
      return errorState(AUTH_MESSAGES.throttled);
    case 'not_signed_in':
      return errorState(AUTH_MESSAGES.notSignedIn);
    case 'unavailable':
      return errorState(AUTH_MESSAGES.unavailable);
  }
}

/**
 * Changement du mot de passe depuis les réglages.
 *
 * @param _previous - État précédent (inutilisé).
 * @param formData - Champs `currentPassword`, `password`, `confirmation`.
 * @returns Le nouvel état du formulaire.
 */
export async function changePasswordAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const result = await changePassword(await createAuthDependencies(), await readRequestContext(), {
    currentPassword: field(formData, 'currentPassword'),
    password: field(formData, 'password'),
    confirmation: field(formData, 'confirmation'),
  });
  switch (result.outcome) {
    case 'updated':
      return result.othersSignedOut
        ? successState(AUTH_MESSAGES.passwordUpdated)
        : errorState(AUTH_MESSAGES.passwordUpdatedOthersPending);
    case 'invalid_input':
      return errorState(result.message);
    case 'pwned_password':
      return errorState(AUTH_MESSAGES.pwnedPassword);
    case 'rejected':
      return errorState(AUTH_MESSAGES.currentPasswordRejected);
    case 'reauthentication_required':
      return errorState(AUTH_MESSAGES.reauthenticationRequired);
    case 'mfa_required':
      return errorState(AUTH_MESSAGES.mfaRequired);
    case 'throttled':
      return errorState(AUTH_MESSAGES.throttled);
    case 'not_signed_in':
      return errorState(AUTH_MESSAGES.notSignedIn);
    case 'unavailable':
      return errorState(AUTH_MESSAGES.unavailable);
  }
}

/**
 * Début de l'activation de la MFA : QR code et secret.
 *
 * @returns L'état du parcours d'activation.
 */
export async function startMfaEnrollmentAction(): Promise<EnrollmentFormState> {
  const result = await startTotpEnrollment(
    await createAuthDependencies(),
    await readRequestContext(),
  );
  switch (result.outcome) {
    case 'started':
      return {
        status: 'idle',
        pending: {
          factorId: result.enrollment.factorId,
          // SVG affiché par une balise <img> : aucun script ne s'y exécute.
          qrCodeDataUrl: `data:image/svg+xml;utf8,${encodeURIComponent(result.enrollment.qrCodeSvg)}`,
          secret: result.enrollment.secret,
        },
      };
    case 'already_enabled':
      return errorState(AUTH_MESSAGES.mfaAlreadyEnabled);
    case 'reauthentication_required':
      return errorState(AUTH_MESSAGES.reauthenticationRequired);
    case 'not_signed_in':
      return errorState(AUTH_MESSAGES.notSignedIn);
    case 'unavailable':
      return errorState(AUTH_MESSAGES.unavailable);
  }
}

/**
 * Confirmation de l'activation par un premier code ; renvoie les codes de
 * secours, une seule fois.
 *
 * @param previous - État précédent (facteur en attente, réaffiché si le code est faux).
 * @param formData - Champs `factorId` et `code`.
 * @returns L'état du parcours d'activation.
 */
export async function confirmMfaEnrollmentAction(
  previous: EnrollmentFormState,
  formData: FormData,
): Promise<EnrollmentFormState> {
  const result = await confirmTotpEnrollment(
    await createAuthDependencies(),
    await readRequestContext(),
    { factorId: field(formData, 'factorId'), code: field(formData, 'code') },
  );
  // Un code faux garde le QR code affiché, pour réessayer.
  const keepPending = previous.pending === undefined ? {} : { pending: previous.pending };
  switch (result.outcome) {
    case 'enabled':
      return { ...successState(AUTH_MESSAGES.mfaEnabled), recoveryCodes: result.recoveryCodes };
    case 'invalid_input':
    case 'rejected':
      return { ...errorState(AUTH_MESSAGES.mfaRejected), ...keepPending };
    case 'throttled':
      return { ...errorState(AUTH_MESSAGES.throttled), ...keepPending };
    case 'expired':
      return errorState(AUTH_MESSAGES.enrollmentExpired);
    case 'reauthentication_required':
      return errorState(AUTH_MESSAGES.reauthenticationRequired);
    case 'not_signed_in':
      return errorState(AUTH_MESSAGES.notSignedIn);
    case 'unavailable':
      return errorState(AUTH_MESSAGES.unavailable);
  }
}

/**
 * Retrait de la MFA depuis les réglages.
 *
 * @returns Le nouvel état du formulaire.
 */
export async function disableMfaAction(): Promise<FormState> {
  const result = await disableTotp(await createAuthDependencies(), await readRequestContext());
  switch (result.outcome) {
    case 'disabled':
      return successState(AUTH_MESSAGES.mfaDisabled);
    case 'not_enabled':
      return errorState(AUTH_MESSAGES.mfaNotEnabled);
    case 'reauthentication_required':
      return errorState(AUTH_MESSAGES.reauthenticationRequired);
    case 'not_signed_in':
      return errorState(AUTH_MESSAGES.notSignedIn);
    case 'unavailable':
      return errorState(AUTH_MESSAGES.unavailable);
  }
}

/**
 * Déconnexion de tous les appareils, y compris celui-ci.
 *
 * @returns Le nouvel état du formulaire (en cas d'échec) ; redirige sinon.
 */
export async function signOutEverywhereAction(): Promise<FormState> {
  const result = await signOutEverywhere(
    await createAuthDependencies(),
    await readRequestContext(),
  );
  switch (result) {
    case 'signed_out':
      return redirect('/connexion?deconnexion=tous');
    case 'mfa_required':
      return errorState(AUTH_MESSAGES.mfaRequired);
    case 'not_signed_in':
      return errorState(AUTH_MESSAGES.notSignedIn);
    case 'failed':
      return errorState(AUTH_MESSAGES.signOutEverywhereFailed);
  }
}
