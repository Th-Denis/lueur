/**
 * Ports de la suppression du compte (ADR 0049) : ce dont le cas d'usage a
 * besoin, sans dépendre de Supabase (architecture en couches).
 *
 * La réauthentification réutilise entièrement les ports des appareils
 * (session de preuve vérifiée en base, ADR 0012) : la suppression n'ajoute
 * qu'un port, celui qui appelle la fonction SQL décisionnaire.
 */
import type { VerifiedSession } from '../../auth/application/ports';
import type { DeviceDependencies } from '../../devices/application/ports';

/**
 * Réponse de la base à une demande de suppression :
 * - `deleted` : compte supprimé, cascades faites ;
 * - `reauthentication_required` : authentification trop ancienne (plus de
 *   10 minutes, ou `aal1` avec MFA) ; rien n'a changé ;
 * - `refused` : session sans appareil actif et vérifié (`42501`) ; rien n'a
 *   changé ;
 * - `failed` : panne ou réponse inattendue ; l'état est inconnu du serveur,
 *   mais la transaction SQL est atomique (tout ou rien).
 */
export type AccountRemovalResult = 'deleted' | 'reauthentication_required' | 'refused' | 'failed';

/** Port de suppression du compte de la requête. */
export interface AccountRemover {
  /**
   * Demande à la base de supprimer le compte du JWT de la requête
   * (`public.delete_own_account`, client « utilisateur », jamais
   * `service_role`) ; ne lève jamais.
   *
   * @returns La réponse de la base (voir `AccountRemovalResult`).
   */
  deleteOwnAccount(): Promise<AccountRemovalResult>;

  /**
   * Indique si la session courante est liée à un appareil actif et vérifié
   * (lecture sous RLS : un appareil voit toujours sa propre ligne) ; ne lève
   * jamais.
   *
   * Pourquoi avant la réauthentification (relecture de sécurité ADR 0049,
   * N4) : sans ce contrôle, un appareil non vérifié recevrait
   * `device_not_verified` seulement après un mot de passe JUSTE, ce qui
   * confirmerait le mot de passe et consommerait une tentative. La base
   * refait le contrôle de toute façon (`delete_own_account`).
   *
   * @param session - Session vérifiée de la requête.
   * @returns `true` ou `false` ; `null` si la lecture a échoué.
   */
  currentDeviceIsVerified(session: VerifiedSession): Promise<boolean | null>;
}

/** Dépendances du cas d'usage de suppression du compte. */
export interface AccountDeletionDependencies {
  /** Ports des appareils : session, MFA, email, réauthentification, alertes. */
  readonly devices: DeviceDependencies;
  /** Appel de la fonction SQL de suppression. */
  readonly accounts: AccountRemover;
}
