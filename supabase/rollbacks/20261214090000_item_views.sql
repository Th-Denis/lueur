-- =============================================================================
-- Retour arrière de la migration 20261214090000_item_views
--
-- Annule exactement ce que crée la migration, dans l'ordre inverse. Vérifié
-- en CI par `pnpm db:check-rollbacks` : après ce script, la structure doit
-- être identique à celle d'avant la migration (état après 20261213092000).
--
-- À n'exécuter qu'avec un serveur web qui n'appelle plus
-- public.mark_items_seen ni public.received_unseen_calendars, ne lit plus
-- public.item_views et ne consomme plus le compteur item_view.
--
-- Aucune garde sur les VUES (contrairement à item_reactions) : une vue n'est
-- pas un contenu écrit par un utilisateur, seulement l'état « déjà vu » d'une
-- pastille. La perdre ne fait que réafficher des cases « à voir » ; aucune
-- donnée chiffrée, aucune révision signée n'est en jeu.
--
-- Valeur d'enum : Postgres ne sait pas retirer une valeur d'un enum.
-- private.auth_attempt_action est reconstruit à l'identique de son état après
-- la migration 20261210090000 (18 valeurs, même commentaire), la colonne
-- private.auth_attempts.action convertie, et les cinq fonctions dont la
-- signature en dépend recréées à l'identique : auth_attempt_policy (version
-- 20261210090000), consume_account_attempt (version 20261130100000,
-- commentaire de 20261210090000), auth_attempt_retry_after,
-- record_auth_attempt et clear_auth_attempts (version 20261128214349) ; la
-- liste fermée private.server_auth_attempt_is_allowed revient à la version
-- 20261210090000. Même méthode que le retour arrière de 20261210090000.
--
-- Garde : REFUSE de s'exécuter s'il existe un compteur item_view (un
-- verrouillage peut-être actif ne doit pas être levé en silence ; la valeur
-- ne peut de toute façon pas disparaître tant qu'une ligne l'utilise). Il
-- faut alors attendre son oubli ou le retirer délibérément.
--
-- Pourquoi `restrict` : si un objet plus récent dépend encore de ces objets,
-- le retour arrière échoue au lieu de le supprimer en silence.
-- =============================================================================

-- 0. Garde.
do $$
begin
  if exists (select 1 from private.auth_attempts where action::text = 'item_view') then
    raise exception 'retour arrière impossible : il existe un compteur item_view'
      using errcode = 'object_not_in_prerequisite_state';
  end if;
end;
$$;

-- 6. Trigger du remplacement du média (items), puis sa fonction.
drop trigger remove_views_on_replace on public.items restrict;
drop function private.items_remove_views_on_replace() restrict;

-- 5. Trigger du retrait d'un destinataire : version de la migration
-- 20261212090000 (corps et commentaire à l'identique). CREATE OR REPLACE
-- d'abord : l'ancienne version ne référence plus public.item_views, que l'on
-- peut ensuite supprimer.
create or replace function private.calendar_recipients_remove_item_keys()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  delete from public.item_reactions as x
  using public.items as i
  where i.calendar_id = old.calendar_id
    and x.item_id = i.id
    and x.author_id = old.recipient_id;

  delete from public.item_keys as k
  using public.items as i
  where i.calendar_id = old.calendar_id
    and k.item_id = i.id
    and k.recipient_id = old.recipient_id;
  return null;
end;
$$;

comment on function private.calendar_recipients_remove_item_keys() is
  'Trigger AFTER DELETE de public.calendar_recipients : supprime les clés ET les réactions (ADR 0036) du '
  'destinataire retiré pour les items de ce calendrier (retrait direct, retrait d''un contact ou suppression '
  'd''un compte, en cascade).';

-- 4. Lecture agrégée : enveloppe publique, puis fonction privée.
drop function public.received_unseen_calendars() restrict;
drop function private.received_unseen_calendars() restrict;

-- 3. Fonction d'écriture.
drop function public.mark_items_seen(uuid, uuid, uuid[]) restrict;

-- 1 et 2. Table (politique, contraintes et index avec elle).
drop table public.item_views restrict;

-- 0. Limite de débit : liste fermée, version de la migration 20261210090000.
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
        -- Effacement après un succès (p_for_clear = true) : identifiant
        -- seulement, jamais l'IP, jamais sign_up, pseudo_change,
        -- key_backup_delivery, contact_invitation*, item_upload,
        -- calendar_change, item_download, notification_settings,
        -- media_upload, security_email ni passkey_backup_change.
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
  'notification_settings et passkey_backup_change par IP seulement ; media_upload et security_email par '
  'compte seulement) ou pour l''effacement (p_for_clear = true ; device_verification par compte compris ; '
  'jamais media_upload, security_email ni passkey_backup_change). Jamais contact_invitation_email (retirée) '
  'ni item_upload. Faux pour toute valeur inconnue ou NULL. Interne (aucun EXECUTE).';

-- 0. Reconstruction de private.auth_attempt_action sans item_view.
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
  'passkey_backup_change'
);

-- Commentaires de la migration 20261210090000 (type et nature du sujet).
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
  'passkey (passkey_backup_change, par compte, tenu en base, et par IP, compté par l''action serveur).';

comment on type private.auth_attempt_subject is
  'Nature du sujet compté : identifier (email normalisé, ou identifiant du compte pour la MFA et le '
  'pseudo, la remise de la sauvegarde, la vérification d''un appareil, l''envoi d''invitations, les '
  'items créés ou remplacés, les téléchargements, les fichiers déposés et les sauvegardes par passkey, ou '
  'couple compte et type d''alerte pour les alertes de sécurité) ou ip.';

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

-- Version de la migration 20261210090000 (créée sans analyse du corps, comme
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
      ('passkey_backup_change', 'ip', 30, interval '24 hours', interval '1 hour', interval '24 hours')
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
