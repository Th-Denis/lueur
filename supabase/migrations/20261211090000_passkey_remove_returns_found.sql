-- =============================================================================
-- Migration 20261211090000_passkey_remove_returns_found
--
-- But (ADR 0032, D5 ; relecture de sécurité N1) : public.remove_passkey_backup
-- renvoie désormais un boolean, VRAI si et seulement si une sauvegarde par
-- passkey a été supprimée par CET appel (même transaction que le DELETE,
-- GET DIAGNOSTICS ROW_COUNT), FAUX pour un appel sans effet (passkey inconnue
-- de ce compte, déjà retirée, ou identifiant mal formé).
--
-- Pourquoi : l'action serveur « Retirer » décidait d'envoyer l'email d'alerte
-- (sans contenu) en lisant la présence de la passkey par
-- public.list_passkey_backups AVANT d'appeler le retrait. Entre les deux
-- appels, un autre retrait (ou un remplacement) concurrent pouvait changer
-- l'état : retrait effectif sans email d'alerte, ou deux emails pour un seul
-- retrait. Le résultat du DELETE lui-même est la seule source de vérité :
-- l'action serveur envoie l'email si et seulement si la fonction renvoie VRAI.
--
-- Inchangés, à l'identique de la migration 20261210090000 : signature
-- (p_user_id uuid, p_session_id uuid, p_credential_id text), SECURITY
-- DEFINER, search_path vide, VOLATILE, gardes et erreurs (22023 argument NULL,
-- 42501 appareil non vérifié, 23514 compteur passkey_backup_change
-- verrouillé), verrou de ligne avant le compteur (même ordre que
-- register_passkey_backup et deliver_passkey_backup), comptage des seuls
-- retraits effectifs, journal passkey_backup_removed (cible : la ligne),
-- EXECUTE pour service_role seulement.
--
-- Pourquoi DROP puis CREATE : CREATE OR REPLACE ne peut pas changer le type
-- de retour d'une fonction. Le DROP emporte les droits et le commentaire : ils
-- sont recréés ci-dessous, dans le même ordre que la migration d'origine.
-- Aucune vue ni fonction ne dépend d'elle (seuls des corps plpgsql y font
-- référence, et aucun dans la base) ; `restrict` le revérifie. La migration
-- s'exécute en une transaction : aucun appel ne voit la fonction absente.
--
-- Compatibilité : un appelant qui ignore le résultat (ancienne couche web)
-- continue de fonctionner (RPC PostgREST : data passe de null à un booléen).
--
-- Retour arrière : supabase/rollbacks/20261211090000_passkey_remove_returns_found.sql
-- (version void de la migration 20261210090000, à l'identique).
-- =============================================================================

drop function public.remove_passkey_backup(uuid, uuid, text) restrict;

-- Retrait : public.remove_passkey_backup (version boolean)
--
-- Appelée par l'action serveur « Retirer » de l'écran de gestion (Réglages →
-- Sécurité), après le compteur passkey_backup_change par IP. La passkey
-- elle-même reste dans le trousseau de l'utilisateur ; seule l'enveloppe
-- disparaît du serveur, et avec elle la récupération par cette passkey.
--
-- Contrôles : 22023 argument NULL ; 42501 appareil vérifié (même garde que
-- l'enregistrement). Idempotente : une passkey inconnue de ce compte (jamais
-- enregistrée, déjà retirée, ou identifiant mal formé, qui ne peut être en
-- table) ne fait rien, sans erreur, sans comptage ni journal, et renvoie
-- FAUX. Sinon, 23514 « trop de modifications des passkeys » si le compteur
-- passkey_backup_change du compte est verrouillé ; puis retrait, journal
-- (passkey_backup_removed, cible : la ligne retirée) et VRAI.
-- Pourquoi ne compter que les retraits effectifs : un appel sans effet
-- n'écrit rien (ni ligne, ni journal, ni email) ; le martèlement de l'API est
-- borné par le compteur par IP de l'action serveur. Pourquoi un retrait
-- effectif est limité (ADR 0032, D3) : il déclenche une écriture et un
-- événement ; borné par les ajouts, il reste dans le même budget journalier.
--
-- Pourquoi le résultat est sûr sous concurrence : la ligne est verrouillée
-- (FOR UPDATE) avant le compteur et le DELETE. Deux retraits simultanés de la
-- même passkey sont sérialisés : le second, réveillé après la validation du
-- premier, ne trouve plus la ligne et renvoie FAUX, sans compteur ni journal.
-- Un seul appel renvoie donc VRAI par ligne supprimée (un seul email).
--
-- SECURITY DEFINER : écrit la table, le compteur et le journal. VOLATILE.
create function public.remove_passkey_backup(
  p_user_id uuid,
  p_session_id uuid,
  p_credential_id text
)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_backup_id uuid;
  v_deleted_count integer;
begin
  if p_user_id is null or p_session_id is null or p_credential_id is null then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  if not private.session_has_verified_device(p_user_id, p_session_id) then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  -- Verrou de la ligne : un retrait et un remplacement simultanés de la même
  -- passkey sont traités l'un après l'autre.
  select b.id
  into v_backup_id
  from public.user_key_passkey_backups as b
  where b.user_id = p_user_id
    and b.credential_id = p_credential_id
  for update;

  if not found then
    return false;
  end if;

  if not private.consume_account_attempt('passkey_backup_change', p_user_id) then
    raise exception 'trop de modifications des passkeys' using errcode = 'check_violation';
  end if;

  delete from public.user_key_passkey_backups as b where b.id = v_backup_id;

  -- Nombre de lignes supprimées par CE DELETE (et non une lecture préalable) :
  -- c'est lui qui décide de l'email d'alerte côté serveur web (N1).
  get diagnostics v_deleted_count = row_count;

  -- Défensif : la ligne est verrouillée depuis le SELECT … FOR UPDATE, donc
  -- toujours supprimée ici ; si ce n'était pas le cas, rien n'est journalisé
  -- et l'appelant ne reçoit pas VRAI.
  if v_deleted_count = 0 then
    return false;
  end if;

  perform private.record_audit_event('passkey_backup_removed', p_user_id, v_backup_id);

  return true;
end;
$$;

comment on function public.remove_passkey_backup(uuid, uuid, text) is
  'Retire la sauvegarde par passkey p_credential_id du compte p_user_id (action serveur, service_role seulement, '
  'RPC PostgREST ; ADR 0032, D3), depuis la session p_session_id. Renvoie VRAI si et seulement si une '
  'sauvegarde a été supprimée par cet appel (même transaction que le DELETE ; l''action serveur n''envoie '
  'l''email d''alerte que dans ce cas, ADR 0032, D5), FAUX sinon. Erreurs : 22023 argument NULL ; 42501 '
  'session non liée à un appareil actif et vérifié du compte ; 23514 10 enregistrements ou retraits par 24 h '
  'atteints (passkey_backup_change). Idempotente : passkey inconnue de ce compte, FAUX sans erreur ni comptage '
  'ni journal ; ne touche jamais la sauvegarde d''un autre compte. Journalise passkey_backup_removed.';

revoke all on function public.remove_passkey_backup(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.remove_passkey_backup(uuid, uuid, text) to service_role;
