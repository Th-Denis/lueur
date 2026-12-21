-- =============================================================================
-- Retour arrière de la migration 20261221203045_download_volume_quota
-- (ADR 0051)
--
-- Annule exactement ce que crée la migration, dans l'ordre inverse. Vérifié
-- en CI par `pnpm db:check-rollbacks` : après ce script, la structure doit
-- être identique à celle d'avant la migration (état après 20261221100000).
--
-- À n'exécuter qu'avec un serveur web qui ne lit plus les colonnes
-- delivered_bytes_24h et max_account_delivered_bytes_24h de
-- public.read_security_signals, ni download_volume_buckets de
-- public.run_maintenance_purges, et ne réserve plus la catégorie egress
-- (revenir aussi au code applicatif d'avant).
--
-- Données perdues, volontairement : les tranches de volume livré (au plus
-- 25 heures) et l'éventuelle ligne egress de private.security_alert_state
-- (une date de dernier email). Données d'exploitation sans valeur durable ;
-- aucune garde n'est posée. Effet : le quota de volume disparaît, seul le
-- compteur de fichiers item_download reste.
--
-- Valeur d'enum : Postgres ne sait pas retirer une valeur d'un enum.
-- private.security_alert_category est reconstruit à l'identique de son état
-- après la migration 20261217090000 (trois valeurs), après suppression de la
-- ligne egress.
--
-- Fonctions restaurées à l'identique de leur dernière version :
--   - public.claim_security_alerts et public.read_security_signals :
--     migration 20261217090000 (corps, type de retour, commentaire) ;
--   - public.run_maintenance_purges : migration 20261221100000 (dix
--     colonnes) ;
--   - public.authorize_item_delivery : migration 20261217090000.
--
-- Pourquoi `restrict` : si un objet plus récent dépend encore de ces objets,
-- le retour arrière échoue au lieu de le supprimer en silence.
-- =============================================================================

-- 7. Catégorie d'alerte egress : ligne supprimée, type reconstruit sans la
-- valeur, puis claim_security_alerts de la migration 20261217090000.
delete from private.security_alert_state where category::text = 'egress';

alter type private.security_alert_category rename to security_alert_category_before_rollback;

create type private.security_alert_category as enum ('sign_in', 'downloads', 'access_refused');

comment on type private.security_alert_category is
  'Catégorie d''alerte d''exploitation (ADR 0040, D3 et D4) : sign_in (échecs, blocages et verrous de connexion), '
  'downloads (comptes proches du plafond de téléchargements, verrous de téléchargement), access_refused (refus '
  'de livraison). Au plus un email par catégorie toutes les 6 heures (private.security_alert_state).';

-- Conversion par le texte : toutes les valeurs restantes existent dans le
-- nouveau type (ligne egress supprimée ci-dessus). La réécriture de la table
-- ne déclenche aucun trigger de ligne (updated_at inchangé).
alter table private.security_alert_state
  alter column category type private.security_alert_category
  using category::text::private.security_alert_category;

-- Plus rien ne dépend de l'ancien type (restrict le vérifie ; les corps
-- plpgsql ne créent pas de dépendance).
drop type private.security_alert_category_before_rollback restrict;

create or replace function public.claim_security_alerts(p_categories text[])
returns setof text
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if p_categories is null
    or pg_catalog.cardinality(p_categories) = 0
    or pg_catalog.cardinality(p_categories) > 3
    or pg_catalog.array_ndims(p_categories) <> 1
    or exists (
      select 1 from pg_catalog.unnest(p_categories) as c (category)
      where c.category is null
        or not (c.category = any (pg_catalog.enum_range(null::private.security_alert_category)::text[]))
    ) then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  return query
    with requested as (
      select distinct c.category::private.security_alert_category as category
      from pg_catalog.unnest(p_categories) as c (category)
    ),
    claimed as (
      insert into private.security_alert_state as s (category, last_sent_at)
      select r.category, now() from requested as r
      on conflict on constraint security_alert_state_pkey
      do update set last_sent_at = excluded.last_sent_at
      where s.last_sent_at <= now() - interval '6 hours'
      returning s.category
    )
    select k.category::text
    from claimed as k
    order by k.category::text;
end;
$$;

comment on function public.claim_security_alerts(text[]) is
  'Réserve, AVANT l''envoi, les emails d''alerte d''exploitation des catégories p_categories déclenchées (route '
  'interne de maintenance, service_role seulement, RPC PostgREST ; ADR 0040, D4) : renvoie, triées par nom, les '
  'catégories jamais alertées ou dont la dernière réservation date de 6 heures ou plus, et pose leur '
  'last_sent_at à now() (insertion ou mise à jour atomique, sans course entre deux passages) ; les autres ne '
  'sont pas renvoyées. Doublons absorbés. 22023 pour un tableau NULL, vide, de plus de 3 éléments, '
  'multidimensionnel, avec un NULL ou une catégorie inconnue (sign_in, downloads, access_refused). '
  'SECURITY DEFINER, VOLATILE.';

