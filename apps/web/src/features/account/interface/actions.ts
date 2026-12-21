'use server';

/**
 * Action serveur de la suppression du compte (ADR 0049).
 *
 * Toutes les décisions sont prises par le cas d'usage et la base ; l'action
 * ne fait que traduire le résultat et, après une suppression, expirer les
 * cookies du compte (la session n'existe plus en base : un appel à Supabase
 * pour se déconnecter échouerait et n'apporterait rien).
 *
 * Pourquoi pas de redirection ici : après le succès, le navigateur doit
 * encore effacer le coffre local des clés et les traces du compte (ADR 0049,
 * D2) ; c'est le composant qui navigue ensuite vers `/compte-supprime`.
 */
import { cookies } from 'next/headers';

import { SESSION_COOKIE_NAME } from '../../../server/supabase/clients';
import { DEVICE_COOKIE_NAME, readRequestContext } from '../../auth/interface/composition';
import { deleteOwnAccount, type AccountDeletionOutcome } from '../application/account-deletion';
import { createAccountDeletionDependencies } from './composition';

/** Résultat renvoyé au formulaire (aucun détail technique). */
export type AccountDeletionActionResult =
  | { readonly status: 'ok' }
  | {
      readonly status: 'error';
      readonly reason: Exclude<AccountDeletionOutcome['outcome'], 'deleted'>;
    };

/**
 * Expire les cookies de session (morceaux compris) et d'appareil du compte
 * supprimé, avec les attributs de leur pose (préfixe `__Host-` : Secure,
 * chemin `/`).
 */
async function expireAccountCookies(): Promise<void> {
  const store = await cookies();
  for (const { name } of store.getAll()) {
    if (name.startsWith(SESSION_COOKIE_NAME)) {
      store.set(name, '', { maxAge: 0, path: '/', secure: true, httpOnly: true, sameSite: 'lax' });
    }
  }
  store.set(DEVICE_COOKIE_NAME, '', {
    maxAge: 0,
    path: '/',
    secure: true,
    httpOnly: true,
    sameSite: 'strict',
  });
}

/**
 * Supprime définitivement le compte de la session courante.
 *
 * @param input - `{ confirmation, currentPassword, code? }`, non fiable
 *   (validé par Zod dans le cas d'usage).
 * @returns `ok` si le compte est supprimé (cookies expirés), sinon la raison
 *   du refus.
 * @throws Toute erreur inattendue d'un port est propagée sans détail.
 * @example
 * ```ts
 * const result = await deleteAccountAction({ confirmation, currentPassword, code });
 * if (result.status === 'ok') await wipeThenLeave();
 * ```
 */
export async function deleteAccountAction(input: unknown): Promise<AccountDeletionActionResult> {
  const result = await deleteOwnAccount(
    await createAccountDeletionDependencies(),
    await readRequestContext(),
    input,
  );
  if (result.outcome !== 'deleted') {
    return { status: 'error', reason: result.outcome };
  }
  await expireAccountCookies();
  return { status: 'ok' };
}
