-- =============================================================================
-- Retour arrière de la migration 20261201090000_item_delivery
--
-- Annule exactement ce que crée la migration, dans l'ordre inverse. Vérifié
-- en CI par `pnpm db:check-rollbacks` : après ce script, la structure doit
-- être identique à celle d'avant la migration (état après 20261130130000).
--
-- À n'exécuter qu'avec une Edge Function de révélation et une route web qui
-- n'appellent plus public.authorize_item_delivery ni le compteur item_download.
--
-- Valeurs d'enum : Postgres ne sait pas retirer une valeur d'un enum.
--   - audit.audit_action est reconstruit à l'identique de son état après la
--     migration 20261130130000 (34 valeurs, même ordre, même commentaire), la
--     colonne audit.audit_log.action convertie, et private.record_audit_event
--     recréée à l'identique (version 20261128214349) ;
--   - private.auth_attempt_action est reconstruit à l'identique de son état
--     après la migration 20261130130000 (13 valeurs, même commentaire), la
--     colonne private.auth_attempts.action convertie, et les cinq fonctions
--     dont la signature en dépend recréées à l'identique : auth_attempt_policy
--     (version 20261130130000), consume_account_attempt (version
--     20261130100000, commentaire de 20261130130000), auth_attempt_retry_after,
--     record_auth_attempt et clear_auth_attempts (version 20261128214349) ; la
--     liste fermée private.server_auth_attempt_is_allowed revient à la version
--     20261130130000.
--
-- Gardes : REFUSE de s'exécuter si le journal contient un événement
-- item_first_delivered (journal en ajout seul : aucune trace n'est effacée pour
-- revenir en arrière), s'il existe un compteur item_download (un verrouillage
-- peut-être actif ne doit pas être levé en silence), ou si un item porte une
-- date de première livraison (supprimer la colonne lèverait le gel définitif
-- d'une photo déjà vue : elle redeviendrait modifiable). Il faut alors une
-- migration corrective (ajout).
--
-- Pourquoi `restrict` : si un objet plus récent dépend encore de ces objets,
-- le retour arrière échoue au lieu de le supprimer en silence.
-- =============================================================================

-- 0. Gardes.
do $$
begin
  if exists (select 1 from audit.audit_log as l where l.action::text = 'item_first_delivered') then
    raise exception 'retour arrière impossible : audit.audit_log contient des événements item_first_delivered'
      using errcode = 'object_not_in_prerequisite_state';
  end if;

  if exists (select 1 from private.auth_attempts as a where a.action::text = 'item_download') then
    raise exception 'retour arrière impossible : private.auth_attempts contient des compteurs item_download'
      using errcode = 'object_not_in_prerequisite_state';
  end if;

  if exists (select 1 from public.items as i where i.first_delivered_at is not null) then
    raise exception 'retour arrière impossible : des items ont déjà été livrés (gel définitif)'
      using errcode = 'object_not_in_prerequisite_state';
  end if;
end;
$$;

-- 4. Décision de livraison.
drop function public.authorize_item_delivery(uuid, uuid, uuid, text) restrict;
drop function private.session_satisfies_mfa(uuid, uuid) restrict;

-- 3. Commentaires de la migration 20261130130000.
comment on function private.can_access_item(uuid, uuid) is
  'Seule règle d''accès au contenu d''un item (specs 5 et 8 ter, ADR 0015) : vrai si l''item est ready, son '
  'calendrier non supprimé, et p_user_id est l''expéditeur, ou un destinataire actuel du calendrier qui possède '
  'sa clé et pour qui now() (heure du serveur) atteint l''instant reveal_local AT TIME ZONE son fuseau effectif '
  '(private.effective_timezone ; heure répétée : seconde occurrence). SECURITY DEFINER, STABLE. Aucun EXECUTE pour les clients (oracle sur le fuseau d''autrui) : '
  'la RLS passe par private.current_user_can_access_item ; l''étape 6 l''exposera à service_role.';

comment on table public.items is
  'Items (étape 5b, ADR 0015) : une photo programmée d''un calendrier. Le serveur ne connaît que des '
  'identifiants, une date flottante, des empreintes et des tailles : photo et miniature sont chiffrées sur '
  'l''appareil et stockées dans le bucket item-media ({calendar_id}/{item_id}/{revision}/photo et /thumbnail). '
  'Écrits uniquement par les fonctions service_role (create_item, mark_item_uploaded, replace_item_media, '
  'delete_item). Lisibles par l''expéditeur ; par un destinataire seulement si private.can_access_item '
  '(item prêt, case ouverte dans son fuseau effectif), depuis un appareil vérifié. Les cases fermées se lisent '
  'par public.calendar_item_slots (identifiant, date, type, état). Gel : remplacement et retrait refusés dès que '
  'la case est ouverte pour un destinataire actuel (trigger apply_rules).';

-- Trigger set_updated_at de la migration 20261130130000 (sans condition) :
-- supprimé avant la colonne dont sa condition dépend, recréé après.
drop trigger set_updated_at on public.items;

-- Règles des items, version de la migration 20261130130000.
create or replace function private.items_apply_rules()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    new.revision := 1;
    new.status := 'pending';
    new.created_at := now();
    new.updated_at := now();
    return new;
  end if;

  if tg_op = 'DELETE' then
    if private.item_is_open_for_any_recipient(old.id) then
      raise exception 'case déjà ouverte' using errcode = 'object_not_in_prerequisite_state';
    end if;
    return old;
  end if;

  if new.id is distinct from old.id
    or new.calendar_id is distinct from old.calendar_id
    or new.sender_id is distinct from old.sender_id
    or new.reveal_local is distinct from old.reveal_local
    or new.media_type is distinct from old.media_type
    or new.audience_type is distinct from old.audience_type then
    raise exception 'modification de l''item non permise' using errcode = 'insufficient_privilege';
  end if;

  if new.revision = old.revision then
    -- Confirmation de l'envoi seulement.
    if not (old.status = 'pending' and new.status = 'ready')
      or new.photo_hash is distinct from old.photo_hash
      or new.thumbnail_hash is distinct from old.thumbnail_hash
      or new.photo_size is distinct from old.photo_size
      or new.thumbnail_size is distinct from old.thumbnail_size then
      raise exception 'modification de l''item non permise' using errcode = 'insufficient_privilege';
    end if;
    return new;
  end if;

  if new.revision is distinct from old.revision + 1 or new.status <> 'pending' then
    raise exception 'modification de l''item non permise' using errcode = 'insufficient_privilege';
  end if;

  if private.item_is_open_for_any_recipient(old.id) then
    raise exception 'case déjà ouverte' using errcode = 'object_not_in_prerequisite_state';
  end if;
  return new;
end;
$$;

comment on function private.items_apply_rules() is
  'Trigger BEFORE INSERT OR UPDATE OR DELETE de public.items (tous les rôles) : insertion en révision 1, '
  'pending, dates du serveur ; colonnes signées immuables ; à révision égale, seulement pending → ready ; '
  'remplacement par révision + 1 en pending ; remplacement et suppression refusés (55000) si la case est '
  'ouverte pour un destinataire actuel (private.item_is_open_for_any_recipient) ; 42501 sinon. La cascade '
  'd''un calendrier ou d''un compte supprimé passe.';

-- Règle du gel, version de la migration 20261130130000.
create or replace function private.item_is_open_for_any_recipient(p_item_id uuid)
returns boolean
language sql
volatile
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.items as i
    join public.calendars as c on c.id = i.calendar_id
    join public.calendar_recipients as r on r.calendar_id = i.calendar_id
    join public.profiles as p on p.user_id = r.recipient_id
    where i.id = p_item_id
      and i.status = 'ready'
      and c.deleted_at is null
      -- clock_timestamp() et non now() (relecture 5b, N2) : now() est l'heure du
      -- début de la transaction ; une écriture qui a attendu un verrou pendant
      -- que la date passait verrait encore la case fermée. Pour le gel, le sens
      -- prudent est « gelé plus tôt ». can_access_item garde now() : une erreur
      -- y va dans le sens du refus.
      -- Instants comparés, comme dans can_access_item (heure d'hiver).
      and pg_catalog.clock_timestamp() >= (i.reveal_local at time zone private.effective_timezone(p.timezone, p.timezone_pending, p.timezone_effective_at))
  );
$$;

comment on function private.item_is_open_for_any_recipient(uuid) is
  'Règle du gel (specs 5, ADR 0015) : vrai si l''item est ready, son calendrier non supprimé, et clock_timestamp() atteint '
  'l''instant reveal_local AT TIME ZONE le fuseau effectif d''au moins un destinataire actuel (fuseau le plus '
  'en avance). Ne '
  'dépend pas des clés (sinon supprimer les clés contournerait le gel). SECURITY DEFINER, VOLATILE '
  '(clock_timestamp(), relecture 5b, N2). Interne (aucun EXECUTE).';

-- 2. Droits de la migration 20261130130000 (SELECT sur toute la table), puis
-- colonne et contraintes.
revoke select (
  id, calendar_id, sender_id, revision, reveal_local, media_type, audience_type, status,
  photo_hash, thumbnail_hash, photo_size, thumbnail_size, created_at, updated_at
) on table public.items from authenticated;
grant select on table public.items to authenticated;

alter table public.items
  drop constraint items_first_delivered_at_status_check,
  drop constraint items_first_delivered_at_check;

alter table public.items drop column first_delivered_at restrict;

create trigger set_updated_at
  before update on public.items
  for each row execute function private.set_updated_at();

-- 1. Liste fermée, version de la migration 20261130130000.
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
        -- Effacement après un succès (p_for_clear = true) : identifiant
        -- seulement, jamais l'IP, jamais sign_up, pseudo_change,
        -- key_backup_delivery, contact_invitation*, item_upload ni
        -- calendar_change.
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
  '(p_for_clear = false ; contact_invitation, contact_change et calendar_change par IP seulement) ou pour '
  'l''effacement (p_for_clear = true ; '
  'device_verification par compte compris). Faux pour toute valeur inconnue ou NULL. Interne (aucun EXECUTE).';

-- 1. Reconstruction de private.auth_attempt_action sans item_download.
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
  'calendar_change'
);

