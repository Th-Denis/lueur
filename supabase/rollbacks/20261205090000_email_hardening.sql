-- =============================================================================
-- Retour arrière de la migration 20261205090000_email_hardening
--
-- Annule exactement ce que crée la migration, dans l'ordre inverse. Vérifié
-- en CI par `pnpm db:check-rollbacks` : après ce script, la structure doit
-- être identique à celle d'avant la migration (état après 20261204090000).
--
-- À n'exécuter qu'avec un serveur web qui ne consomme plus le compteur
-- security_email et n'appelle plus public.claim_due_invitation_emails, et qui
-- envoie de nouveau l'email d'invitation au compte renvoyé par
-- public.send_contact_invitation (ancien régime, ADR 0013).
--
-- Reprise des emails d'invitation récents (étape 1) : avant de supprimer
-- l'état, chaque invité prévenu il y a moins de 24 h reçoit un compteur
-- contact_invitation_email consommé (private.consume_account_attempt : 1 par
-- 24 h, donc verrouillé 24 h à partir de maintenant). Sinon, la première
-- invitation de l'ancien régime lui ferait envoyer un second email dans les
-- 24 h. Le verrou court un peu plus longtemps que nécessaire (24 h depuis le
-- retour arrière et non depuis l'email) : un email de moins, jamais un de
-- trop. Les invitations en attente qui n'avaient pas encore été réservées
-- ne déclenchent aucun email (l'ancien régime ne prévient qu'à la création) :
-- elles restent visibles dans l'application.
--
-- Valeur d'enum : Postgres ne sait pas retirer une valeur d'un enum.
-- private.auth_attempt_action est reconstruit à l'identique de son état après
-- la migration 20261204090000 (16 valeurs, même commentaire), la colonne
-- private.auth_attempts.action convertie, et les cinq fonctions dont la
-- signature en dépend recréées à l'identique : auth_attempt_policy (version
-- 20261204090000), consume_account_attempt (version 20261130100000,
-- commentaire de 20261201090000), auth_attempt_retry_after,
-- record_auth_attempt et clear_auth_attempts (version 20261128214349) ; la
-- liste fermée private.server_auth_attempt_is_allowed revient à la version
-- 20261204090000.
--
-- Garde : REFUSE de s'exécuter s'il existe un compteur security_email (un
-- verrouillage peut-être actif ne doit pas être levé en silence). Les
-- compteurs s'effacent d'eux-mêmes (private.purge_auth_attempts) 24 h après
-- la dernière tentative ou la fin du dernier verrou ; sinon, il faut une
-- migration corrective.
--
-- Pourquoi `restrict` : si un objet plus récent dépend encore de ces objets,
-- le retour arrière échoue au lieu de le supprimer en silence.
-- =============================================================================

-- 0. Garde.
do $$
begin
  if exists (select 1 from private.auth_attempts as a where a.action::text = 'security_email') then
    raise exception 'retour arrière impossible : private.auth_attempts contient des compteurs security_email'
      using errcode = 'object_not_in_prerequisite_state';
  end if;
end;
$$;

-- 1. Reprise des emails d'invitation des dernières 24 h (voir l'en-tête).
select private.consume_account_attempt('contact_invitation_email', s.invitee_id)
from private.contact_invitation_email_state as s
where s.last_email_at > now() - interval '24 hours';

-- 6. Commentaire de la migration 20261130100000.
comment on function private.account_is_invitable(uuid) is
  'Vrai si le compte peut recevoir une invitation de contact : email confirmé, non supprimé, non anonyme, hors '
  'SSO, non banni (banned_until NULL ou passé). Même règle pour la voie email et la voie pseudo. Interne '
  '(aucun EXECUTE).';

-- 5. Planification des emails d'invitation.
drop function public.claim_due_invitation_emails(integer) restrict;

