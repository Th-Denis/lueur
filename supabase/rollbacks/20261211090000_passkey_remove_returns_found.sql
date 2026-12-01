-- =============================================================================
-- Retour arrière de la migration 20261211090000_passkey_remove_returns_found
--
-- Annule exactement ce que fait la migration. Vérifié en CI par
-- `pnpm db:check-rollbacks` : après ce script, la structure doit être
-- identique à celle d'avant la migration (état après 20261210090000).
--
-- Rétablit public.remove_passkey_backup dans sa version `returns void` de la
-- migration 20261210090000, à l'identique (corps, commentaire, droits :
-- EXECUTE pour service_role seulement, révoqué pour public, anon et
-- authenticated, dans le même ordre). DROP puis CREATE : CREATE OR REPLACE ne
-- peut pas changer le type de retour.
--
-- À n'exécuter qu'avec un serveur web qui ne se fie plus au booléen renvoyé
-- pour décider de l'email d'alerte (sinon : data null, lu comme « rien
-- retiré », et plus aucun email d'alerte après un retrait). Aucune donnée
-- n'est touchée.
--
-- Pourquoi `restrict` : si un objet plus récent dépend de la fonction, le
-- retour arrière échoue au lieu de le supprimer en silence.
-- =============================================================================

drop function public.remove_passkey_backup(uuid, uuid, text) restrict;

-- Version de la migration 20261210090000.
create function public.remove_passkey_backup(
  p_user_id uuid,
  p_session_id uuid,
  p_credential_id text
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_backup_id uuid;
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
    return;
  end if;

  if not private.consume_account_attempt('passkey_backup_change', p_user_id) then
    raise exception 'trop de modifications des passkeys' using errcode = 'check_violation';
  end if;

  delete from public.user_key_passkey_backups as b where b.id = v_backup_id;

  perform private.record_audit_event('passkey_backup_removed', p_user_id, v_backup_id);
end;
$$;

comment on function public.remove_passkey_backup(uuid, uuid, text) is
  'Retire la sauvegarde par passkey p_credential_id du compte p_user_id (action serveur, service_role seulement, '
  'RPC PostgREST ; ADR 0032, D3), depuis la session p_session_id. Erreurs : 22023 argument NULL ; 42501 '
  'session non liée à un appareil actif et vérifié du compte ; 23514 10 enregistrements ou retraits par 24 h '
  'atteints (passkey_backup_change). Idempotente : passkey inconnue de ce compte, sans erreur ni comptage ni '
  'journal ; ne touche jamais la sauvegarde d''un autre compte. Journalise passkey_backup_removed.';

revoke all on function public.remove_passkey_backup(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.remove_passkey_backup(uuid, uuid, text) to service_role;
