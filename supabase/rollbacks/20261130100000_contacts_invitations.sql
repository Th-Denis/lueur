-- =============================================================================
-- Retour arrière de la migration 20261130100000_contacts_invitations
--
-- Annule exactement ce que crée la migration, dans l'ordre inverse.
-- Vérifié en CI par `pnpm db:check-rollbacks` : après ce script, la structure
-- doit être identique à celle d'avant la migration.
--
-- DONNÉES SUPPRIMÉES : toutes les invitations, toutes les relations de
-- contact et tous les délais de réinvitation. Perte DURABLE pour les
-- utilisateurs (ils devront se réinviter) : à
-- n'exécuter qu'avant toute mise en service des contacts, ou en connaissance
-- de cause, avec un code serveur qui n'appelle plus ces fonctions.
--
-- Valeurs d'enum : Postgres ne sait pas retirer une valeur d'un enum. Les deux
-- types sont donc reconstruits à l'identique de leur état d'avant la migration
-- (mêmes valeurs, même ordre, même commentaire) :
--   - audit.audit_action : 21 valeurs (migration 20261128214349 plus
--     mfa_recovery_code_used de 20261129163213) ; private.record_audit_event,
--     seule fonction dont la signature en dépend, est recréée à l'identique ;
--   - private.auth_attempt_action : 8 valeurs (migration 20261128214349 plus
--     device_verification de 20261129193216) ; les quatre fonctions dont la
--     signature en dépend sont recréées à l'identique (auth_attempt_policy
--     dans sa version de 20261129193216, les trois autres dans celle de
--     20261128214349) ; corps, commentaires et droits recopiés tels quels.
--
-- Pourquoi REFUSER s'il existe un événement contact_* ou un compteur
-- contact_invitation* plutôt que de les supprimer : le journal est en ajout
-- seul (aucune trace effacée pour revenir en arrière), et un compteur en
-- cours est un verrouillage peut-être actif. Il faut alors une migration
-- corrective (ajout) plutôt qu'un retour arrière, ou attendre la purge des
-- compteurs (24 h après la dernière tentative et la fin du verrou).
--
-- Pourquoi `restrict` : si un objet plus récent dépend encore de ces objets,
-- le retour arrière échoue au lieu de le supprimer en silence.
-- =============================================================================

-- 0. Gardes : aucune trace ni aucun compteur des nouvelles valeurs.
do $$
begin
  if exists (
    select 1 from audit.audit_log as l
    where l.action::text in ('contact_invitation_sent', 'contact_invitation_accepted',
                             'contact_invitation_declined', 'contact_removed')
  ) then
    raise exception 'retour arrière impossible : audit.audit_log contient des événements contact_*'
      using errcode = 'object_not_in_prerequisite_state';
  end if;
  if exists (
    select 1 from private.auth_attempts as a
    where a.action::text in ('contact_invitation', 'contact_invitation_email')
  ) then
    raise exception 'retour arrière impossible : private.auth_attempts contient des compteurs contact_invitation*'
      using errcode = 'object_not_in_prerequisite_state';
  end if;
end;
$$;

-- 8. Purges
drop function private.purge_contact_invitation_cooldowns() restrict;
drop function private.purge_contact_invitations() restrict;

-- 7. Écritures
drop function public.remove_contact(uuid, uuid, uuid) restrict;
drop function public.decline_contact_invitation(uuid, uuid, uuid) restrict;
drop function public.accept_contact_invitation(uuid, uuid, uuid) restrict;
drop function public.send_contact_invitation(uuid, uuid, text, text) restrict;

-- 6. Règles internes
drop function private.create_contact_pair(uuid, uuid) restrict;
drop function private.start_contact_invitation_cooldown(uuid, uuid) restrict;
drop function private.lock_contact_pair(uuid, uuid) restrict;
drop function private.session_has_verified_device(uuid, uuid) restrict;

-- 5. Lecture : droits de user_keys (lecture de toute la table, comme en
-- 20261128214349 ; le REVOKE au niveau de la table retire aussi les droits par
-- colonne), commentaire d'origine de user_keys_select_own, politique des
-- contacts, vue et fonction des profils.
revoke select on table public.user_keys from authenticated;
grant select on table public.user_keys to authenticated;

comment on policy user_keys_select_own on public.user_keys is
  'Un utilisateur lit ses propres jeux de clés. La lecture des clés publiques des contacts sera ajoutée '
  'à l''étape 4 (nouvelle politique, additive).';

drop policy user_keys_select_contacts on public.user_keys;

drop view public.contact_profiles restrict;
drop function private.visible_contact_profiles() restrict;

-- 4 bis. Délais de réinvitation (index et trigger partent avec la table)
drop table private.contact_invitation_cooldowns restrict;

-- 4. Contacts (index, politique et clés étrangères partent avec la table)
drop table public.contacts restrict;