-- 4. Envoi d'une invitation, version de la migration 20261130100000.
create or replace function public.send_contact_invitation(
  p_inviter_id uuid,
  p_session_id uuid,
  p_invitee_email text default null,
  p_invitee_pseudo text default null
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_inviter_pseudo text;
  v_invitee_pseudo public.pseudo;
  v_invitee_id uuid;
  v_reciprocal_id uuid;
  v_invitation_id uuid;
begin
  if p_inviter_id is null
    or p_session_id is null
    or (p_invitee_email is null) = (p_invitee_pseudo is null) then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  -- Email déjà normalisé par l'action serveur : minuscules, sans espace ni
  -- caractère de contrôle, une seule arobase, 254 caractères au plus (RFC
  -- 5321). Aucune normalisation ici : une entrée non normalisée est refusée.
  if p_invitee_email is not null and not (
    pg_catalog.char_length(p_invitee_email) between 3 and 254
    and p_invitee_email = pg_catalog.lower(p_invitee_email)
    and p_invitee_email !~ '[[:space:][:cntrl:]]'
    and p_invitee_email ~ '^[^@]+@[^@]+$'
  ) then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  -- Pseudo : validé par le domaine (une seule règle), erreur relevée en 22023
  -- au message neutre plutôt qu'en 23514 avec le nom du domaine.
  if p_invitee_pseudo is not null then
    begin
      v_invitee_pseudo := p_invitee_pseudo::public.pseudo;
    exception
      when check_violation then
        raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
    end;
  end if;

  select p.pseudo into v_inviter_pseudo
  from public.profiles as p
  where p.user_id = p_inviter_id
  for key share;

  -- N1 : un invitant non invitable (banni, supprimé en douceur…) est refusé
  -- comme une session sans appareil vérifié : même erreur, avant tout
  -- comptage et toute résolution de la cible.
  if v_inviter_pseudo is null
    or not private.session_has_verified_device(p_inviter_id, p_session_id)
    or not private.account_is_invitable(p_inviter_id) then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  if not private.consume_account_attempt('contact_invitation', p_inviter_id) then
    raise exception 'trop d''invitations' using errcode = 'check_violation';
  end if;

  if v_invitee_pseudo is not null then
    select p.user_id into v_invitee_id
    from public.profiles as p
    where p.pseudo = v_invitee_pseudo
      and private.account_is_invitable(p.user_id)
    for key share;
  else
    -- users_email_partial_key (GoTrue) : unique sur email hors SSO (le
    -- filtre is_sso_user permet l'usage de l'index ; la règle complète est
    -- private.account_is_invitable, commune aux deux voies).
    select p.user_id into v_invitee_id
    from auth.users as u
    join public.profiles as p on p.user_id = u.id
    where u.email = p_invitee_email
      and u.is_sso_user = false
      and private.account_is_invitable(u.id)
    for key share of p;
  end if;

  if v_invitee_id is null or v_invitee_id = p_inviter_id then
    return null;
  end if;

  perform private.lock_contact_pair(p_inviter_id, v_invitee_id);

  delete from public.contact_invitations as i
  where i.status = 'pending'
    and i.expires_at <= now()
    and ((i.inviter_id = p_inviter_id and i.invitee_id = v_invitee_id)
      or (i.inviter_id = v_invitee_id and i.invitee_id = p_inviter_id));

  -- Déjà contacts, ou invitation déjà en attente dans ce sens : rien.
  if exists (
    select 1 from public.contacts as c
    where c.owner_id = p_inviter_id and c.contact_id = v_invitee_id
  ) or exists (
    select 1 from public.contact_invitations as i
    where i.inviter_id = p_inviter_id
      and i.invitee_id = v_invitee_id
      and i.status = 'pending'
  ) then
    return null;
  end if;

  -- Invitation réciproque, examinée AVANT le délai de réinvitation : si la
  -- cible avait refusé (ou retiré) l'invitant puis l'a elle-même invité, elle
  -- a changé d'avis. Voie pseudo : acceptation. Voie email : silencieux (B1,
  -- pas d'oracle email → compte), l'invitation de la cible reste en attente.
  select i.id into v_reciprocal_id
  from public.contact_invitations as i
  where i.inviter_id = v_invitee_id
    and i.invitee_id = p_inviter_id
    and i.status = 'pending'
  for update;

  if v_reciprocal_id is not null then
    if v_invitee_pseudo is null then
      return null;
    end if;
    update public.contact_invitations as i set status = 'accepted' where i.id = v_reciprocal_id;
    perform private.create_contact_pair(p_inviter_id, v_invitee_id);
    perform private.record_audit_event('contact_invitation_accepted', p_inviter_id, v_reciprocal_id);
    return null;
  end if;

  -- Délai de réinvitation en cours (refus ou retrait par la cible) : rien.
  if exists (
    select 1 from private.contact_invitation_cooldowns as k
    where k.inviter_id = p_inviter_id
      and k.invitee_id = v_invitee_id
      and k.started_at > now() - private.contact_invitation_cooldown()
  ) then
    return null;
  end if;

  insert into public.contact_invitations (inviter_id, invitee_id)
  values (p_inviter_id, v_invitee_id)
  returning id into v_invitation_id;
  perform private.record_audit_event('contact_invitation_sent', p_inviter_id, v_invitation_id);

  if private.consume_account_attempt('contact_invitation_email', v_invitee_id) then
    return v_invitee_id;
  end if;
  return null;
end;
$$;

comment on function public.send_contact_invitation(uuid, uuid, text, text) is
  'Envoie une invitation de contact (action serveur, service_role seulement, RPC PostgREST) du compte '
  'p_inviter_id, depuis la session p_session_id (appareil vérifié, pseudo choisi et invitant invitable '
  'exigés : 42501 générique), au compte désigné par exactement un de p_invitee_email (email normalisé, confirmé) ou '
  'p_invitee_pseudo. Renvoie l''identifiant du compte à prévenir par email, ou NULL dans tous les cas '
  'silencieux (compte inconnu, sans profil ou non invitable, soi-même, déjà contact, invitation en attente, '
  'délai de réinvitation de 30 jours après un refus ou un retrait par la cible, invitation réciproque : '
  'acceptée par la voie pseudo, laissée en attente par la voie email ; email de synthèse déjà attribué à '
  'l''invité dans les 24 h). Valeur réservée au serveur : la réponse au client est identique dans tous les cas. '
  '20 appels par 24 h et par invitant (23514, chaque appel valide compté) ; 22023 « paramètres invalides » '
  'pour un argument manquant ou mal formé. Journalise contact_invitation_sent ou contact_invitation_accepted.';

-- 3. et 2. État des emails d'invitation (index et contraintes avec la table).
drop table private.contact_invitation_email_state restrict;

-- 1. Liste fermée, version de la migration 20261204090000.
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
        -- Effacement après un succès (p_for_clear = true) : identifiant
        -- seulement, jamais l'IP, jamais sign_up, pseudo_change,
        -- key_backup_delivery, contact_invitation*, item_upload,
        -- calendar_change, item_download, notification_settings ni
        -- media_upload.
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
  '(p_for_clear = false ; contact_invitation, contact_change, calendar_change, item_download et '
  'notification_settings par IP seulement ; media_upload par compte seulement) ou pour l''effacement '
  '(p_for_clear = true ; device_verification par compte compris ; jamais media_upload). Faux pour toute '
  'valeur inconnue ou NULL. Interne (aucun EXECUTE).';

-- 1. Reconstruction de private.auth_attempt_action sans security_email.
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
  'media_upload'
);

