-- =============================================================================
-- Retour arrière de la migration 20261221090000_account_deletion
--
-- Annule exactement ce que crée la migration, dans l'ordre inverse. Vérifié
-- en CI par `pnpm db:check-rollbacks` : après ce script, la structure doit
-- être identique à celle d'avant la migration (état après 20261219090000).
--
-- À n'exécuter qu'avec un serveur web qui n'appelle plus
-- public.delete_own_account (la page « Supprimer mon compte » retirée).
--
-- Valeur d'enum : Postgres ne sait pas retirer une valeur d'un enum.
-- audit.audit_action est reconstruit à l'identique de son état après la
-- migration 20261218090000 (39 valeurs, même ordre, même commentaire), la
-- colonne audit.audit_log.action convertie, et private.record_audit_event
-- recréée à l'identique (version 20261128214349). Même méthode que les retours
-- arrière de 20261210090000 et 20261218090000.
--
-- Garde : REFUSE de s'exécuter si le journal contient un événement
-- account_deleted (journal en ajout seul : aucune trace n'est effacée pour
-- revenir en arrière). Les comptes déjà supprimés ne reviennent pas : un
-- retour arrière de schéma ne restaure pas de données.
--
-- Pourquoi `restrict` : si un objet plus récent dépend encore de ces objets,
-- le retour arrière échoue au lieu de le supprimer en silence.
-- =============================================================================

-- 0. Garde.
do $$
begin
  if exists (select 1 from audit.audit_log as l where l.action::text = 'account_deleted') then
    raise exception 'retour arrière impossible : audit.audit_log contient des événements account_deleted'
      using errcode = 'object_not_in_prerequisite_state';
  end if;
end;
$$;

-- 2. Fonction.
drop function public.delete_own_account() restrict;

-- 1. Journal : reconstruction de audit.audit_action sans account_deleted.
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
  'passkey_backup_delivered',
  'device_transfer_delivered'
);

-- Commentaire de la migration 20261218090000.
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
  '(refusés par public.record_auth_event), sans identifiant de passkey ni enveloppe. '
  'device_transfer_delivered (auteur : le compte, cible : l''appareil qui reçoit les clés) : ADR 0047, enveloppe '
  'd''un transfert entre appareils par QR code relevée, écrit par public.deliver_device_transfer seulement '
  '(refusé par public.record_auth_event), sans clé publique ni enveloppe.';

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
