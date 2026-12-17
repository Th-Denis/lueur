-- =============================================================================
-- Retour arrière de la migration 20261218090000_device_transfers
--
-- Annule exactement ce que crée la migration, dans l'ordre inverse. Vérifié
-- en CI par `pnpm db:check-rollbacks` : après ce script, la structure doit
-- être identique à celle d'avant la migration (état après 20261217090000).
--
-- À n'exécuter qu'avec un serveur web qui n'appelle plus
-- public.start_device_transfer, join_device_transfer, poll_device_transfer,
-- seal_device_transfer, deliver_device_transfer ni cancel_device_transfer, ne
-- consomme plus le compteur device_transfer et ne lit plus la colonne
-- device_transfers de public.run_maintenance_purges.
--
-- Aucune garde sur les TRANSFERTS eux-mêmes : ils vivent 5 minutes, ne
-- contiennent qu'une enveloppe chiffrée de bout en bout le temps d'une
-- relève, et leur perte ne fait qu'interrompre un ajout d'appareil en cours
-- (l'utilisateur recommence, ou passe par la phrase ou la passkey).
--
-- Valeurs d'enum : Postgres ne sait pas retirer une valeur d'un enum.
--   - private.auth_attempt_action est reconstruit à l'identique de son état
--     après la migration 20261214090000 (19 valeurs, même commentaire), la
--     colonne private.auth_attempts.action convertie, et les cinq fonctions
--     dont la signature en dépend recréées à l'identique : auth_attempt_policy
--     (version 20261214090000), consume_account_attempt (version
--     20261130100000, commentaire de 20261210090000), auth_attempt_retry_after,
--     record_auth_attempt et clear_auth_attempts (version 20261128214349) ; la
--     liste fermée private.server_auth_attempt_is_allowed revient à la version
--     20261214090000 ;
--   - audit.audit_action est reconstruit à l'identique de son état après la
--     migration 20261210090000 (38 valeurs, même ordre, même commentaire), la
--     colonne audit.audit_log.action convertie, et private.record_audit_event
--     recréée à l'identique (version 20261128214349).
-- Même méthode que les retours arrière de 20261210090000 et 20261214090000.
--
-- Gardes : REFUSE de s'exécuter si le journal contient un événement
-- device_transfer_delivered (journal en ajout seul : aucune trace n'est
-- effacée pour revenir en arrière) ou s'il existe un compteur device_transfer
-- (un verrouillage peut-être actif ne doit pas être levé en silence ; la
-- valeur ne peut de toute façon pas disparaître tant qu'une ligne l'utilise).
--
-- Pourquoi `restrict` : si un objet plus récent dépend encore de ces objets,
-- le retour arrière échoue au lieu de le supprimer en silence.
-- =============================================================================

-- 0. Gardes.
do $$
begin
  if exists (select 1 from audit.audit_log as l where l.action::text = 'device_transfer_delivered') then
    raise exception 'retour arrière impossible : audit.audit_log contient des événements device_transfer_delivered'
      using errcode = 'object_not_in_prerequisite_state';
  end if;

  if exists (select 1 from private.auth_attempts as a where a.action::text = 'device_transfer') then
    raise exception 'retour arrière impossible : private.auth_attempts contient des compteurs device_transfer'
      using errcode = 'object_not_in_prerequisite_state';
  end if;
end;
$$;

-- 6. Commentaires des migrations précédentes (version 20261210090000 ;
-- consume_account_attempt : recréée plus bas avec son commentaire de
-- 20261210090000).
comment on function public.deliver_key_backup(uuid, uuid) is
  'Remet la sauvegarde chiffrée du jeu de clés actif à l''appareil lié à la session p_session_id du '
  'compte (action serveur, service_role seulement), pour l''ajout d''un appareil (3c). Appareil '
  'introuvable (session inconnue, d''un autre compte, appareil révoqué ou détaché) : P0002 ; '
  'au plus 5 remises par 24 h et par compte (23514), budget commun avec public.deliver_passkey_backup '
  '(compteur key_backup_delivery) ; journalise key_backup_delivered (sans contenu).';

comment on function public.deliver_passkey_backup(uuid, uuid, text) is
  'Remet l''enveloppe chiffrée de la passkey p_credential_id du compte p_user_id, pour son jeu de clés actif, '
  'à l''appareil lié à la session p_session_id (action serveur, service_role seulement, RPC PostgREST ; '
  'ADR 0032, D3) : renvoie (user_key_id, envelope). Mêmes conditions que public.deliver_key_backup : 22023 '
  'argument NULL ; P0002 « appareil introuvable » (session inconnue, d''un autre compte, appareil révoqué ou '
  'détaché ; appareil vérifié ou non) ; 23514 remises verrouillées (compteur key_backup_delivery du compte, '
  'commun avec la phrase : 5 par 24 h) ; P0002 « sauvegarde introuvable » pour une passkey inconnue, d''un '
  'autre compte ou périmée (non comptée). Pose last_used_at ; journalise passkey_backup_delivered (cible : '
  'l''appareil), sans contenu.';

-- 5. Purge : run_maintenance_purges de la migration 20261217090000 (huit
-- colonnes ; DROP puis CREATE : le type de retour change), puis la fonction
-- de purge des transferts.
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
  security_signal_counts bigint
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
  return next;
end;
$$;

comment on function public.run_maintenance_purges() is
  'Purges de lignes de la tâche de maintenance horaire (route interne, service_role seulement, RPC PostgREST ; '
  'ADR 0022, D1 et D2) : journal de sécurité échu (audit_events), compteurs oubliables (auth_attempts), '
  'réservations de pseudo échues (released_pseudos), invitations expirées ou closes (contact_invitations), '
  'délais de réinvitation échus (contact_invitation_cooldowns), puis calendriers supprimés depuis plus de 24 h '
  'avec destinataires, items et clés (calendars, 50 par appel au plus), items en attente depuis plus de 24 h '
  'avec leurs clés (pending_items, 1 000 par appel au plus) et tranches de compteurs de signaux de sécurité de '
  'plus de 7 jours (security_signal_counts, ADR 0040). Renvoie une ligne : le nombre de lignes supprimées '
  'par catégorie (cascades non comptées), sans aucun identifiant. Verrou consultatif de transaction : un appel '
  'simultané ne fait rien et ne renvoie aucune ligne. Idempotente.';

revoke all on function public.run_maintenance_purges() from public, anon, authenticated;
grant execute on function public.run_maintenance_purges() to service_role;

drop function private.purge_device_transfers() restrict;

-- 4. Fonctions.
drop function public.cancel_device_transfer(uuid, uuid, uuid) restrict;
drop function public.deliver_device_transfer(uuid, uuid, uuid) restrict;
drop function public.seal_device_transfer(uuid, uuid, uuid, bytea, uuid) restrict;
drop function public.poll_device_transfer(uuid, uuid, uuid) restrict;
drop function public.join_device_transfer(uuid, uuid, uuid, bytea, bytea) restrict;
drop function public.start_device_transfer(uuid, uuid, bytea) restrict;

-- 3. Table (trigger, contraintes et index avec elle).
drop table public.device_transfers restrict;

-- 2. Clé candidate de public.devices.
alter table public.devices drop constraint devices_user_id_id_key;

-- 1. Liste fermée, version de la migration 20261214090000.
create or replace function private.server_auth_attempt_is_allowed(
  p_action text,
  p_subject_kind text,
  p_for_clear boolean
)
returns boolean
language sql
immutable
parallel safe
set search_path = ''
as $$
  select exists (
    select 1
    from (
      values
        -- Lecture et comptage (p_for_clear = false).
        ('sign_in', 'identifier', false),
        ('sign_in', 'ip', false),
        ('sign_up', 'identifier', false),
        ('sign_up', 'ip', false),
        ('password_reset', 'identifier', false),
        ('password_reset', 'ip', false),
        ('magic_link', 'identifier', false),
        ('magic_link', 'ip', false),
        ('mfa_verify', 'identifier', false),
        ('mfa_verify', 'ip', false),
        ('device_verification', 'identifier', false),
        ('device_verification', 'ip', false),
        -- Compteur par compte tenu en base (set_pseudo, deliver_key_backup,
        -- send_contact_invitation) : seule l'IP est confiée à l'action serveur.
        ('pseudo_change', 'ip', false),
        ('key_backup_delivery', 'ip', false),
        ('contact_invitation', 'ip', false),
        -- Acceptation, refus et retrait d'un contact (4b) : par IP seulement.
        ('contact_change', 'ip', false),
        -- Écritures des calendriers et des items (5b) : par IP seulement ;
        -- item_upload (par compte) est tenu en base.
        ('calendar_change', 'ip', false),
        -- Téléchargements (étape 6) : par IP seulement ; item_download par
        -- compte est tenu en base (public.authorize_item_delivery).
        ('item_download', 'ip', false),
        -- Réglages des notifications (7b-1) : par IP seulement.
        ('notification_settings', 'ip', false),
        -- Fichiers déposés (8a) : par compte seulement, compté par la route
        -- de dépôt (aucune fonction de la base ne fait le dépôt).
        ('media_upload', 'identifier', false),
        -- Alertes de sécurité (8b-1) : par compte et par type d'alerte
        -- seulement, compté par le serveur avant l'envoi.
        ('security_email', 'identifier', false),
        -- Sauvegardes par passkey (ADR 0032) : par IP seulement ; le compteur
        -- par compte est tenu en base (register et remove_passkey_backup).
        ('passkey_backup_change', 'ip', false),
        -- Cases vues (ADR 0038) : par compte seulement, compté par l'action
        -- serveur avant public.mark_items_seen.
        ('item_view', 'identifier', false),
        -- Effacement après un succès (p_for_clear = true) : identifiant
        -- seulement, jamais l'IP, jamais sign_up, pseudo_change,
        -- key_backup_delivery, contact_invitation*, item_upload,
        -- calendar_change, item_download, notification_settings,
        -- media_upload, security_email, passkey_backup_change ni item_view.
        ('sign_in', 'identifier', true),
        ('mfa_verify', 'identifier', true),
        ('password_reset', 'identifier', true),
        ('magic_link', 'identifier', true),
        ('device_verification', 'identifier', true)
    ) as l (action, subject_kind, for_clear)
    where l.action = p_action
      and l.subject_kind = p_subject_kind
      and l.for_clear = p_for_clear
  );
$$;

comment on function private.server_auth_attempt_is_allowed(text, text, boolean) is
  'Liste fermée des compteurs accessibles aux enveloppes public.*auth_attempt* (actions serveur) : '
  'vrai si le couple (opération, nature du sujet) est permis pour la lecture et le comptage '
  '(p_for_clear = false ; contact_invitation, contact_change, calendar_change, item_download, '
  'notification_settings et passkey_backup_change par IP seulement ; media_upload, security_email et '
  'item_view par compte seulement) ou pour l''effacement (p_for_clear = true ; device_verification par '
  'compte compris ; jamais media_upload, security_email, passkey_backup_change ni item_view). Jamais '
  'contact_invitation_email (retirée) ni item_upload. Faux pour toute valeur inconnue ou NULL. Interne '
  '(aucun EXECUTE).';

-- 1. Reconstruction de private.auth_attempt_action sans device_transfer.
alter type private.auth_attempt_action rename to auth_attempt_action_before_rollback;

create type private.auth_attempt_action as enum (
  'sign_in',
  'sign_up',
  'password_reset',
  'magic_link',
  'mfa_verify',
  'pseudo_change',
  'key_backup_delivery',
  'device_verification',
  'contact_invitation',
  'contact_invitation_email',
  'contact_change',
  'item_upload',
  'calendar_change',
  'item_download',
  'notification_settings',
  'media_upload',
  'security_email',
  'passkey_backup_change',
  'item_view'
);

-- Commentaires de la migration 20261214090000 (type et nature du sujet).
comment on type private.auth_attempt_action is
  'Opération limitée : connexion, inscription, réinitialisation du mot de passe, lien magique, '
  'vérification d''un code MFA, choix ou changement de pseudo, remise de la sauvegarde à un appareil (par '
  'phrase ou par passkey, key_backup_delivery), '
  'vérification d''un appareil par défi signé (émission et réponse, device_verification), envoi d''une '
  'invitation de contact (contact_invitation, par compte invitant et par IP), contact_invitation_email '
  '(RETIRÉE depuis 8b-1, ADR 0023 : plus consommée, l''email d''invitation est réservé par '
  'public.claim_due_invitation_emails ; valeur et règles gardées, une valeur d''enum ne se retire pas), '
  'acceptation, refus et retrait d''un contact, et enregistrement de la vérification de ses clés '
  '(contact_change, par IP), items créés ou remplacés (item_upload, par compte, tenu en base), écritures des '
  'calendriers et des items (calendar_change, par IP), téléchargements de fichiers chiffrés (item_download, '
  'par compte, tenu en base par public.authorize_item_delivery, et par IP, compté par la route web), réglages '
  'des notifications, enregistrement et suppression d''un abonnement web push compris (notification_settings, '
  'par IP, compté par l''action serveur), fichiers chiffrés déposés (media_upload, par compte, compté par la '
  'route de dépôt avant l''écriture), alertes de sécurité envoyées par email (security_email, par compte et '
  'par type d''alerte, compté par le serveur avant l''envoi), enregistrements et retraits d''une sauvegarde par '
  'passkey (passkey_backup_change, par compte, tenu en base, et par IP, compté par l''action serveur), '
  'marquage des cases vues (item_view, par compte, compté par l''action serveur avant '
  'public.mark_items_seen ; ADR 0038).';

comment on type private.auth_attempt_subject is
  'Nature du sujet compté : identifier (email normalisé, ou identifiant du compte pour la MFA et le '
  'pseudo, la remise de la sauvegarde, la vérification d''un appareil, l''envoi d''invitations, les '
  'items créés ou remplacés, les téléchargements, les fichiers déposés, les sauvegardes par passkey et le '
  'marquage des cases vues, ou couple compte et type d''alerte pour les alertes de sécurité) ou ip.';

-- Conversion par le texte : toutes les valeurs présentes existent dans le
-- nouveau type (garde 0). La réécriture de la table ne déclenche aucun trigger
-- de ligne (updated_at inchangé).
alter table private.auth_attempts
  alter column action type private.auth_attempt_action using action::text::private.auth_attempt_action;

-- Signatures liées à l'ancien type : recréation à l'identique.
drop function private.consume_account_attempt(private.auth_attempt_action_before_rollback, uuid) restrict;
drop function private.clear_auth_attempts(private.auth_attempt_action_before_rollback, private.auth_attempt_subject, bytea) restrict;
drop function private.record_auth_attempt(private.auth_attempt_action_before_rollback, private.auth_attempt_subject, bytea) restrict;
drop function private.auth_attempt_retry_after(private.auth_attempt_action_before_rollback, private.auth_attempt_subject, bytea) restrict;
drop function private.auth_attempt_policy(private.auth_attempt_action_before_rollback, private.auth_attempt_subject) restrict;

-- Version de la migration 20261214090000 (créée sans analyse du corps, comme
-- dans les migrations : corps identique).
set local check_function_bodies = off;

create function private.auth_attempt_policy(
  p_action private.auth_attempt_action,
  p_subject_kind private.auth_attempt_subject,
  out max_attempts integer,
  out window_length interval,
  out base_lockout interval,
  out max_lockout interval
)
language sql
immutable
parallel safe
set search_path = ''
as $$
  select p.max_attempts, p.window_length, p.base_lockout, p.max_lockout
  from (
    values
      ('sign_in'::private.auth_attempt_action, 'identifier'::private.auth_attempt_subject,
        5, interval '15 minutes', interval '1 minute', interval '1 hour'),
      ('sign_in', 'ip', 30, interval '15 minutes', interval '15 minutes', interval '1 hour'),
      ('mfa_verify', 'identifier', 5, interval '15 minutes', interval '1 minute', interval '1 hour'),
      ('mfa_verify', 'ip', 30, interval '15 minutes', interval '15 minutes', interval '1 hour'),
      ('sign_up', 'identifier', 3, interval '1 hour', interval '1 hour', interval '24 hours'),
      ('sign_up', 'ip', 10, interval '1 hour', interval '1 hour', interval '24 hours'),
      ('password_reset', 'identifier', 3, interval '1 hour', interval '1 hour', interval '1 hour'),
      ('password_reset', 'ip', 10, interval '1 hour', interval '1 hour', interval '1 hour'),
      ('magic_link', 'identifier', 3, interval '1 hour', interval '1 hour', interval '1 hour'),
      ('magic_link', 'ip', 10, interval '1 hour', interval '1 hour', interval '24 hours'),
      ('pseudo_change', 'identifier', 5, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('pseudo_change', 'ip', 20, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('key_backup_delivery', 'identifier', 5, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('key_backup_delivery', 'ip', 20, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('device_verification', 'identifier', 10, interval '15 minutes', interval '15 minutes', interval '1 hour'),
      ('device_verification', 'ip', 30, interval '15 minutes', interval '15 minutes', interval '1 hour'),
      ('contact_invitation', 'identifier', 20, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('contact_invitation', 'ip', 50, interval '24 hours', interval '24 hours', interval '24 hours'),
      -- Retirée (8b-1, ADR 0023, D2) : plus consommée, gardée pour
      -- l'invariant du test 007 et le retour arrière.
      ('contact_invitation_email', 'identifier', 1, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('contact_invitation_email', 'ip', 1, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('contact_change', 'identifier', 200, interval '24 hours', interval '1 hour', interval '24 hours'),
      ('contact_change', 'ip', 200, interval '24 hours', interval '1 hour', interval '24 hours'),
      ('item_upload', 'identifier', 300, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('item_upload', 'ip', 300, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('calendar_change', 'identifier', 1000, interval '24 hours', interval '1 hour', interval '24 hours'),
      ('calendar_change', 'ip', 1000, interval '24 hours', interval '1 hour', interval '24 hours'),
      ('item_download', 'identifier', 2000, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('item_download', 'ip', 3000, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('notification_settings', 'identifier', 50, interval '24 hours', interval '1 hour', interval '24 hours'),
      ('notification_settings', 'ip', 50, interval '24 hours', interval '1 hour', interval '24 hours'),
      ('media_upload', 'identifier', 800, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('media_upload', 'ip', 800, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('security_email', 'identifier', 5, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('security_email', 'ip', 5, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('passkey_backup_change', 'identifier', 10, interval '24 hours', interval '24 hours', interval '24 hours'),
      ('passkey_backup_change', 'ip', 30, interval '24 hours', interval '1 hour', interval '24 hours'),
      ('item_view', 'identifier', 600, interval '1 hour', interval '15 minutes', interval '1 hour'),
      ('item_view', 'ip', 600, interval '1 hour', interval '15 minutes', interval '1 hour')
  ) as p (action, subject_kind, max_attempts, window_length, base_lockout, max_lockout)
  where p.action = p_action and p.subject_kind = p_subject_kind;
$$;

reset check_function_bodies;

comment on function private.auth_attempt_policy(private.auth_attempt_action, private.auth_attempt_subject) is
  'Règle de limitation d''une opération pour une nature de sujet : tentatives par fenêtre, durée de la '
  'fenêtre, premier verrouillage (doublé à chaque récidive) et plafond. Interne (aucun EXECUTE).';

revoke all on function private.auth_attempt_policy(private.auth_attempt_action, private.auth_attempt_subject) from public, anon, authenticated;

-- Versions de la migration 20261128214349.
create function private.auth_attempt_retry_after(
  p_action private.auth_attempt_action,
  p_subject_kind private.auth_attempt_subject,
  p_subject_hash bytea
)
returns timestamptz
language sql
stable
security definer
set search_path = ''
as $$
  select a.locked_until
  from private.auth_attempts as a
  where a.action = p_action
    and a.subject_kind = p_subject_kind
    and a.subject_hash = p_subject_hash
    and a.locked_until > now();
$$;

comment on function private.auth_attempt_retry_after(private.auth_attempt_action, private.auth_attempt_subject, bytea) is
  'Fin du verrouillage en cours pour ce sujet, ou NULL s''il n''est pas verrouillé. À appeler (service_role) '
  'avant de tenter l''opération ; en cas de verrouillage, réponse générique identique que le compte existe '
  'ou non.';

revoke all on function private.auth_attempt_retry_after(private.auth_attempt_action, private.auth_attempt_subject, bytea) from public, anon, authenticated;
grant execute on function private.auth_attempt_retry_after(private.auth_attempt_action, private.auth_attempt_subject, bytea) to service_role;

create function private.record_auth_attempt(
  p_action private.auth_attempt_action,
  p_subject_kind private.auth_attempt_subject,
  p_subject_hash bytea
)
returns timestamptz
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_max_attempts integer;
  v_window_length interval;
  v_base_lockout interval;
  v_max_lockout interval;
  v_attempt_count integer;
  v_window_started_at timestamptz;
  v_lockout_count integer;
  v_locked_until timestamptz;
  v_last_attempt_at timestamptz;
begin
  if p_action is null or p_subject_kind is null or p_subject_hash is null
    or octet_length(p_subject_hash) <> 32 then
    raise exception 'paramètres de tentative invalides' using errcode = 'invalid_parameter_value';
  end if;

  select p.max_attempts, p.window_length, p.base_lockout, p.max_lockout
  into strict v_max_attempts, v_window_length, v_base_lockout, v_max_lockout
  from private.auth_attempt_policy(p_action, p_subject_kind) as p;

  -- Création du compteur au besoin, puis verrou de ligne : deux tentatives
  -- simultanées pour le même sujet sont comptées l'une après l'autre.
  insert into private.auth_attempts (action, subject_kind, subject_hash)
  values (p_action, p_subject_kind, p_subject_hash)
  on conflict (action, subject_kind, subject_hash) do nothing;

  select a.attempt_count, a.window_started_at, a.lockout_count, a.locked_until, a.last_attempt_at
  into strict v_attempt_count, v_window_started_at, v_lockout_count, v_locked_until, v_last_attempt_at
  from private.auth_attempts as a
  where a.action = p_action and a.subject_kind = p_subject_kind and a.subject_hash = p_subject_hash
  for update;

  -- Déjà verrouillé : rien n'est compté (l'appelant n'aurait pas dû tenter).
  if v_locked_until > now() then
    return v_locked_until;
  end if;

  if private.auth_attempt_is_forgotten(v_last_attempt_at, v_locked_until) then
    -- 24 h sans tentative ni verrouillage : l'historique est oublié.
    v_attempt_count := 0;
    v_lockout_count := 0;
    v_window_started_at := now();
  elsif v_window_started_at <= now() - v_window_length then
    -- Nouvelle fenêtre de comptage ; les verrouillages passés sont retenus.
    v_attempt_count := 0;
    v_window_started_at := now();
  end if;

  v_attempt_count := v_attempt_count + 1;
  -- Pourquoi effacer l'ancienne fin de verrouillage : elle est passée, et la
  -- tentative de maintenant (last_attempt_at) est plus récente ; le seuil
  -- d'oubli reste donc exact.
  v_locked_until := null;

  if v_attempt_count >= v_max_attempts then
    -- Verrouillage progressif : base × 2^(n-1), plafonné (exposant borné pour
    -- éviter tout débordement).
    v_lockout_count := v_lockout_count + 1;
    v_locked_until := now() + least(
      v_base_lockout * power(2, least(v_lockout_count - 1, 20)),
      v_max_lockout
    );
    v_attempt_count := 0;
    v_window_started_at := now();
  end if;

  update private.auth_attempts as a
  set attempt_count = v_attempt_count,
      window_started_at = v_window_started_at,
      lockout_count = v_lockout_count,
      locked_until = v_locked_until,
      last_attempt_at = now()
  where a.action = p_action and a.subject_kind = p_subject_kind and a.subject_hash = p_subject_hash;

  -- Fin du verrouillage déclenché par cette tentative, sinon NULL.
  return v_locked_until;
end;
$$;

comment on function private.record_auth_attempt(private.auth_attempt_action, private.auth_attempt_subject, bytea) is
  'Compte une tentative pour ce sujet et renvoie la fin du verrouillage qu''elle déclenche, ou NULL. '
  'Usage prévu (service_role) : pour l''IP, chaque tentative ; pour l''identifiant, chaque échec (puis '
  'private.clear_auth_attempts après un succès). N''ajoute rien pendant un verrouillage. Oublie '
  'l''historique quand dernière tentative et fin du dernier verrouillage datent de 24 h ou plus.';

revoke all on function private.record_auth_attempt(private.auth_attempt_action, private.auth_attempt_subject, bytea) from public, anon, authenticated;
grant execute on function private.record_auth_attempt(private.auth_attempt_action, private.auth_attempt_subject, bytea) to service_role;

create function private.clear_auth_attempts(
  p_action private.auth_attempt_action,
  p_subject_kind private.auth_attempt_subject,
  p_subject_hash bytea
)
returns void
language sql
volatile
security definer
set search_path = ''
as $$
  delete from private.auth_attempts as a
  where a.action = p_action
    and a.subject_kind = p_subject_kind
    and a.subject_hash = p_subject_hash;
$$;

comment on function private.clear_auth_attempts(private.auth_attempt_action, private.auth_attempt_subject, bytea) is
  'Efface le compteur d''un sujet (après une authentification réussie, pour l''identifiant). Idempotente.';

revoke all on function private.clear_auth_attempts(private.auth_attempt_action, private.auth_attempt_subject, bytea) from public, anon, authenticated;
grant execute on function private.clear_auth_attempts(private.auth_attempt_action, private.auth_attempt_subject, bytea) to service_role;

-- Version de la migration 20261130100000, commentaire de 20261210090000.
create function private.consume_account_attempt(
  p_action private.auth_attempt_action,
  p_user_id uuid
)
returns boolean
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_subject_hash bytea := pg_catalog.sha256(pg_catalog.uuid_send(p_user_id));
  v_locked_until timestamptz;
begin
  if p_action is null or p_user_id is null then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  insert into private.auth_attempts as a (action, subject_kind, subject_hash)
  values (p_action, 'identifier', v_subject_hash)
  on conflict on constraint auth_attempts_pkey do nothing;

  select a.locked_until
  into v_locked_until
  from private.auth_attempts as a
  where a.action = p_action
    and a.subject_kind = 'identifier'
    and a.subject_hash = v_subject_hash
  for update;

  if v_locked_until > now() then
    return false;
  end if;

  perform private.record_auth_attempt(p_action, 'identifier', v_subject_hash);
  return true;
end;
$$;

comment on function private.consume_account_attempt(private.auth_attempt_action, uuid) is
  'Contrôle et comptage atomiques (verrou de ligne) d''une tentative par compte tenue en base (sujet : '
  'SHA-256 de l''identifiant du compte) : false sans rien compter si le compte est verrouillé pour cette '
  'opération, sinon compte la tentative (règle de private.auth_attempt_policy) et renvoie true (la '
  'tentative qui déclenche le verrou est permise). Interne : appelée par public.send_contact_invitation, '
  'public.create_item, public.replace_item_media, public.authorize_item_delivery, '
  'public.register_passkey_backup, public.remove_passkey_backup et public.deliver_passkey_backup (aucun '
  'EXECUTE).';

revoke all on function private.consume_account_attempt(private.auth_attempt_action, uuid) from public, anon, authenticated;

-- Plus rien ne dépend de l'ancien type (restrict le vérifie).
drop type private.auth_attempt_action_before_rollback restrict;

-- 1. Journal : reconstruction de audit.audit_action sans device_transfer_delivered.
alter type audit.audit_action rename to audit_action_before_rollback;

create type audit.audit_action as enum (
  'sign_up',
  'sign_in_succeeded',
  'sign_in_failed',
  'sign_in_throttled',
  'sign_out',
  'password_changed',
  'password_reset_requested',
  'email_change_requested',
  'mfa_factor_enrolled',
  'mfa_factor_removed',
  'mfa_recovery_code_used',
  'device_registered',
  'device_revoked',
  'device_verified',
  'key_backup_delivered',
  'signup_reset',
  'user_keys_published',
  'key_backup_stored',
  'timezone_change_requested',
  'timezone_change_cancelled',
  'pseudo_changed',
  'contact_invitation_sent',
  'contact_invitation_accepted',
  'contact_invitation_declined',
  'contact_removed',
  'contact_verified',
  'calendar_created',
  'calendar_title_changed',
  'calendar_deleted',
  'calendar_recipient_added',
  'calendar_recipient_removed',
  'item_created',
  'item_replaced',
  'item_deleted',
  'item_first_delivered',
  'passkey_backup_registered',
  'passkey_backup_removed',
  'passkey_backup_delivered'
);

-- Commentaire de la migration 20261210090000.
comment on type audit.audit_action is
  'Événement de sécurité journalisé. Les événements d''authentification sont écrits par les actions '
  'serveur (private.record_audit_event) ; les autres par des triggers ou fonctions en base. '
  'pseudo_changed : choix ou changement de pseudo (public.set_pseudo), sans le pseudo lui-même. '
  'device_verified : appareil prouvé par signature d''un défi serveur (public.mark_device_verified). '
  'key_backup_delivered : sauvegarde remise à un appareil par l''action serveur (public.deliver_key_backup). '
  'signup_reset : inscription abandonnée réinitialisée (public.reset_abandoned_signup). '
  'mfa_factor_enrolled : enrôlement TOTP enregistré avec ses codes de secours (public.register_mfa_enrollment, '
  'cible : le facteur). mfa_recovery_code_used : code de secours consommé (public.consume_mfa_recovery_code, '
  'cible : le facteur) ; écrit par la base seulement, refusé par public.record_auth_event. '
  'contact_invitation_sent : invitation créée (public.send_contact_invitation, cible : l''invitation). '
  'contact_invitation_accepted : invitation acceptée par l''invité, ou par une invitation réciproque par pseudo (cible : '
  'l''invitation). contact_invitation_declined : invitation refusée (cible : l''invitation). contact_removed : '
  'contact retiré par l''un des deux comptes (cible : l''autre compte). contact_verified : vérification signée '
  'des clés d''un contact enregistrée ou remplacée (public.set_contact_verification, cible : le contact). Les '
  'événements contact_* sont écrits par la base seulement, sans pseudo, email, clé ni signature. '
  'calendar_created, calendar_title_changed, calendar_deleted (cible : le calendrier), calendar_recipient_added, '
  'calendar_recipient_removed (cible : le destinataire), item_created, item_replaced, item_deleted (cible : '
  'l''item) : étape 5b, écrits par les fonctions des calendriers seulement, sans titre, date ni contenu. '
  'item_first_delivered (auteur : le destinataire, cible : l''item) : étape 6, première livraison d''un item à un '
  'autre compte que l''expéditeur, qui le gèle définitivement ; écrit une fois par item par '
  'public.authorize_item_delivery seulement. '
  'passkey_backup_registered (cible : la sauvegarde par passkey), passkey_backup_removed (cible : la sauvegarde '
  'par passkey retirée), passkey_backup_delivered (cible : l''appareil qui la reçoit) : ADR 0032, écrits par '
  'public.register_passkey_backup, public.remove_passkey_backup et public.deliver_passkey_backup seulement '
  '(refusés par public.record_auth_event), sans identifiant de passkey ni enveloppe.';

-- Conversion par le texte : toutes les valeurs présentes existent dans le
-- nouveau type (garde 0). La réécriture de la table ne déclenche aucun trigger
-- de ligne : l'ajout seul de audit.audit_log n'est pas contourné, aucune
-- ligne n'est modifiée ni supprimée.
alter table audit.audit_log
  alter column action type audit.audit_action using action::text::audit.audit_action;

-- Signature liée à l'ancien type : recréation à l'identique (migration
-- 20261128214349).
drop function private.record_audit_event(audit.audit_action_before_rollback, uuid, uuid, bytea) restrict;

-- Pourquoi SECURITY DEFINER : ni service_role ni authenticated n'ont de droit
-- sur la table ; la fonction est le seul point d'écriture.
create function private.record_audit_event(
  p_action audit.audit_action,
  p_actor_id uuid,
  p_target_id uuid,
  p_ip_hash bytea default null
)
returns uuid
language sql
volatile
security definer
set search_path = ''
as $$
  insert into audit.audit_log (actor_id, action, target_id, ip_hash)
  values (p_actor_id, p_action, p_target_id, p_ip_hash)
  returning id;
$$;

comment on function private.record_audit_event(audit.audit_action, uuid, uuid, bytea) is
  'Ajoute un événement au journal de sécurité et renvoie son identifiant. Appelée par les actions '
  'serveur (service_role) pour les événements d''authentification, et par les triggers de la base. '
  'La date est toujours celle du serveur.';

revoke all on function private.record_audit_event(audit.audit_action, uuid, uuid, bytea) from public, anon, authenticated;
grant execute on function private.record_audit_event(audit.audit_action, uuid, uuid, bytea) to service_role;

-- Plus rien ne dépend de l'ancien type (restrict le vérifie).
drop type audit.audit_action_before_rollback restrict;