-- Commentaires de la migration 20261130130000 (type et nature du sujet).
comment on type private.auth_attempt_action is
  'Opération limitée : connexion, inscription, réinitialisation du mot de passe, lien magique, '
  'vérification d''un code MFA, choix ou changement de pseudo, remise de la sauvegarde à un appareil, '
  'vérification d''un appareil par défi signé (émission et réponse, device_verification), envoi d''une '
  'invitation de contact (contact_invitation, par compte invitant et par IP) et email de synthèse des '
  'invitations reçues (contact_invitation_email, un par compte invité et par 24 h), acceptation, refus et '
  'retrait d''un contact, et enregistrement de la vérification de ses clés (contact_change, par IP), items '
  'créés ou remplacés (item_upload, par compte, tenu en base), écritures des calendriers et des items '
  '(calendar_change, par IP).';

comment on type private.auth_attempt_subject is
  'Nature du sujet compté : identifier (email normalisé, ou identifiant du compte pour la MFA et le '
  'pseudo, la remise de la sauvegarde, la vérification d''un appareil, l''envoi d''invitations, les '
  'emails d''invitation reçus et les items créés ou remplacés) ou ip.';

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

-- Version de la migration 20261130130000 (créée sans analyse du corps, comme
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
      ('calendar_change', 'ip', 1000, interval '24 hours', interval '1 hour', interval '24 hours')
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

-- Version de la migration 20261130100000, commentaire de 20261130130000.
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
  'public.create_item et public.replace_item_media (aucun EXECUTE).';

revoke all on function private.consume_account_attempt(private.auth_attempt_action, uuid) from public, anon, authenticated;

-- Plus rien ne dépend de l'ancien type (restrict le vérifie).
drop type private.auth_attempt_action_before_rollback restrict;

-- 1. Journal : reconstruction de audit.audit_action sans item_first_delivered.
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
  'item_deleted'
);

-- Commentaire de la migration 20261130130000.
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
  'l''item) : étape 5b, écrits par les fonctions des calendriers seulement, sans titre, date ni contenu.';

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
