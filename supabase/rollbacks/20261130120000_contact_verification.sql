-- =============================================================================
-- Retour arrière de la migration 20261130120000_contact_verification
--
-- Annule exactement ce que crée la migration, dans l'ordre inverse. Vérifié
-- en CI par `pnpm db:check-rollbacks` : après ce script, la structure doit
-- être identique à celle d'avant la migration.
--
-- DONNÉES SUPPRIMÉES : toutes les vérifications de contacts (colonnes
-- verified_key_id, verification_signature, verified_at). Les utilisateurs
-- devront revérifier leurs contacts en personne. À n'exécuter qu'avec un code
-- serveur qui n'appelle plus public.set_contact_verification.
--
-- Valeur d'enum `contact_verified` : Postgres ne sait pas retirer une valeur
-- d'un enum. audit.audit_action est reconstruit à l'identique de son état
-- après la migration 20261130100000 (25 valeurs, même ordre, même
-- commentaire), la colonne audit.audit_log.action convertie, et
-- private.record_audit_event, seule fonction dont la signature en dépend,
-- recréée à l'identique (version 20261128214349 ; corps, commentaire et
-- droits recopiés tels quels).
--
-- Pourquoi REFUSER s'il existe un événement contact_verified plutôt que de le
-- supprimer : le journal est en ajout seul, aucune trace n'est effacée pour
-- revenir en arrière. Il faut alors une migration corrective (ajout).
--
-- Pourquoi `restrict` : si un objet plus récent dépend encore de ces objets,
-- le retour arrière échoue au lieu de le supprimer en silence.
-- =============================================================================

-- 0. Garde : aucune trace de la nouvelle valeur.
do $$
begin
  if exists (
    select 1 from audit.audit_log as l
    where l.action::text = 'contact_verified'
  ) then
    raise exception 'retour arrière impossible : audit.audit_log contient des événements contact_verified'
      using errcode = 'object_not_in_prerequisite_state';
  end if;
end;
$$;

-- 5. Écriture
drop function public.set_contact_verification(uuid, uuid, uuid, uuid, bytea) restrict;

-- 4. Règles des modifications
drop trigger apply_rules on public.contacts;
drop function private.contacts_apply_rules() restrict;

-- 3. Colonnes de vérification (les contraintes qui les portent disparaissent
-- avec elles) et commentaire de la table de la migration 20261130100000.
alter table public.contacts
  drop constraint contacts_contact_id_verified_key_id_fkey,
  drop constraint contacts_verification_check,
  drop constraint contacts_verification_signature_check,
  drop column verified_at,
  drop column verification_signature,
  drop column verified_key_id;

comment on table public.contacts is
  'Relations de contact acceptées (étape 4a), une ligne par sens : (A, B) et (B, A), créées ensemble à '
  'l''acceptation et supprimées ensemble (clé étrangère de la table sur elle-même). Écrites uniquement par '
  'public.send_contact_invitation (invitation réciproque), accept_contact_invitation et remove_contact '
  '(service_role). Chaque compte lit ses propres lignes, depuis un appareil vérifié. L''étape 4c ajoutera '
  'l''état de vérification de la clé du contact, propre à chaque sens.';

-- 2. Clé candidate de user_keys
alter table public.user_keys drop constraint user_keys_user_id_id_key;

-- 1. Commentaire de private.auth_attempt_action (migration 20261130110000).
comment on type private.auth_attempt_action is
  'Opération limitée : connexion, inscription, réinitialisation du mot de passe, lien magique, '
  'vérification d''un code MFA, choix ou changement de pseudo, remise de la sauvegarde à un appareil, '
  'vérification d''un appareil par défi signé (émission et réponse, device_verification), envoi d''une '
  'invitation de contact (contact_invitation, par compte invitant et par IP) et email de synthèse des '
  'invitations reçues (contact_invitation_email, un par compte invité et par 24 h), acceptation, refus et '
  'retrait d''un contact (contact_change, par IP).';

-- 1. Journal : reconstruction de audit.audit_action sans contact_verified.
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
  'contact_removed'
);

-- Commentaire de la migration 20261130100000.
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
  'contact retiré par l''un des deux comptes (cible : l''autre compte). Les événements contact_* sont écrits par '
  'la base seulement, sans pseudo ni email.';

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
