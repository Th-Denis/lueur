-- =============================================================================
-- Retour arrière de la migration 20261221100000_session_lifetime
--
-- Annule exactement ce que crée la migration, dans l'ordre inverse. Vérifié
-- en CI par `pnpm db:check-rollbacks` : après ce script, la structure doit
-- être identique à celle d'avant la migration (état après 20261219090000).
--
-- Effet : les sessions Supabase Auth redeviennent sans fin de vie (limite N4
-- de l'ADR 0008). À n'exécuter qu'avec un serveur web qui ne lit plus la
-- colonne expired_sessions de public.run_maintenance_purges (revenir aussi au
-- code applicatif d'avant).
--
-- Aucune garde : les sessions déjà purgées ne reviennent pas (leurs
-- titulaires se reconnectent) ; aucune donnée propre à la migration n'est
-- perdue.
--
-- Pourquoi `restrict` : si un objet plus récent dépend encore de ces objets,
-- le retour arrière échoue au lieu de le supprimer en silence.
-- =============================================================================

-- 5. run_maintenance_purges de la migration 20261218090000 (neuf colonnes ;
-- DROP puis CREATE : le type de retour change).
drop function public.run_maintenance_purges() restrict;

create function public.run_maintenance_purges()
returns table (
  audit_events bigint,
  auth_attempts bigint,
  released_pseudos bigint,
  contact_invitations bigint,
  contact_invitation_cooldowns bigint,
  calendars bigint,
  pending_items bigint,
  security_signal_counts bigint,
  device_transfers bigint
)
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  -- Second appel simultané : rien (sans attendre), aucune ligne.
  if not pg_catalog.pg_try_advisory_xact_lock(
    pg_catalog.hashtextextended('lueur.run_maintenance_purges', 0)
  ) then
    return;
  end if;

  audit_events := private.purge_audit_log();
  auth_attempts := private.purge_auth_attempts();
  released_pseudos := private.purge_released_pseudos();
  contact_invitations := private.purge_contact_invitations();
  contact_invitation_cooldowns := private.purge_contact_invitation_cooldowns();
  calendars := private.purge_deleted_calendars();
  pending_items := private.purge_abandoned_items();
  -- ADR 0040, D2 : tranches de compteurs de signaux de plus de 7 jours.
  security_signal_counts := private.purge_security_signal_counts();
  -- ADR 0047 : transferts entre appareils expirés ou relevés.
  device_transfers := private.purge_device_transfers();
  return next;
end;
$$;

comment on function public.run_maintenance_purges() is
  'Purges de lignes de la tâche de maintenance horaire (route interne, service_role seulement, RPC PostgREST ; '
  'ADR 0022, D1 et D2) : journal de sécurité échu (audit_events), compteurs oubliables (auth_attempts), '
  'réservations de pseudo échues (released_pseudos), invitations expirées ou closes (contact_invitations), '
  'délais de réinvitation échus (contact_invitation_cooldowns), puis calendriers supprimés depuis plus de 24 h '
  'avec destinataires, items et clés (calendars, 50 par appel au plus), items en attente depuis plus de 24 h '
  'avec leurs clés (pending_items, 1 000 par appel au plus), tranches de compteurs de signaux de sécurité de '
  'plus de 7 jours (security_signal_counts, ADR 0040) et transferts entre appareils expirés ou relevés '
  '(device_transfers, ADR 0047). Renvoie une ligne : le nombre de lignes supprimées par catégorie (cascades non '
  'comptées), sans aucun identifiant. Verrou consultatif de transaction : un appel simultané ne fait rien et ne '
  'renvoie aucune ligne. Idempotente.';

revoke all on function public.run_maintenance_purges() from public, anon, authenticated;
grant execute on function public.run_maintenance_purges() to service_role;

-- 4. Purge des sessions.
drop function private.purge_expired_sessions() restrict;

-- 3. Les deux fonctions de contrôle d'accès, corps et commentaires d'avant
-- (corps des migrations 20261128214349 et 20261130100000 ; commentaire de
-- session_has_verified_device de la migration 20261210090000).
create or replace function private.session_has_verified_device(p_user_id uuid, p_session_id uuid)
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (
    select 1
    from public.devices as d
    join auth.sessions as s on s.id = d.session_id
    where d.session_id = p_session_id
      and d.user_id = p_user_id
      and s.user_id = p_user_id
      and d.revoked_at is null
      and d.verified_at is not null
      and (s.not_after is null or s.not_after > now())
  );
$$;

comment on function private.session_has_verified_device(uuid, uuid) is
  'Vrai si la session p_session_id existe, appartient à p_user_id, n''a pas dépassé sa fin de vie et est '
  'liée à un appareil non révoqué et vérifié du compte. Interne : appelée par les fonctions des contacts, '
  'des calendriers et des items, par public.set_notification_preferences, '
  'public.register_push_subscription, public.remove_push_subscription, public.register_passkey_backup, '
  'public.remove_passkey_backup et public.list_passkey_backups (aucun EXECUTE).';

revoke all on function private.session_has_verified_device(uuid, uuid) from public, anon, authenticated;

create or replace function private.current_session_is_active_device()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from auth.sessions as s
    join public.devices as d on d.session_id = s.id
    where s.id = private.request_session_id()
      and s.user_id = (select auth.uid())
      and d.user_id = s.user_id
      and d.revoked_at is null
      and d.verified_at is not null
      and (s.not_after is null or s.not_after > now())
  );
$$;

comment on function private.current_session_is_active_device() is
  'Vrai si la session de la requête (claim session_id) existe dans auth.sessions, appartient à '
  'auth.uid(), n''a pas dépassé sa fin de vie et est liée à un appareil non révoqué ET vérifié '
  '(verified_at) du même compte. Exigée par la RLS de toute donnée sensible : user_key_backups, devices '
  '(lecture, modification), écriture de user_keys, modification du profil, puis les tables de photos '
  '(étapes 5 et 6).';

revoke all on function private.current_session_is_active_device() from public, anon;
grant execute on function private.current_session_is_active_device() to authenticated;

-- 2. Critère unique.
drop function private.session_expires_at(timestamptz, timestamptz, timestamp) restrict;

-- 1. Constantes.
drop function private.session_purge_margin() restrict;
drop function private.session_inactivity_timeout() restrict;
drop function private.session_max_lifetime() restrict;
