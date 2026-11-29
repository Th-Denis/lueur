-- =============================================================================
-- Retour arrière de la migration 20261129163213_mfa_recovery_codes
--
-- Annule exactement ce que crée la migration, dans l'ordre inverse, et
-- restaure la liste fermée de public.record_auth_event à dix événements
-- (mfa_factor_enrolled de nouveau autorisé).
-- Vérifié en CI par `pnpm db:check-rollbacks` : après ce script, la structure
-- doit être identique à celle d'avant la migration.
--
-- DONNÉES SUPPRIMÉES : les enrôlements connus, les empreintes des codes de
-- secours et celles des codes TOTP présentés depuis moins de 3 minutes (le
-- rejeu d'un code dans sa fenêtre redevient possible). Les facteurs TOTP de GoTrue restent en place ; après ce retour
-- arrière, ils ne sont plus « connus » et le serveur de 3b-2, s'il tournait
-- encore, les supprimerait à la connexion suivante. À n'exécuter qu'avec le
-- code serveur de 3b-1 (qui n'appelle pas ces fonctions).
--
-- Valeur d'enum `mfa_recovery_code_used` : Postgres ne sait pas retirer une
-- valeur d'un enum. Le type audit.audit_action est donc reconstruit à
-- l'identique de la migration 20261128214349 (mêmes 20 valeurs, même ordre,
-- même commentaire), la colonne audit.audit_log.action convertie vers lui, et
-- la seule fonction dont la signature en dépend, private.record_audit_event,
-- recréée à l'identique (corps, commentaire et droits recopiés tels quels :
-- l'export pg_dump doit être identique).
--
-- Pourquoi refuser s'il existe déjà un événement mfa_recovery_code_used : le
-- journal est en ajout seul (sa purge n'enlève que les lignes de plus d'un
-- an). Supprimer ou réécrire une trace pour revenir en arrière effacerait une
-- preuve de contournement de la MFA. Dans ce cas, le retour arrière échoue et
-- il faut une migration corrective (ajout) plutôt qu'un retour arrière.
--
-- Pourquoi `restrict` : si un objet plus récent dépend encore de ces objets,
-- le retour arrière échoue au lieu de le supprimer en silence.
-- =============================================================================

-- 0. Garde : aucune trace d'usage d'un code de secours.
do $$
begin
  if exists (
    select 1 from audit.audit_log as l
    where l.action::text = 'mfa_recovery_code_used'
  ) then
    raise exception 'retour arrière impossible : audit.audit_log contient des événements mfa_recovery_code_used'
      using errcode = 'object_not_in_prerequisite_state';
  end if;
end;
$$;

-- 6. Codes TOTP déjà présentés (données transitoires, 3 minutes)
drop function public.claim_totp_code(uuid, bytea) restrict;
drop table private.mfa_totp_codes_used restrict;
drop function private.totp_code_reuse_window() restrict;

-- 5. Liste fermée du journal : version à dix événements (migration
-- 20261129135755), corps et commentaires recopiés tels quels. `create or
-- replace` garde l'OID et les droits (aucun EXECUTE).
-- Seuls les événements d'authentification sont écrits par les actions
-- serveur ; aucun d'eux n'est écrit par un trigger ou une fonction de la base
-- (vérifié sur la migration 20261128214349). Les autres valeurs de
-- audit.audit_action restent réservées à la base.
create or replace function private.server_audit_action_is_allowed(p_action text)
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
        ('sign_up'),
        ('sign_in_succeeded'),
        ('sign_in_failed'),
        ('sign_in_throttled'),
        ('sign_out'),
        ('password_changed'),
        ('password_reset_requested'),
        ('email_change_requested'),
        ('mfa_factor_enrolled'),
        ('mfa_factor_removed')
    ) as l (action)
    where l.action = p_action
  );
$$;

comment on function private.server_audit_action_is_allowed(text) is
  'Liste fermée des événements que public.record_auth_event (actions serveur) peut journaliser : les '
  'dix événements d''authentification. Faux pour les événements écrits par la base (device_*, key_*, '
  'signup_reset, user_keys_published, timezone_*, pseudo_changed), pour toute valeur inconnue ou '
  'NULL. Interne (aucun EXECUTE).';

comment on function public.record_auth_event(text, uuid, uuid, bytea) is
  'Enveloppe de private.record_audit_event pour les actions serveur (service_role seulement, RPC '
  'PostgREST) : journalise un événement d''authentification (sign_up, sign_in_succeeded, '
  'sign_in_failed, sign_in_throttled, sign_out, password_changed, password_reset_requested, '
  'email_change_requested, mfa_factor_enrolled, mfa_factor_removed) et renvoie son identifiant. '
  'Les événements écrits par la base sont refusés ; ip_hash NULL ou 32 octets. 22023 (message '
  'neutre) sinon. Date toujours celle du serveur.';

-- 4. Enveloppes des actions serveur
drop function public.remaining_mfa_recovery_codes(uuid) restrict;
drop function public.unknown_verified_mfa_factors(uuid) restrict;
drop function public.consume_mfa_recovery_code(uuid, bytea) restrict;
drop function public.register_mfa_enrollment(uuid, uuid, bytea[]) restrict;

-- 3. Règle à un seul endroit
drop function private.mfa_recovery_code_count() restrict;

-- 2. Tables (codes d'abord : clé étrangère vers les enrôlements)
drop table private.mfa_recovery_codes restrict;
drop table private.mfa_enrollments restrict;

-- 1. Journal : reconstruction de audit.audit_action sans la nouvelle valeur.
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

comment on type audit.audit_action is
  'Événement de sécurité journalisé. Les événements d''authentification sont écrits par les actions '
  'serveur (private.record_audit_event) ; les autres par des triggers ou fonctions en base. '
  'pseudo_changed : choix ou changement de pseudo (public.set_pseudo), sans le pseudo lui-même. '
  'device_verified : appareil prouvé par signature d''un défi serveur (public.mark_device_verified). '
  'key_backup_delivered : sauvegarde remise à un appareil par l''action serveur (public.deliver_key_backup). '
  'signup_reset : inscription abandonnée réinitialisée (public.reset_abandoned_signup).';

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