-- 3. Invitations (index, trigger et politique partent avec la table)
drop table public.contact_invitations restrict;
-- La politique supprimée avec la table, plus rien ne référence ces fonctions.
drop function private.received_invitation_inviter_is_invitable(uuid) restrict;
drop function private.account_is_invitable(uuid) restrict;
drop function private.contact_invitations_apply_rules() restrict;

-- 2. Types et règles
drop function private.contact_invitation_cooldown() restrict;
drop function private.contact_invitation_lifetime() restrict;
drop type public.contact_invitation_status restrict;

-- 1. Limites : comptage atomique par compte (dépend de l'enum, supprimé avant
-- sa reconstruction).
drop function private.consume_account_attempt(private.auth_attempt_action, uuid) restrict;

-- 1. Limites : liste fermée des enveloppes, version de la migration
-- 20261129193216 (corps et commentaire recopiés tels quels). `create or
-- replace` garde l'OID et les droits (aucun EXECUTE).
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
        -- Compteur par compte tenu en base (set_pseudo, deliver_key_backup) :
        -- seule l'IP est confiée à l'action serveur.
        ('pseudo_change', 'ip', false),
        ('key_backup_delivery', 'ip', false),
        -- Effacement après un succès (p_for_clear = true) : identifiant
        -- seulement, jamais l'IP, jamais sign_up, pseudo_change ni
        -- key_backup_delivery.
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
  '(p_for_clear = false) ou pour l''effacement (p_for_clear = true ; device_verification par compte '
  'compris). Faux pour toute valeur inconnue ou NULL. Interne (aucun EXECUTE).';

-- 1. Limites : reconstruction de private.auth_attempt_action sans
-- contact_invitation ni contact_invitation_email.
alter type private.auth_attempt_action rename to auth_attempt_action_before_rollback;

create type private.auth_attempt_action as enum (
  'sign_in',
  'sign_up',
  'password_reset',
  'magic_link',
  'mfa_verify',
  'pseudo_change',
  'key_backup_delivery',
  'device_verification'
);

-- Commentaires de la migration 20261129193216.
comment on type private.auth_attempt_action is
  'Opération limitée : connexion, inscription, réinitialisation du mot de passe, lien magique, '
  'vérification d''un code MFA, choix ou changement de pseudo, remise de la sauvegarde à un appareil, '
  'vérification d''un appareil par défi signé (émission et réponse, device_verification).';

comment on type private.auth_attempt_subject is
  'Nature du sujet compté : identifier (email normalisé, ou identifiant du compte pour la MFA et le '
  'pseudo, la remise de la sauvegarde et la vérification d''un appareil) ou ip.';

-- Conversion par le texte : toutes les valeurs présentes existent dans le
-- nouveau type (garde 0). La réécriture de la table ne déclenche aucun trigger
-- de ligne (updated_at inchangé).
alter table private.auth_attempts
  alter column action type private.auth_attempt_action using action::text::private.auth_attempt_action;

-- Signatures liées à l'ancien type : recréation à l'identique.
drop function private.clear_auth_attempts(private.auth_attempt_action_before_rollback, private.auth_attempt_subject, bytea) restrict;
drop function private.record_auth_attempt(private.auth_attempt_action_before_rollback, private.auth_attempt_subject, bytea) restrict;
drop function private.auth_attempt_retry_after(private.auth_attempt_action_before_rollback, private.auth_attempt_subject, bytea) restrict;
drop function private.auth_attempt_policy(private.auth_attempt_action_before_rollback, private.auth_attempt_subject) restrict;

-- Version de la migration 20261129193216.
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
      ('device_verification', 'ip', 30, interval '15 minutes', interval '15 minutes', interval '1 hour')
  ) as p (action, subject_kind, max_attempts, window_length, base_lockout, max_lockout)
  where p.action = p_action and p.subject_kind = p_subject_kind;
$$;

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

-- Plus rien ne dépend de l'ancien type (restrict le vérifie).
drop type private.auth_attempt_action_before_rollback restrict;

-- 1. Journal : reconstruction de audit.audit_action sans les événements
-- contact_*.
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
  'pseudo_changed'
);

-- Commentaire de la migration 20261129163213.
comment on type audit.audit_action is
  'Événement de sécurité journalisé. Les événements d''authentification sont écrits par les actions '
  'serveur (private.record_audit_event) ; les autres par des triggers ou fonctions en base. '
  'pseudo_changed : choix ou changement de pseudo (public.set_pseudo), sans le pseudo lui-même. '
  'device_verified : appareil prouvé par signature d''un défi serveur (public.mark_device_verified). '
  'key_backup_delivered : sauvegarde remise à un appareil par l''action serveur (public.deliver_key_backup). '
  'signup_reset : inscription abandonnée réinitialisée (public.reset_abandoned_signup). '
  'mfa_factor_enrolled : enrôlement TOTP enregistré avec ses codes de secours (public.register_mfa_enrollment, '
  'cible : le facteur). mfa_recovery_code_used : code de secours consommé (public.consume_mfa_recovery_code, '
  'cible : le facteur) ; écrit par la base seulement, refusé par public.record_auth_event.';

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
