-- =============================================================================
-- Retour arrière de la migration 20261217090000_security_signals (ADR 0040)
--
-- Annule exactement ce que crée la migration, dans l'ordre inverse. Vérifié
-- en CI par `pnpm db:check-rollbacks` : après ce script, la structure doit
-- être identique à celle d'avant la migration (état après 20261216090000).
--
-- À n'exécuter qu'avec une route de maintenance qui n'appelle plus
-- public.read_security_signals ni public.claim_security_alerts.
--
-- Données perdues, volontairement : les compteurs anonymes de refus de
-- livraison (au plus 7 jours de tranches de 5 minutes) et l'état des alertes
-- envoyées (au plus trois dates). Ce sont des données d'exploitation sans
-- valeur durable ; aucune garde n'est donc posée. Après un retour arrière
-- puis une nouvelle application, une alerte pourrait partir avant la fin
-- du délai de 6 heures : conséquence acceptée.
--
-- Fonctions restaurées à l'identique de leur dernière version :
--   - public.authorize_item_delivery : migration 20261201090000 (corps et
--     commentaire) ;
--   - public.run_maintenance_purges : migration 20261204090000 (corps,
--     type de retour à sept colonnes et commentaire).
--
-- Pourquoi `restrict` : si un objet plus récent dépend encore de ces objets,
-- le retour arrière échoue au lieu de le supprimer en silence.
-- =============================================================================

-- 5. État des alertes envoyées.
drop function public.claim_security_alerts(text[]) restrict;
drop table private.security_alert_state restrict;
drop type private.security_alert_category restrict;

-- 4. Lecture des signaux.
drop function public.read_security_signals() restrict;

-- 3. Purge : run_maintenance_purges de la migration 20261204090000 (sept
-- colonnes), puis suppression de la purge des signaux.
drop function public.run_maintenance_purges() restrict;

create function public.run_maintenance_purges()
returns table (
  audit_events bigint,
  auth_attempts bigint,
  released_pseudos bigint,
  contact_invitations bigint,
  contact_invitation_cooldowns bigint,
  calendars bigint,
  pending_items bigint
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
  return next;
end;
$$;

comment on function public.run_maintenance_purges() is
  'Purges de lignes de la tâche de maintenance horaire (route interne, service_role seulement, RPC PostgREST ; '
  'ADR 0022, D1 et D2) : journal de sécurité échu (audit_events), compteurs oubliables (auth_attempts), '
  'réservations de pseudo échues (released_pseudos), invitations expirées ou closes (contact_invitations), '
  'délais de réinvitation échus (contact_invitation_cooldowns), puis calendriers supprimés depuis plus de 24 h '
  'avec destinataires, items et clés (calendars, 50 par appel au plus) et items en attente depuis plus de 24 h '
  'avec leurs clés (pending_items, 1 000 par appel au plus). Renvoie une ligne : le nombre de lignes supprimées '
  'par catégorie (cascades non comptées), sans aucun identifiant. Verrou consultatif de transaction : un appel '
  'simultané ne fait rien et ne renvoie aucune ligne. Idempotente.';

revoke all on function public.run_maintenance_purges() from public, anon, authenticated;
grant execute on function public.run_maintenance_purges() to service_role;

drop function private.purge_security_signal_counts() restrict;

-- 2. public.authorize_item_delivery de la migration 20261201090000 (sans
-- comptage des refus). Droits inchangés par CREATE OR REPLACE.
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
  'sans exception ni distinction, et reste compté (l''Edge Function répond 404). Pour un destinataire, sous verrou de ligne : pose first_delivered_at (gel '
  'définitif) et journalise item_first_delivered, une seule fois par item ; l''expéditeur ne gèle rien. Renvoie '
  'le chemin du fichier dans le bucket item-media pour la révision actuelle ({calendar_id}/{item_id}/{revision}/'
  '{p_part}). Exceptions : 22023 pour un argument NULL ou un rôle de fichier inconnu, 42501, 23514.';

-- 1. Compteur anonyme des signaux de sécurité.
drop function private.count_security_signal(private.security_signal) restrict;
drop table private.security_signal_counts restrict;
drop type private.security_signal restrict;