-- Commentaires de la migration 20261204090000 (type et nature du sujet).
comment on type private.auth_attempt_action is
  'Opération limitée : connexion, inscription, réinitialisation du mot de passe, lien magique, '
  'vérification d''un code MFA, choix ou changement de pseudo, remise de la sauvegarde à un appareil, '
  'vérification d''un appareil par défi signé (émission et réponse, device_verification), envoi d''une '
  'invitation de contact (contact_invitation, par compte invitant et par IP) et email de synthèse des '
  'invitations reçues (contact_invitation_email, un par compte invité et par 24 h), acceptation, refus et '
  'retrait d''un contact, et enregistrement de la vérification de ses clés (contact_change, par IP), items '
  'créés ou remplacés (item_upload, par compte, tenu en base), écritures des calendriers et des items '
  '(calendar_change, par IP), téléchargements de fichiers chiffrés (item_download, par compte, tenu en base '
  'par public.authorize_item_delivery, et par IP, compté par la route web), réglages des notifications, '
  'enregistrement et suppression d''un abonnement web push compris (notification_settings, par IP, compté par '
  'l''action serveur), fichiers chiffrés déposés (media_upload, par compte, compté par la route de dépôt '
  'avant l''écriture).';

comment on type private.auth_attempt_subject is
  'Nature du sujet compté : identifier (email normalisé, ou identifiant du compte pour la MFA et le '
  'pseudo, la remise de la sauvegarde, la vérification d''un appareil, l''envoi d''invitations, les '
  'emails d''invitation reçus, les items créés ou remplacés, les téléchargements et les fichiers déposés) '
  'ou ip.';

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

-- Version de la migration 20261204090000 (créée sans analyse du corps, comme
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
      ('media_upload', 'ip', 800, interval '24 hours', interval '24 hours', interval '24 hours')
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

-- Version de la migration 20261130100000, commentaire de 20261201090000.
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
  'public.create_item, public.replace_item_media et public.authorize_item_delivery (aucun EXECUTE).';

revoke all on function private.consume_account_attempt(private.auth_attempt_action, uuid) from public, anon, authenticated;

-- Plus rien ne dépend de l'ancien type (restrict le vérifie).
drop type private.auth_attempt_action_before_rollback restrict;