revoke all on function public.claim_security_alerts(text[]) from public, anon, authenticated;
grant execute on function public.claim_security_alerts(text[]) to service_role;

-- 6. read_security_signals de la migration 20261217090000 (six entiers ;
-- DROP puis CREATE : le type de retour change).
drop function public.read_security_signals() restrict;

create function public.read_security_signals()
returns table (
  sign_in_failed_count integer,
  sign_in_throttled_count integer,
  sign_in_locked_count integer,
  download_heavy_count integer,
  download_locked_count integer,
  access_refused_count integer
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    (select count(*) from audit.audit_log as l
     where l.created_at > now() - interval '1 hour'
       and l.action = 'sign_in_failed')::integer,
    (select count(*) from audit.audit_log as l
     where l.created_at > now() - interval '1 hour'
       and l.action = 'sign_in_throttled')::integer,
    (select count(*) from private.auth_attempts as a
     where a.action = 'sign_in'
       and a.locked_until > now())::integer,
    (select count(*) from private.auth_attempts as a
     where a.action = 'item_download'
       and a.subject_kind = 'identifier'
       and a.attempt_count >= 1000
       and a.last_attempt_at > now() - interval '1 hour')::integer,
    (select count(*) from private.auth_attempts as a
     where a.action = 'item_download'
       and a.locked_until > now())::integer,
    (select coalesce(sum(s.signal_count), 0) from private.security_signal_counts as s
     where s.signal = 'item_access_refused'
       and s.bucket_start > now() - interval '1 hour')::integer;
$$;

comment on function public.read_security_signals() is
  'Signaux de sécurité de la dernière heure pour les alertes d''exploitation (route interne de maintenance, '
  'service_role seulement, RPC PostgREST ; ADR 0040, D1). Exactement une ligne de six entiers : '
  'sign_in_failed_count et sign_in_throttled_count (événements du journal de sécurité de moins d''1 h), '
  'sign_in_locked_count (compteurs sign_in, identifiant ou IP, verrouillés maintenant), download_heavy_count '
  '(comptes à au moins 1 000 téléchargements item_download dans leur fenêtre, actifs depuis moins d''1 h), '
  'download_locked_count (compteurs item_download, compte ou IP, verrouillés maintenant), access_refused_count '
  '(refus de livraison des tranches de 5 minutes commencées depuis moins d''1 h). Aucun identifiant ni '
  'empreinte. SECURITY DEFINER, STABLE.';

revoke all on function public.read_security_signals() from public, anon, authenticated;
grant execute on function public.read_security_signals() to service_role;

-- 5. run_maintenance_purges de la migration 20261221100000 (dix colonnes ;
-- DROP puis CREATE : le type de retour change), puis suppression de la purge
-- des tranches de volume.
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
  device_transfers bigint,
  expired_sessions bigint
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
  -- ADR 0050 : sessions au-delà de 90 jours ou inactives depuis 30 jours
  -- (marge de 2 heures), 1 000 par appel au plus ; isolée (voir ci-dessus).
  begin
    expired_sessions := private.purge_expired_sessions();
  exception
    when others then
      -- Aucun détail d'erreur journalisé ni renvoyé (règle 5).
      expired_sessions := null;
  end;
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
  'plus de 7 jours (security_signal_counts, ADR 0040), transferts entre appareils expirés ou relevés '
  '(device_transfers, ADR 0047) et sessions Supabase Auth expirées ou à moins de 2 heures de leur fin de vie '
  '(expired_sessions, 1 000 par appel au plus, ADR 0050 ; purge isolée : si elle échoue, ses suppressions sont '
  'défaites, les autres purges sont conservées et expired_sessions vaut NULL, sans détail d''erreur). Renvoie une ligne : le nombre de lignes supprimées par '
  'catégorie (cascades non comptées), sans aucun identifiant. Verrou consultatif de transaction : un appel '
  'simultané ne fait rien et ne renvoie aucune ligne. Idempotente.';

revoke all on function public.run_maintenance_purges() from public, anon, authenticated;
grant execute on function public.run_maintenance_purges() to service_role;

drop function private.purge_download_volume_buckets() restrict;

-- 4. authorize_item_delivery de la migration 20261217090000 (sans quota de
-- volume).
create or replace function public.authorize_item_delivery(
  p_user_id uuid,
  p_session_id uuid,
  p_item_id uuid,
  p_part text
)
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_calendar_id uuid;
  v_revision integer;
  v_sender_id uuid;
  v_first_delivered_at timestamptz;
begin
  if p_user_id is null or p_session_id is null or p_item_id is null or p_part is null
    or p_part not in ('photo', 'thumbnail') then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  if not private.session_has_verified_device(p_user_id, p_session_id) then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  -- Étape MFA (relecture 6, N3) : même réponse que l'appareil non vérifié.
  if not private.session_satisfies_mfa(p_user_id, p_session_id) then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  if not private.consume_account_attempt('item_download', p_user_id) then
    raise exception 'trop de téléchargements' using errcode = 'check_violation';
  end if;

  -- Refus d'accès : NULL, sans exception (la tentative reste comptée).
  if not private.can_access_item(p_user_id, p_item_id) then
    -- ADR 0040, D2 : refus compté anonymement (ni compte, ni item).
    perform private.count_security_signal('item_access_refused');
    return null;
  end if;

  select i.calendar_id, i.revision, i.sender_id
  into v_calendar_id, v_revision, v_sender_id
  from public.items as i
  where i.id = p_item_id;

  -- v_sender_id NULL (item retiré entre-temps) : branche du destinataire, qui
  -- ne trouve plus la ligne et répond NULL.
  if v_sender_id is distinct from p_user_id then
    select i.calendar_id, i.revision, i.first_delivered_at
    into v_calendar_id, v_revision, v_first_delivered_at
    from public.items as i
    where i.id = p_item_id
    for no key update;

    -- Second contrôle sous verrou : même réponse NULL, rien n'est posé.
    if not found or not private.can_access_item(p_user_id, p_item_id) then
      -- ADR 0040, D2 : refus compté anonymement (ni compte, ni item).
      perform private.count_security_signal('item_access_refused');
      return null;
    end if;

    if v_first_delivered_at is null then
      -- Date imposée par le trigger apply_rules (clock_timestamp()).
      update public.items as i
      set first_delivered_at = pg_catalog.clock_timestamp()
      where i.id = p_item_id;

      perform private.record_audit_event('item_first_delivered', p_user_id, p_item_id);
    end if;
  end if;

  return private.item_media_object_name(v_calendar_id, p_item_id, v_revision, p_part);
end;
$$;

comment on function public.authorize_item_delivery(uuid, uuid, uuid, text) is
  'Décide la livraison du fichier p_part (photo ou thumbnail) de l''item p_item_id au compte p_user_id (Edge '
  'Function de révélation, service_role seulement, RPC PostgREST ; ADR 0018, D2), depuis la session p_session_id '
  '(appareil actif et vérifié, et aal2 si le compte a un facteur MFA vérifié, exigés : 42501). Compte un téléchargement item_download par compte (2000 par 24 h, '
  '23514 au-delà, avant tout contrôle d''accès). Exige private.can_access_item ; tout refus (item inconnu, en '
  'attente, pas encore ouvert, calendrier supprimé, destinataire retiré ou sans clé, autre compte) renvoie NULL, '
  'sans exception ni distinction, et reste compté (l''Edge Function répond 404). Chaque refus d''accès (premier '
  'contrôle, ou second sous verrou) ajoute aussi 1 au compteur anonyme item_access_refused de la tranche de '
  '5 minutes en cours (private.count_security_signal, ADR 0040, D2 : sans compte ni item) ; une livraison '
  'accordée ne compte rien. Pour un destinataire, sous verrou de ligne : pose first_delivered_at (gel '
  'définitif) et journalise item_first_delivered, une seule fois par item ; l''expéditeur ne gèle rien. Renvoie '
  'le chemin du fichier dans le bucket item-media pour la révision actuelle ({calendar_id}/{item_id}/{revision}/'
  '{p_part}). Exceptions : 22023 pour un argument NULL ou un rôle de fichier inconnu, 42501, 23514.';

-- Droits inchangés (CREATE OR REPLACE les conserve) ; réaffirmés par prudence.
revoke all on function public.authorize_item_delivery(uuid, uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.authorize_item_delivery(uuid, uuid, uuid, text) to service_role;

-- 3. Lecture et consommation du volume.
drop function private.consume_download_volume(uuid, bigint) restrict;
drop function private.download_volume_used(uuid) restrict;

-- 2. Table des tranches (trigger, contraintes et commentaires avec elle).
drop table private.download_volume_buckets restrict;

-- 1. Constantes et fenêtre.
drop function private.download_volume_window_start() restrict;
drop function private.download_volume_bucket_start(timestamptz) restrict;
drop function private.download_volume_quota() restrict;
