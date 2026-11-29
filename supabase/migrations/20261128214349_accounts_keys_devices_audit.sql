-- =============================================================================
-- Migration 20261128214349_accounts_keys_devices_audit
--
-- But : créer le schéma des comptes de l'étape 3 (authentification, clés,
-- phrase de récupération, appareils), sans aucune table des étapes suivantes.
--   1. Types partagés : type de compte, plateforme, fuseau IANA validé, pseudo,
--      paramètres Argon2id de la sauvegarde (format v1, ADR 0007).
--   2. `audit.audit_log` : journal de sécurité en ajout seul, écrit uniquement
--      par des fonctions serveur, illisible pour anon et authenticated, daté
--      par le serveur quel que soit l'auteur de l'écriture.
--   3. `public.profiles` : profil 1-1 avec auth.users ; changement de fuseau
--      effectif après 24 h, au plus une demande par heure, imposé par trigger
--      (specs, section 5). Le pseudo n'est jamais écrit par le client.
--   4. `public.devices` : appareils, liés à vie à la session Supabase Auth qui
--      les a enregistrés ; la révocation supprime la session (déconnexion à
--      distance) et exige une authentification récente pour un autre appareil.
--      `private.current_session_is_active_device()` : la session de la requête
--      doit appartenir à un appareil actif et vérifié pour lire ou écrire une donnée
--      sensible (B1).
--   5. `public.user_keys` et `public.user_key_backups` : clés publiques
--      (immuables) et sauvegarde chiffrée des clés privées (propriétaire seul,
--      depuis un appareil vérifié, sauf amorçage du premier jeu).
--   6. `private.auth_attempts` : compteurs de tentatives d'authentification par
--      identifiant haché et par IP hachée, pour le verrouillage progressif et la
--      limitation de débit (specs, section 7 bis).
--   7. Pseudo : choix et changement par `public.set_pseudo` (service_role
--      seulement), avec gel de 30 jours de l'ancien pseudo
--      (`private.released_pseudos`) et limitation de débit ; changer un pseudo
--      déjà choisi exige un appareil vérifié.
--   8. `public.deliver_key_backup` (remise de la sauvegarde à un nouvel
--      appareil par l'action serveur) et `public.reset_abandoned_signup`
--      (inscription abandonnée), réservées à service_role.
--
-- Pourquoi : les actions serveur de l'étape 3 (3b à 3d) s'appuient sur ces
-- tables ; les règles d'accès sont imposées en base (RLS, GRANT par colonne,
-- triggers) et pas seulement dans l'interface (CLAUDE.md, « Données »).
--
-- Pourquoi les appareils (4) avant les clés (5) : les politiques des clés
-- appellent private.current_session_is_active_device(), dont le corps SQL lit
-- public.devices et est validé à la création.
--
-- Décisions : ADR 0008 (docs/adr/0008-schema-comptes-cles-appareils.md).
-- Retour arrière : supabase/rollbacks/20261128214349_accounts_keys_devices_audit.sql
-- Tests : supabase/tests/003_* à 021_* (pgTAP).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Types partagés
-- -----------------------------------------------------------------------------

-- Préparation de la section 8 ter des specs : la valeur `creator` existe dès
-- maintenant, car une valeur d'enum ne peut pas être retirée (ALTER TYPE ...
-- DROP VALUE n'existe pas) ; aucun client ne peut la choisir (pas de GRANT sur
-- la colonne).
create type public.account_type as enum ('personal', 'creator');

comment on type public.account_type is
  'Type de compte : personal (V1, par défaut) ou creator (publications et monétisation, specs 8 ter, '
  'non utilisable en V1).';

create type public.device_platform as enum ('web', 'ios', 'android');

comment on type public.device_platform is
  'Plateforme d''un appareil : web (navigateur), ios ou android (application Expo, étape 10).';

-- Pourquoi une fonction : une contrainte CHECK (et donc un domaine) ne peut
-- pas contenir de sous-requête.
-- Pourquoi STABLE et non IMMUTABLE : la liste dépend des données tzdata du
-- serveur, qui changent avec les mises à jour de Postgres.
-- Pourquoi RETURNS NULL ON NULL INPUT : un domaine applique son CHECK aussi
-- aux valeurs nulles ; renvoyer NULL laisse les colonnes facultatives
-- (timezone_pending) accepter NULL.
create function private.is_iana_timezone(p_name text)
returns boolean
language sql
stable
strict
parallel safe
set search_path = ''
as $$
  select p_name !~ '^(posix|right)/'
    and p_name not in ('Factory', 'localtime', 'posixrules')
    and exists (select 1 from pg_catalog.pg_timezone_names as z where z.name = p_name);
$$;

comment on function private.is_iana_timezone(text) is
  'Vrai si le nom est un fuseau IANA connu du serveur (pg_timezone_names), à la casse exacte. '
  'Exclut les copies posix/ et right/ et les pseudo-fuseaux Factory, localtime et posixrules. '
  'Les alias historiques (Asia/Calcutta, US/Eastern) restent acceptés : certains navigateurs les renvoient.';

-- EXECUTE nécessaire à authenticated : le CHECK d'un domaine est évalué avec
-- les droits de l'utilisateur qui écrit la ligne.
revoke all on function private.is_iana_timezone(text) from public;
grant execute on function private.is_iana_timezone(text) to authenticated, service_role;

create domain public.iana_timezone as text
  constraint iana_timezone_check check (private.is_iana_timezone(value));

comment on domain public.iana_timezone is
  'Identifiant de fuseau IANA (ex. Europe/Paris), validé contre la base tzdata du serveur (specs, section 5).';

-- Identifiant d'invitation (étape 4) : ASCII minuscule, chiffres, « _ » et
-- « - », 3 à 30 caractères, commençant et finissant par une lettre ou un
-- chiffre. Pourquoi si strict : pas de sosies Unicode ni de casse pour
-- usurper le pseudo d'un proche.
-- Pourquoi un domaine plutôt qu'un CHECK de colonne : la même règle s'applique
-- à profiles.pseudo, à private.released_pseudos.pseudo et à l'argument de
-- public.set_pseudo (conversion explicite), écrite à un seul endroit. Une
-- expression régulière (et non une fonction) : aucun droit EXECUTE à accorder.
-- En Postgres, « $ » ne tolère pas de saut de ligne final (test 011).
create domain public.pseudo as text
  constraint pseudo_check check (value ~ '^[a-z0-9][a-z0-9_-]{1,28}[a-z0-9]$');

comment on domain public.pseudo is
  'Pseudo d''un compte : [a-z0-9_-], 3 à 30 caractères, commençant et finissant par une lettre ou un '
  'chiffre (pas de sosie Unicode ni de variante de casse).';

-- Paramètres Argon2id de la sauvegarde des clés, tels que produits par
-- `createKeyBackup` (packages/crypto, KeyBackupKdfParams) : la base refuse ce
-- que `restoreKeyBackup` refuserait (ADR 0007, décision 3).
-- Encodage du sel : hexadécimal minuscule (32 caractères), comme les vecteurs
-- du paquet crypto. Pourquoi pas base64 : plusieurs variantes (standard, URL,
-- avec ou sans remplissage) ; l'hexadécimal minuscule n'a qu'une écriture.
-- Pourquoi des CASE imbriqués : AND n'impose pas d'ordre d'évaluation, et
-- convertir en numeric une chaîne JSON lèverait une erreur au lieu de refuser.
create domain public.argon2id_kdf_params as jsonb
  constraint argon2id_kdf_params_check check (
    case
      when jsonb_typeof(value) <> 'object' then false
      -- Exactement ces quatre clés, ni plus ni moins.
      when not (value ?& array['algorithm', 'opsLimit', 'memLimitBytes', 'salt']) then false
      when (value - array['algorithm', 'opsLimit', 'memLimitBytes', 'salt']) <> '{}'::jsonb then false
      when jsonb_typeof(value -> 'algorithm') <> 'string'
        or jsonb_typeof(value -> 'opsLimit') <> 'number'
        or jsonb_typeof(value -> 'memLimitBytes') <> 'number'
        or jsonb_typeof(value -> 'salt') <> 'string' then false
      else
        value ->> 'algorithm' = 'argon2id13'
        -- Passes : de 3 (minimum OWASP retenu) à 10 (plafond anti-blocage), entier.
        and (value -> 'opsLimit')::numeric between 3 and 10
        and (value -> 'opsLimit')::numeric = trunc((value -> 'opsLimit')::numeric)
        -- Mémoire : de 64 Mio à 256 Mio, en octets, entier.
        and (value -> 'memLimitBytes')::numeric between 67108864 and 268435456
        and (value -> 'memLimitBytes')::numeric = trunc((value -> 'memLimitBytes')::numeric)
        -- Sel : 16 octets (crypto_pwhash_SALTBYTES) en hexadécimal minuscule.
        and value ->> 'salt' ~ '^[0-9a-f]{32}$'
    end
  );

comment on domain public.argon2id_kdf_params is
  'Paramètres Argon2id d''une sauvegarde de clés (format v1, ADR 0007) : objet JSON '
  '{"algorithm":"argon2id13","opsLimit":3..10,"memLimitBytes":67108864..268435456,"salt":"<32 hex minuscules>"}, '
  'sans autre clé.';

-- -----------------------------------------------------------------------------
-- 2. Journal de sécurité
-- -----------------------------------------------------------------------------

-- Toutes les actions de l'étape 3 sont déclarées dès maintenant : une valeur
-- d'enum ajoutée plus tard ne pourrait pas être retirée par un retour arrière.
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

create table audit.audit_log (
  id uuid not null default private.uuid_generate_v7(),
  actor_id uuid,
  action audit.audit_action not null,
  target_id uuid,
  ip_hash bytea,
  created_at timestamptz not null default now(),
  constraint audit_log_pkey primary key (id),
  constraint audit_log_ip_hash_check check (ip_hash is null or octet_length(ip_hash) = 32)
);

comment on table audit.audit_log is
  'Journal de sécurité, en ajout seul (UPDATE, TRUNCATE et DELETE refusés par trigger, sauf purge des '
  'lignes plus anciennes que private.audit_retention()). Aucun droit pour anon, authenticated ni '
  'service_role : écriture par fonctions SECURITY DEFINER uniquement. Aucune donnée sensible ni texte '
  'libre (ni email, ni IP, ni pseudo, ni contenu) : identifiants et empreintes seulement. Pas de colonne '
  'updated_at : une ligne n''est jamais modifiée. Conservé après la suppression du compte, jusqu''à la purge.';
comment on column audit.audit_log.id is 'Identifiant UUID v7 de l''événement.';
comment on column audit.audit_log.actor_id is
  'Utilisateur à l''origine de l''événement (auth.users.id), NULL pour le système ou un visiteur non '
  'identifié (échec de connexion). Sans clé étrangère : le journal survit à la suppression du compte '
  'jusqu''à sa purge (durée de conservation).';
comment on column audit.audit_log.action is 'Nature de l''événement.';
comment on column audit.audit_log.target_id is
  'Objet concerné (utilisateur, appareil, jeu de clés…), dont la nature découle de action. Sans clé '
  'étrangère, pour la même raison que actor_id. Écart assumé avec les specs (« target ») : un UUID typé '
  'plutôt qu''un texte libre, qui pourrait recevoir une donnée sensible.';
comment on column audit.audit_log.ip_hash is
  'Empreinte de l''adresse IP (32 octets, BLAKE2b-256 à clé secrète calculée par le serveur '
  'applicatif), NULL si inconnue (écriture par trigger). Jamais l''IP en clair : l''espace des '
  'adresses IPv4 est trop petit pour une empreinte sans clé.';
comment on column audit.audit_log.created_at is
  'Date de l''événement (UTC, heure du serveur) : toute valeur fournie à l''insertion est remplacée par '
  'now(), même pour le propriétaire de la table (trigger set_created_at).';

-- Requête servie : purge planifiée `delete ... where created_at < now() - private.audit_retention()`
-- (private.purge_audit_log).
create index audit_log_created_at_idx on audit.audit_log (created_at);

comment on index audit.audit_log_created_at_idx is
  'Sert la purge par ancienneté (private.purge_audit_log).';

-- Moindre privilège : le schéma audit n'est utilisable que par service_role,
-- et même lui ne reçoit aucun droit sur la table. RLS activée sans politique
-- (tout refuser) en défense en profondeur, et imposée par le garde-fou.
alter table audit.audit_log enable row level security;
revoke all on table audit.audit_log from public, anon, authenticated, service_role;

-- Durée de conservation du journal, à un seul endroit.
create function private.audit_retention()
returns interval
language sql
immutable
parallel safe
set search_path = ''
as $$
  select interval '1 year';
$$;

comment on function private.audit_retention() is
  'Durée de conservation du journal de sécurité (1 an, validé par Thibaut le 2026-11-29 : intérêt légitime, '
  'minimisation et besoins d''enquête). Les lignes plus anciennes peuvent être purgées, les autres jamais. Elle court aussi '
  'après la suppression du compte (aucune clé étrangère vers auth.users).';

revoke all on function private.audit_retention() from public, anon, authenticated;

create function private.audit_log_prevent_changes()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  -- Seule exception : la purge d'une ligne arrivée au terme de sa conservation.
  if tg_op = 'DELETE' then
    if old.created_at < now() - private.audit_retention() then
      return old;
    end if;
  end if;
  raise exception 'audit.audit_log est en ajout seul : % refusé', tg_op
    using errcode = 'insufficient_privilege';
end;
$$;

comment on function private.audit_log_prevent_changes() is
  'Trigger de audit.audit_log : refuse UPDATE et TRUNCATE, et DELETE sauf pour une ligne plus ancienne '
  'que private.audit_retention(). S''applique aussi au propriétaire de la table.';

revoke all on function private.audit_log_prevent_changes() from public, anon, authenticated;

create trigger audit_log_prevent_update_delete
  before update or delete on audit.audit_log
  for each row execute function private.audit_log_prevent_changes();

create trigger audit_log_prevent_truncate
  before truncate on audit.audit_log
  for each statement execute function private.audit_log_prevent_changes();

-- Pourquoi un trigger alors qu'aucun rôle de l'API n'a INSERT : la date d'un
-- événement ne doit dépendre d'aucun auteur, pas même d'une fonction serveur
-- future ou du propriétaire de la table. Sans lui, une ligne antidatée d'un an
-- pourrait être insérée puis purgée aussitôt (effacement déguisé), ou une
-- ligne postdatée échapper à la purge (conservation au-delà de la durée
-- annoncée).
create function private.audit_log_set_created_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.created_at := now();
  return new;
end;
$$;

comment on function private.audit_log_set_created_at() is
  'Trigger BEFORE INSERT de audit.audit_log : impose created_at = now() (heure du serveur), quel que '
  'soit l''auteur de l''insertion, propriétaire de la table compris.';

revoke all on function private.audit_log_set_created_at() from public, anon, authenticated;

create trigger set_created_at
  before insert on audit.audit_log
  for each row execute function private.audit_log_set_created_at();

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

create function private.purge_audit_log()
returns bigint
language sql
volatile
security definer
set search_path = ''
as $$
  with purged as (
    delete from audit.audit_log
    where created_at < now() - private.audit_retention()
    returning 1
  )
  select count(*) from purged;
$$;

comment on function private.purge_audit_log() is
  'Supprime les événements plus anciens que la durée de conservation et renvoie leur nombre. '
  'Idempotente ; destinée à une tâche planifiée (service_role).';

revoke all on function private.purge_audit_log() from public, anon, authenticated;
grant execute on function private.purge_audit_log() to service_role;

-- Trigger générique : journalise l'insertion d'une ligne.
--   tg_argv[0] : action (valeur de audit.audit_action)
--   tg_argv[1] : nom de la colonne qui identifie la cible
-- Pourquoi SECURITY DEFINER : l'utilisateur qui insère n'a aucun droit sur le
-- journal. Pourquoi en base plutôt que dans l'application : l'événement est
-- journalisé quel que soit le chemin d'écriture.
create function private.audit_inserted_row()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.record_audit_event(
    tg_argv[0]::audit.audit_action,
    (select auth.uid()),
    (pg_catalog.to_jsonb(new) ->> tg_argv[1])::uuid
  );
  return null;
end;
$$;

comment on function private.audit_inserted_row() is
  'Trigger AFTER INSERT générique : journalise l''action tg_argv[0] avec, pour cible, la colonne '
  'tg_argv[1] de la ligne insérée et, pour acteur, auth.uid() (NULL hors requête utilisateur).';

revoke all on function private.audit_inserted_row() from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 3. Profils et fuseau horaire
-- -----------------------------------------------------------------------------

create table public.profiles (
  user_id uuid not null,
  pseudo public.pseudo,
  timezone public.iana_timezone not null,
  timezone_pending public.iana_timezone,
  timezone_effective_at timestamptz,
  timezone_requested_at timestamptz,
  key_bootstrap_opened_at timestamptz not null default now(),
  key_bootstrap_session_id uuid,
  account_type public.account_type not null default 'personal',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint profiles_pkey primary key (user_id),
  constraint profiles_user_id_fkey foreign key (user_id)
    references auth.users (id) on delete cascade,
  constraint profiles_pseudo_key unique (pseudo),
  constraint profiles_timezone_pending_check check (
    timezone_pending is null or timezone_pending <> timezone
  ),
  constraint profiles_timezone_pending_effective_at_check check (
    (timezone_pending is null) = (timezone_effective_at is null)
  ),
  -- Dénormalisation assumée (voir le commentaire de timezone_requested_at) :
  -- tant qu'une demande court, son échéance est exactement sa date + 24 h.
  -- coalesce : un CHECK évalué à NULL serait accepté.
  constraint profiles_timezone_effective_at_requested_at_check check (
    timezone_pending is null
    or coalesce(timezone_effective_at = timezone_requested_at + interval '24 hours', false)
  )
);

comment on table public.profiles is
  'Profil minimal d''un compte, 1-1 avec auth.users. Créé par l''utilisateur lui-même à la fin de '
  'l''inscription (et non par un trigger sur auth.users), avec son premier fuseau ; le pseudo est choisi '
  'ensuite par une action serveur (public.set_pseudo). Lisible par son seul propriétaire à ce stade ; '
  'l''étape 4 ajoutera la lecture par les contacts. Avatar chiffré reporté (ADR 0008).';
comment on column public.profiles.user_id is
  'Identifiant du compte (auth.users.id), clé primaire. Nommé user_id et non id : il est attribué par '
  'Supabase Auth (UUID v4), pas par private.uuid_generate_v7().';
comment on column public.profiles.pseudo is
  'Pseudo unique, servant à inviter le compte (étape 4) : domaine public.pseudo. NULL tant qu''il n''est '
  'pas choisi. Écrit uniquement par public.set_pseudo (service_role), jamais par le client : gel de '
  'l''ancien pseudo, limitation de débit et journal. Donnée non sensible, en clair.';
comment on column public.profiles.timezone is
  'Fuseau IANA en vigueur (hors changement arrivé à échéance : voir private.effective_timezone). '
  'Fixé librement à la création, puis modifiable uniquement via timezone_pending (délai de 24 h).';
comment on column public.profiles.timezone_pending is
  'Nouveau fuseau demandé, en attente ; NULL si aucun changement en cours. Seule colonne de fuseau '
  'modifiable par l''utilisateur, au plus une nouvelle demande par heure.';
comment on column public.profiles.timezone_effective_at is
  'Instant (UTC, heure du serveur) à partir duquel timezone_pending s''applique : demande + 24 h, '
  'calculé par trigger. NULL si aucun changement en cours.';
comment on column public.profiles.timezone_requested_at is
  'Instant (UTC, heure du serveur) de la dernière nouvelle demande de fuseau, conservé après son '
  'annulation ou son application ; NULL si aucune demande. Sert la limite d''une demande par heure. '
  'Dénormalisation assumée : pendant une demande, timezone_effective_at = timezone_requested_at + 24 h '
  '(CHECK) ; la colonne est nécessaire car cette date doit survivre à l''annulation (sinon annuler puis '
  'redemander contournerait la limite). Écrite uniquement par trigger.';
comment on column public.profiles.key_bootstrap_opened_at is
  'Ouverture de la fenêtre d''amorçage des clés du compte (UTC) : imposée par trigger à la création du '
  'profil à la confirmation de l''email du compte (auth.users.email_confirmed_at, à défaut created_at, à '
  'défaut now()), rouverte à now() seulement par public.reset_abandoned_signup. L''amorçage (premier '
  'jeu de clés et sa sauvegarde depuis un appareil non vérifié) n''est permis que pendant l''heure qui '
  'suit. Aucun client ne peut l''écrire (pas de GRANT). Pourquoi par compte et non par appareil : un '
  'appareil neuf ne doit pas rouvrir la fenêtre d''un compte ancien resté sans clés.';
comment on column public.profiles.key_bootstrap_session_id is
  'Session Supabase Auth (auth.sessions.id) à laquelle l''amorçage est réservé après une '
  'réinitialisation : celle qui a fourni la preuve par email à public.reset_abandoned_signup. NULL à '
  'la création (toute session du compte peut alors amorcer pendant la fenêtre). Sans clé étrangère : '
  'une session supprimée ne doit rien rouvrir (aucune autre session ne lui correspondra). Aucun client '
  'ne peut l''écrire (pas de GRANT).';
comment on column public.profiles.account_type is
  'Type de compte (specs 8 ter) ; personal par défaut, non modifiable par l''utilisateur.';
comment on column public.profiles.created_at is 'Date de création (UTC).';
comment on column public.profiles.updated_at is 'Date de dernière modification (UTC), maintenue par trigger.';

comment on constraint profiles_pseudo_key on public.profiles is
  'Un pseudo désigne un seul compte (plusieurs profils sans pseudo restent possibles). Sert aussi la '
  'recherche par pseudo (étape 4).';

-- Fuseau effectif : la règle des 24 h à un seul endroit, réutilisée par le
-- trigger ci-dessous et, plus tard, par can_access_item (étape 6).
-- Pourquoi text et non public.iana_timezone : renvoyer le domaine relancerait
-- sa validation (lecture de tzdata) à chaque appel.
create function private.effective_timezone(
  p_timezone text,
  p_timezone_pending text,
  p_timezone_effective_at timestamptz
)
returns text
language sql
stable
parallel safe
set search_path = ''
as $$
  select case
    when p_timezone_pending is not null and p_timezone_effective_at <= now() then p_timezone_pending
    else p_timezone
  end;
$$;

comment on function private.effective_timezone(text, text, timestamptz) is
  'Fuseau effectif d''un profil à l''instant de la transaction (now(), heure du serveur, jamais celle '
  'de l''appareil) : le fuseau demandé s''il est arrivé à échéance, sinon le fuseau en vigueur.';

revoke all on function private.effective_timezone(text, text, timestamptz) from public, anon;
grant execute on function private.effective_timezone(text, text, timestamptz) to authenticated, service_role;

-- Pourquoi SECURITY DEFINER : le trigger écrit dans audit.audit_log, où
-- l'utilisateur n'a aucun droit.
create function private.profiles_apply_timezone_rules()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_change_due boolean;
  v_current_timezone text;
begin
  if tg_op = 'INSERT' then
    -- Premier fuseau : appliqué immédiatement (aucune case ne peut encore
    -- viser ce compte), sans changement en attente.
    new.timezone_pending := null;
    new.timezone_effective_at := null;
    new.timezone_requested_at := null;
    -- Fenêtre d'amorçage des clés (décision du 2026-11-29) : ancrée sur la
    -- confirmation de l'email du compte (à défaut, sur sa création dans
    -- auth.users ; à défaut, maintenant), et non sur la création du profil.
    -- Pourquoi : un profil créé tardivement ne doit pas rouvrir une fenêtre ;
    -- plus d'une heure après la confirmation, l'amorçage passe par
    -- public.reset_abandoned_signup (preuve par email). Lecture de auth.users
    -- possible car la fonction est SECURITY DEFINER.
    new.key_bootstrap_opened_at := coalesce(
      (select coalesce(u.email_confirmed_at, u.created_at) from auth.users as u where u.id = new.user_id),
      now()
    );
    -- Pas de session réservée à la création : seule la réinitialisation en pose une.
    new.key_bootstrap_session_id := null;
    return new;
  end if;

  -- Un changement arrivé à échéance est d'abord intégré à timezone.
  v_change_due := old.timezone_pending is not null and old.timezone_effective_at <= now();
  v_current_timezone := private.effective_timezone(old.timezone, old.timezone_pending, old.timezone_effective_at);
  -- Toute écriture directe de timezone ou de la date de demande est ignorée
  -- (comme created_at) ; seul ce trigger les fait évoluer.
  new.timezone := v_current_timezone;
  new.timezone_requested_at := old.timezone_requested_at;

  if new.timezone_pending is not distinct from old.timezone_pending then
    -- Aucune nouvelle demande (y compris la même valeur redemandée) : on
    -- conserve l'échéance, ou on solde la demande échue.
    if v_change_due then
      new.timezone_pending := null;
      new.timezone_effective_at := null;
    else
      new.timezone_effective_at := old.timezone_effective_at;
    end if;
  elsif new.timezone_pending is null or new.timezone_pending = v_current_timezone then
    -- Annulation (ou retour au fuseau en vigueur) : sans risque, le fuseau en
    -- vigueur reste appliqué ; toujours permise, sans limite de fréquence.
    new.timezone_pending := null;
    new.timezone_effective_at := null;
    if old.timezone_pending is not null and not v_change_due then
      perform private.record_audit_event('timezone_change_cancelled', (select auth.uid()), new.user_id);
    end if;
  else
    -- Nouvelle demande : au plus une par heure (N4). Pourquoi : chaque demande
    -- relance le délai et écrit au journal ; sans limite, un client fautif ou
    -- malveillant pourrait remplir le journal (il n'est purgé qu'après 1 an).
    -- La date de la dernière demande survit à une annulation : annuler puis
    -- redemander ne contourne pas la limite.
    if old.timezone_requested_at is not null
      and old.timezone_requested_at > now() - interval '1 hour' then
      raise exception 'une seule demande de changement de fuseau par heure'
        using errcode = 'check_violation';
    end if;
    -- Le délai repart de zéro, même si une autre demande courait.
    new.timezone_requested_at := now();
    new.timezone_effective_at := now() + interval '24 hours';
    perform private.record_audit_event('timezone_change_requested', (select auth.uid()), new.user_id);
  end if;
  return new;
end;
$$;

comment on function private.profiles_apply_timezone_rules() is
  'Trigger BEFORE INSERT OR UPDATE de public.profiles (specs, section 5, anti-triche) : à la création, '
  'aucun changement en attente ; ensuite, timezone n''est jamais écrit directement, une demande '
  '(timezone_pending) prend effet 24 h plus tard (heure du serveur), au plus une nouvelle demande par '
  'heure (annuler ou revenir au fuseau en vigueur reste libre), chaque demande ou annulation est '
  'journalisée.';

revoke all on function private.profiles_apply_timezone_rules() from public, anon, authenticated;

create trigger apply_timezone_rules
  before insert or update on public.profiles
  for each row execute function private.profiles_apply_timezone_rules();

create trigger set_updated_at
  before update on public.profiles
  for each row execute function private.set_updated_at();

alter table public.profiles enable row level security;

-- Droits par colonne : l'utilisateur crée son profil avec son premier fuseau,
-- puis ne peut modifier que timezone_pending. Le pseudo n'est dans aucun
-- GRANT : il passe par public.set_pseudo (section 7).
-- Pas de DELETE : la suppression du compte passe par Supabase Auth (cascade).
grant select on table public.profiles to authenticated;
grant insert (user_id, timezone) on table public.profiles to authenticated;
grant update (timezone_pending) on table public.profiles to authenticated;

create policy profiles_select_own on public.profiles
  for select to authenticated
  using (user_id = (select auth.uid()));

create policy profiles_insert_own on public.profiles
  for insert to authenticated
  with check (user_id = (select auth.uid()));

-- profiles_update_own est créée à la fin de la section 4 : elle exige un
-- appareil vérifié (private.current_session_is_active_device), fonction qui
-- lit public.devices et n'existe pas encore ici.

comment on policy profiles_select_own on public.profiles is
  'Un utilisateur ne lit que son propre profil (lecture par les contacts : étape 4).';
comment on policy profiles_insert_own on public.profiles is
  'Un utilisateur ne crée que son propre profil, une seule fois (clé primaire), sans pseudo. Aucun '
  'appareil exigé : le profil précède le premier appareil (clé étrangère des appareils).';

-- -----------------------------------------------------------------------------
-- 4. Appareils et session de la requête
-- -----------------------------------------------------------------------------

create table public.devices (
  id uuid not null default private.uuid_generate_v7(),
  user_id uuid not null,
  name text not null,
  platform public.device_platform not null,
  session_id uuid,
  push_token text,
  last_seen_at timestamptz not null default now(),
  verified_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint devices_pkey primary key (id),
  constraint devices_user_id_fkey foreign key (user_id)
    references public.profiles (user_id) on delete cascade,
  -- Pourquoi une clé étrangère vers auth.sessions : une déconnexion (ou
  -- l'expiration de la session) détache l'appareil automatiquement. Table de
  -- Supabase Auth (GoTrue, open source), identique en auto-hébergement.
  constraint devices_session_id_fkey foreign key (session_id)
    references auth.sessions (id) on delete set null,
  constraint devices_session_id_key unique (session_id),
  constraint devices_name_check check (
    char_length(name) between 1 and 64
    and name = btrim(name)
    and name !~ '[[:cntrl:]]'
  ),
  constraint devices_push_token_check check (push_token is null or char_length(push_token) between 1 and 4096),
  constraint devices_revoked_at_check check (revoked_at is null or revoked_at >= created_at),
  constraint devices_verified_at_check check (verified_at is null or verified_at >= created_at),
  constraint devices_revoked_at_session_id_check check (revoked_at is null or session_id is null),
  constraint devices_revoked_at_push_token_check check (revoked_at is null or push_token is null)
);

comment on table public.devices is
  'Appareils (navigateurs, applications) d''un compte. Chaque ligne est liée à vie à la session Supabase '
  'Auth qui l''a enregistrée : la session de la requête doit appartenir à un appareil actif ET vérifié '
  '(verified_at, preuve de possession des clés) pour lire ou écrire une donnée sensible '
  '(private.current_session_is_active_device). La révocation (revoked_at) '
  'supprime la session liée : déconnexion à distance. Une ligne révoquée est conservée pour l''historique '
  'et ne peut plus changer ; une ligne détachée (déconnexion) ne peut plus servir. Au plus 20 appareils '
  'actifs (liés à une session, non révoqués) et 10 nouveaux par 24 h glissantes par compte.';
comment on column public.devices.id is 'Identifiant UUID v7 de l''appareil.';
comment on column public.devices.user_id is 'Compte propriétaire (public.profiles.user_id).';
comment on column public.devices.name is
  'Nom lisible choisi ou proposé (ex. « Firefox sur ordinateur »), 1 à 64 caractères, sans caractère de contrôle.';
comment on column public.devices.platform is 'Plateforme de l''appareil.';
comment on column public.devices.session_id is
  'Session Supabase Auth de l''appareil (auth.sessions.id). Obligatoire à l''insertion et égale à la '
  'session de la requête (claim session_id du JWT) ; ensuite immuable : elle ne devient NULL que par la '
  'suppression de la session (déconnexion, ON DELETE SET NULL) ou la révocation. Une reconnexion '
  'enregistre un nouvel appareil.';
comment on column public.devices.push_token is
  'Jeton de notification push (Expo, étape 10), NULL tant qu''il n''est pas utilisé ; effacé à la '
  'révocation. Aucun client ne peut l''écrire à ce stade.';
comment on column public.devices.last_seen_at is
  'Dernière activité (UTC, heure du serveur : toute valeur envoyée est remplacée par now()).';
comment on column public.devices.verified_at is
  'Date (UTC, heure du serveur) à laquelle l''appareil a prouvé détenir la clé de signature active du '
  'compte (signature Ed25519 d''un défi serveur, vérifiée par l''action serveur avec packages/crypto). '
  'NULL tant que l''appareil n''est pas vérifié. Posée uniquement par public.mark_device_verified '
  '(service_role), une seule fois ; jamais modifiable par le client ni remise à NULL (trigger).';
comment on column public.devices.revoked_at is
  'Date de révocation (UTC, heure du serveur) ; NULL si actif. Définitive.';
comment on column public.devices.created_at is
  'Date d''ajout de l''appareil (UTC, heure du serveur, imposée à l''insertion). Sert la limite de 10 '
  'nouveaux appareils par 24 h.';
comment on column public.devices.updated_at is 'Date de dernière modification (UTC), maintenue par trigger.';

-- Requêtes servies : liste des appareils de l'utilisateur (écran « Mes
-- appareils », `where user_id = auth.uid()`), plafond d'appareils actifs
-- (`where user_id = $1 and revoked_at is null`), limite des nouveaux appareils
-- (`where user_id = $1 and created_at > now() - interval '24 hours'`) et
-- suppression en cascade depuis profiles (user_id en tête).
create index devices_user_id_created_at_idx on public.devices (user_id, created_at);

comment on index public.devices_user_id_created_at_idx is
  'Clé étrangère user_id (suppression en cascade, liste des appareils, plafond) et limite des nouveaux '
  'appareils sur 24 h (created_at).';
comment on constraint devices_session_id_key on public.devices is
  'Une session n''est liée qu''à un appareil ; l''index sert aussi le ON DELETE SET NULL depuis '
  'auth.sessions et private.current_session_is_active_device().';

-- Session de la requête, lue dans le JWT (claim session_id posé par GoTrue).
-- Pourquoi une fonction : la règle de lecture (format UUID strict, sinon NULL
-- plutôt qu'une erreur de conversion) est partagée par le trigger des
-- appareils et par private.current_session_is_active_device().
-- Aucun EXECUTE : elle n'est appelée que depuis des fonctions SECURITY
-- DEFINER (qui s'exécutent avec les droits de leur propriétaire). Les
-- politiques RLS, elles, comparent le texte du claim (sans fonction).
create function private.request_session_id()
returns uuid
language sql
stable
set search_path = ''
as $$
  select case
    when claim.session_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then claim.session_id::uuid
  end
  from (select (select auth.jwt()) ->> 'session_id' as session_id) as claim;
$$;

comment on function private.request_session_id() is
  'Session Supabase Auth de la requête (claim session_id du JWT), ou NULL si absente ou mal formée. '
  'Interne : appelée seulement par des fonctions SECURITY DEFINER (aucun EXECUTE).';

revoke all on function private.request_session_id() from public, anon, authenticated;

-- B1 : une session ne suffit pas, il faut une session liée à un appareil
-- actif et VÉRIFIÉ (N7) : un appareil n'est vérifié qu'après avoir prouvé
-- détenir la clé de signature active du compte (public.mark_device_verified).
-- Sans cette preuve, un mot de passe volé suffirait à enregistrer un appareil
-- puis à lire la sauvegarde et les données. Conséquences :
--   - un appareil révoqué perd l'accès immédiatement, même si son jeton
--     d'accès (JWT) n'a pas expiré : la session est supprimée à la
--     révocation, et cette fonction vérifie qu'elle existe encore ;
--   - une session ouverte mais jamais enregistrée comme appareil (par
--     exemple un mot de passe volé utilisé depuis un script) ne lit ni
--     n'écrit aucune donnée sensible tant qu'elle n'a pas créé d'appareil,
--     ce qui est journalisé (device_registered) et limité (10 par 24 h).
-- Pourquoi SECURITY DEFINER : authenticated n'a aucun droit sur auth.sessions,
-- et la lecture de public.devices ne doit pas repasser par sa propre RLS (qui
-- appelle cette fonction : récursion). Pourquoi STABLE : le résultat ne
-- change pas au cours d'une requête ; appelée en « (select …) » dans les
-- politiques, elle est évaluée une seule fois par requête.
-- not_after : fin de vie de la session posée par GoTrue. Limite connue (N4) :
-- en v2.198, not_after ne reflète que les sessions SSO ; la durée maximale
-- (timebox) et l'inactivité des sessions, que GoTrue évalue lui-même au
-- renouvellement, ne sont pas reproduites ici. L'accès est de toute façon
-- coupé à l'expiration du JWT (15 min) faute de renouvellement possible. À
-- revoir si Lueur active ces réglages (config.jsonc, auth.sessions).
create function private.current_session_is_active_device()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from auth.sessions as s
    join public.devices as d on d.session_id = s.id
    where s.id = private.request_session_id()
      and s.user_id = (select auth.uid())
      and d.user_id = s.user_id
      and d.revoked_at is null
      and d.verified_at is not null
      and (s.not_after is null or s.not_after > now())
  );
$$;

comment on function private.current_session_is_active_device() is
  'Vrai si la session de la requête (claim session_id) existe dans auth.sessions, appartient à '
  'auth.uid(), n''a pas dépassé sa fin de vie et est liée à un appareil non révoqué ET vérifié '
  '(verified_at) du même compte. Exigée par la RLS de toute donnée sensible : user_key_backups, devices '
  '(lecture, modification), écriture de user_keys, modification du profil, puis les tables de photos '
  '(étapes 5 et 6).';

-- EXECUTE nécessaire à authenticated : une politique RLS s'évalue avec les
-- droits de l'utilisateur. La fonction ne révèle que l'état de la propre
-- session de l'appelant.
revoke all on function private.current_session_is_active_device() from public, anon;
grant execute on function private.current_session_is_active_device() to authenticated;

-- Appareil de la session de la requête (vérifié ou non), dans l'instantané de
-- l'instruction en cours. Sert uniquement la politique de lecture des
-- appareils, pour qu'un appareil non vérifié puisse se révoquer lui-même
-- (voir devices_select_own). Pourquoi SECURITY DEFINER : lire auth.sessions,
-- et public.devices sans repasser par sa propre RLS (récursion).
create function private.request_device_id()
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select d.id
  from public.devices as d
  join auth.sessions as s on s.id = d.session_id
  where d.session_id = private.request_session_id()
    and d.user_id = (select auth.uid())
    and s.user_id = d.user_id;
$$;

comment on function private.request_device_id() is
  'Identifiant de l''appareil lié à la session de la requête (vérifié ou non, du compte de auth.uid()), '
  'ou NULL. Sert la politique devices_select_own (révocation de son propre appareil non vérifié).';

-- EXECUTE nécessaire à authenticated (politique RLS) ; ne révèle que
-- l'identifiant de l'appareil de l'appelant.
revoke all on function private.request_device_id() from public, anon;
grant execute on function private.request_device_id() to authenticated;

-- Authentification forte et récente de la requête, exigée pour révoquer un
-- AUTRE appareil que celui de la session courante (une session volée ne doit
-- pas pouvoir déconnecter les appareils légitimes de la victime) :
--   - toujours : la dernière authentification de PREMIER FACTEUR (plus récent
--     `timestamp` du claim `amr` parmi une liste fermée de méthodes, en
--     secondes Unix) doit dater de moins de 10 minutes ; sans amr exploitable,
--     refus. Pourquoi une liste fermée : une session volée peut enrôler son
--     propre facteur TOTP en aal1 et obtenir ainsi une entrée amr « totp »
--     toute fraîche ; seule une méthode qui prouve la connaissance du mot de
--     passe ou la possession de l'email (ou d'un compte d'identité) compte.
--     Méthodes émises par GoTrue v2.198 (relevées dans le binaire local) :
--       retenues : password, otp, magiclink, oauth, sso/saml ;
--       exclues  : totp, mfa/phone, mfa/webauthn (second facteur), recovery,
--                  invite, email/signup, email_change, token_refresh,
--                  anonymous, web3, oauth_provider/authorization_code, et
--                  toute méthode inconnue ;
--   - en plus, si le compte a un facteur MFA vérifié : la session doit être en
--     aal2 (code TOTP saisi). Pourquoi les deux (décision de Thibaut du
--     2026-11-29) : une session aal2 ancienne, volée, ne doit pas suffire.
-- Structure des claims vérifiée sur le GoTrue local (v2.198.0) :
--   "aal": "aal1" | "aal2", "amr": [{"method": "password", "timestamp": 1795924461}].
-- Hypothèse À CONFIRMER par un test e2e en 3b (seule la structure a été
-- vérifiée) : GoTrue recalcule amr à chaque renouvellement à partir de
-- auth.mfa_amr_claims (date de la dernière authentification par méthode), si
-- bien qu'un jeton renouvelé ne rajeunit pas l'authentification.
-- Pourquoi SECURITY INVOKER : elle n'est appelée que depuis le trigger
-- SECURITY DEFINER des appareils, qui a déjà les droits sur auth.mfa_factors ;
-- aucun EXECUTE n'est accordé.
create function private.request_is_recently_authenticated()
returns boolean
language sql
stable
set search_path = ''
as $$
  select
    -- Authentification de moins de 10 minutes, dans tous les cas.
    coalesce(
      (
        select pg_catalog.max(pg_catalog.to_timestamp((e ->> 'timestamp')::double precision))
        from pg_catalog.jsonb_array_elements(
          case
            when pg_catalog.jsonb_typeof((select auth.jwt()) -> 'amr') = 'array' then (select auth.jwt()) -> 'amr'
            else '[]'::jsonb
          end
        ) as e
        -- Seules les méthodes de premier facteur de la liste fermée, et les
        -- horodatages numériques plausibles (0 à l'an 5138) : toute autre
        -- forme est ignorée au lieu de lever une erreur.
        where pg_catalog.jsonb_typeof(e -> 'method') = 'string'
          and e ->> 'method' in ('password', 'otp', 'magiclink', 'oauth', 'sso/saml')
          and pg_catalog.jsonb_typeof(e -> 'timestamp') = 'number'
          and (e ->> 'timestamp')::numeric between 0 and 100000000000
      ) >= now() - interval '10 minutes',
      false
    )
    -- Et aal2 si le compte a un facteur MFA vérifié.
    and (
      not exists (
        select 1 from auth.mfa_factors as f
        where f.user_id = (select auth.uid()) and f.status = 'verified'
      )
      or coalesce((select auth.jwt()) ->> 'aal', '') = 'aal2'
    );
$$;

comment on function private.request_is_recently_authenticated() is
  'Vrai si la requête porte une authentification de premier facteur récente (moins de 10 minutes, claim '
  'amr, méthodes password, otp, magiclink, oauth ou sso/saml seulement) et, si le compte a un facteur '
  'MFA vérifié (auth.mfa_factors), forte (aal2). Interne : appelée par le trigger des appareils pour '
  'révoquer un autre appareil (aucun EXECUTE).';

revoke all on function private.request_is_recently_authenticated() from public, anon, authenticated;

-- Pourquoi SECURITY DEFINER : vérifier qu'une session existe et appartient au
-- propriétaire (auth.sessions), lire les facteurs MFA (auth.mfa_factors) et
-- verrouiller le profil, ce que l'utilisateur ne peut pas faire lui-même. Les
-- requêtes de comptage lisent toutes les lignes du compte, sans RLS.
-- S'applique à tous les rôles, propriétaire de la base compris, sauf la
-- vérification d'authentification récente, propre aux requêtes d'un
-- utilisateur (une tâche serveur sans JWT n'en a pas).
create function private.devices_apply_rules()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_request_user_id uuid := (select auth.uid());
  v_request_session_id uuid := private.request_session_id();
begin
  if tg_op = 'INSERT' then
    new.last_seen_at := now();
    new.created_at := now();
    new.revoked_at := null;
    -- N7 : un appareil naît non vérifié, quel que soit l'auteur.
    new.verified_at := null;

    -- B1 : un appareil naît lié à la session de la requête, qui doit exister
    -- et appartenir au même compte. Sans session dans le jeton, aucun
    -- appareil ne peut être créé.
    if new.session_id is null
      or new.session_id is distinct from v_request_session_id
      or not exists (
        select 1 from auth.sessions as s
        where s.id = new.session_id and s.user_id = new.user_id
      ) then
      raise exception 'un appareil ne peut être lié qu''à la session de la requête'
        using errcode = 'insufficient_privilege';
    end if;

    -- N4 : verrou sur le compte avant de compter, pour que deux insertions
    -- simultanées ne voient pas chacune 19 appareils et en créent 21.
    -- FOR NO KEY UPDATE : sérialise les insertions d'appareils du compte sans
    -- bloquer les vérifications de clés étrangères (FOR KEY SHARE) des autres
    -- tables qui référencent le profil.
    perform 1 from public.profiles as p where p.user_id = new.user_id for no key update;

    -- Plafond des appareils actifs : non révoqués ET liés à une session.
    -- Pourquoi exclure les appareils détachés : leur session est immuable,
    -- ils ne peuvent plus jamais servir. Les compter bloquerait l'utilisateur
    -- après 20 déconnexions : sans appareil actif, la RLS l'empêcherait aussi
    -- de révoquer les anciens (interblocage). La limite de 10 nouveaux
    -- appareils par 24 h borne, elle, le renouvellement.
    if (
      select count(*) from public.devices as d
      where d.user_id = new.user_id and d.revoked_at is null and d.session_id is not null
    ) >= 20 then
      raise exception 'nombre maximal d''appareils actifs atteint'
        using errcode = 'check_violation';
    end if;

    -- N4 : au plus 10 nouveaux appareils par 24 h glissantes, révoqués
    -- compris. Pourquoi : sans cette limite, révoquer puis recréer en boucle
    -- contournerait le plafond de 20 et remplirait le journal.
    if (
      select count(*) from public.devices as d
      where d.user_id = new.user_id and d.created_at > now() - interval '24 hours'
    ) >= 10 then
      raise exception 'trop de nouveaux appareils en 24 heures'
        using errcode = 'check_violation';
    end if;
    return new;
  end if;

  if old.revoked_at is not null then
    raise exception 'un appareil révoqué ne peut plus être modifié'
      using errcode = 'insufficient_privilege';
  end if;
  if new.user_id is distinct from old.user_id then
    raise exception 'un appareil ne change pas de propriétaire'
      using errcode = 'insufficient_privilege';
  end if;
  if new.last_seen_at is distinct from old.last_seen_at then
    new.last_seen_at := now();
  end if;

  -- N7 : verified_at ne passe de NULL à une date que par
  -- public.mark_device_verified, qui annonce l'appareil visé dans le
  -- paramètre de transaction lueur.verifying_device_id ; la date est celle du
  -- serveur. Ensuite, immuable (ni modifiée, ni remise à NULL), pour tous les
  -- rôles. Défense en profondeur : aucun client n'a de droit sur la colonne.
  if new.verified_at is distinct from old.verified_at then
    if old.verified_at is null
      and pg_catalog.current_setting('lueur.verifying_device_id', true) = old.id::text then
      -- C'est la mise à jour de mark_device_verified (verified_at seul) :
      -- les règles propres aux requêtes d'utilisateur ne s'appliquent pas,
      -- même si un JWT d'utilisateur accompagne l'appel de service_role.
      -- N1 : cette branche contourne les autres règles ; elle refuse donc
      -- toute modification d'une autre colonne que verified_at (et des
      -- horodatages techniques), au cas où le paramètre serait posé par un
      -- autre chemin que mark_device_verified.
      if (pg_catalog.to_jsonb(new) - array['verified_at', 'updated_at', 'last_seen_at'])
        is distinct from (pg_catalog.to_jsonb(old) - array['verified_at', 'updated_at', 'last_seen_at']) then
        raise exception 'la vérification d''un appareil ne se modifie pas'
          using errcode = 'insufficient_privilege';
      end if;
      new.verified_at := now();
      return new;
    else
      raise exception 'la vérification d''un appareil ne se modifie pas'
        using errcode = 'insufficient_privilege';
    end if;
  end if;

  if new.revoked_at is not null then
    -- Révoquer l'appareil de la session courante (se déconnecter) reste
    -- libre, qu'il soit vérifié ou non. Révoquer un autre appareil exige que
    -- l'appareil courant soit vérifié (N7) et une authentification de premier
    -- facteur récente (aal2 en plus si MFA). Message volontairement sans
    -- détail : il ne dit ni si le compte a la MFA, ni ce qui manque.
    if v_request_user_id is not null
      and old.session_id is distinct from v_request_session_id
      and not (private.current_session_is_active_device() and private.request_is_recently_authenticated()) then
      raise exception 'opération non autorisée'
        using errcode = 'insufficient_privilege';
    end if;
    -- Révocation : date du serveur, session détachée (supprimée par le
    -- trigger AFTER), jeton push effacé.
    new.revoked_at := now();
    new.session_id := null;
    new.push_token := null;
    return new;
  end if;

  if new.session_id is distinct from old.session_id then
    -- B1 : la session d'un appareil ne change jamais. Seul cas admis hors
    -- révocation : l'action ON DELETE SET NULL de la clé étrangère, quand
    -- GoTrue supprime la session (déconnexion, expiration, suppression du
    -- compte). On la reconnaît à ce que la session désignée n'existe plus :
    -- l'action de la clé étrangère s'exécute après la suppression, qui est
    -- donc visible ici. Un client, lui, ne peut pas supprimer une session
    -- (et n'a de toute façon plus de droit UPDATE sur la colonne).
    if new.session_id is null
      and not exists (select 1 from auth.sessions as s where s.id = old.session_id) then
      return new;
    end if;
    raise exception 'la session d''un appareil ne peut pas être modifiée'
      using errcode = 'insufficient_privilege';
  end if;

  -- N7 : hors révocation de son propre appareil (traitée plus haut), une
  -- requête d'utilisateur (renommage, signal d'activité) exige un appareil
  -- vérifié. Défense en profondeur : la RLS ne laisse une session non
  -- vérifiée viser que la ligne de son propre appareil.
  if v_request_user_id is not null and not private.current_session_is_active_device() then
    raise exception 'opération non autorisée'
      using errcode = 'insufficient_privilege';
  end if;
  return new;
end;
$$;

comment on function private.devices_apply_rules() is
  'Trigger BEFORE INSERT OR UPDATE de public.devices : heure du serveur pour created_at, last_seen_at et '
  'revoked_at ; à l''insertion, session obligatoire, égale à celle de la requête et appartenant au compte, '
  'appareil non vérifié, au plus 20 appareils actifs (liés à une session) et 10 nouveaux par 24 h (sous '
  'verrou du profil) ; ensuite, session immuable (sauf ON DELETE SET NULL et révocation), propriétaire '
  'immuable, verified_at posé seulement par public.mark_device_verified puis immuable, révocation '
  'définitive ; révoquer son propre appareil est libre, révoquer un autre appareil exige un appareil '
  'vérifié et une authentification de premier facteur récente ; toute autre modification par un '
  'utilisateur exige un appareil vérifié.';

revoke all on function private.devices_apply_rules() from public, anon, authenticated;

-- Pourquoi SECURITY DEFINER : supprimer une session de auth.sessions et écrire
-- dans le journal, ce que l'utilisateur ne peut pas faire lui-même.
-- Pourquoi AFTER : en BEFORE, le ON DELETE SET NULL de la clé étrangère
-- modifierait la ligne en cours de mise à jour (erreur Postgres).
create function private.devices_revoke_session()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.session_id is not null then
    -- user_id vérifié en plus de l'identifiant : défense en profondeur.
    delete from auth.sessions as s
    where s.id = old.session_id and s.user_id = old.user_id;
  end if;
  perform private.record_audit_event('device_revoked', (select auth.uid()), new.id);
  return null;
end;
$$;

comment on function private.devices_revoke_session() is
  'Trigger AFTER UPDATE de public.devices, à la révocation : supprime la session Supabase Auth liée '
  '(ses refresh tokens disparaissent en cascade : plus aucun renouvellement possible) et journalise '
  'device_revoked. Le jeton d''accès déjà émis reste valable jusqu''à son expiration, mais ne donne plus '
  'accès aux données sensibles (private.current_session_is_active_device).';

revoke all on function private.devices_revoke_session() from public, anon, authenticated;

create trigger apply_rules
  before insert or update on public.devices
  for each row execute function private.devices_apply_rules();

create trigger set_updated_at
  before update on public.devices
  for each row execute function private.set_updated_at();

create trigger revoke_session
  after update of revoked_at on public.devices
  for each row
  when (old.revoked_at is null and new.revoked_at is not null)
  execute function private.devices_revoke_session();

create trigger audit_insert
  after insert on public.devices
  for each row execute function private.audit_inserted_row('device_registered', 'id');

alter table public.devices enable row level security;

-- Pas de DELETE : un appareil se révoque (historique conservé).
-- session_id : écrit à l'insertion seulement (B1), aucun droit UPDATE.
-- push_token : aucun droit d'écriture avant l'étape qui l'utilisera.
grant select on table public.devices to authenticated;
grant insert (user_id, name, platform, session_id) on table public.devices to authenticated;
grant update (name, last_seen_at, revoked_at) on table public.devices to authenticated;

-- Lecture : appareils du compte, depuis un appareil vérifié. La seconde branche
-- (la ligne de l'appareil de la requête elle-même) sert le RETURNING de
-- l'insertion du premier appareil : la fonction, STABLE, ne voit pas encore
-- la ligne en cours d'insertion. Elle n'ouvre rien de plus : une ligne ne
-- porte la session de la requête que si cette session existe (clé étrangère)
-- et que l'appareil n'est pas révoqué (CHECK).
-- Comparaison en texte : la conversion du claim en uuid échouerait sur une
-- valeur mal formée, au lieu de simplement ne rien autoriser.
-- Troisième branche (id = private.request_device_id()) : la révocation de son
-- propre appareil par une session NON vérifiée. Pour un UPDATE avec WHERE,
-- Postgres exige que la nouvelle ligne satisfasse aussi la politique SELECT ;
-- or la révocation met session_id à NULL. La fonction, évaluée dans
-- l'instantané de l'instruction, voit encore l'ancienne version de la ligne
-- (session renseignée) ; dès l'instruction suivante, la ligne révoquée n'est
-- plus visible depuis cette session.
create policy devices_select_own on public.devices
  for select to authenticated
  using (
    user_id = (select auth.uid())
    and (
      session_id::text = (select (select auth.jwt()) ->> 'session_id')
      or id = (select private.request_device_id())
      or (select private.current_session_is_active_device())
    )
  );

-- Insertion : n'exige que la session de la requête (le trigger vérifie
-- qu'elle existe et appartient au compte). Exiger un appareil actif rendrait
-- impossible l'enregistrement du premier appareil.
create policy devices_insert_own on public.devices
  for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and session_id::text = (select (select auth.jwt()) ->> 'session_id')
  );

-- Modification : appareils du compte depuis un appareil vérifié, ou la ligne
-- de l'appareil de la session elle-même, pour qu'un appareil non vérifié
-- puisse toujours se révoquer (se déconnecter). Le trigger refuse à une
-- session non vérifiée toute autre modification que cette révocation.
create policy devices_update_own on public.devices
  for update to authenticated
  using (
    user_id = (select auth.uid())
    and revoked_at is null
    and (
      session_id::text = (select (select auth.jwt()) ->> 'session_id')
      or (select private.current_session_is_active_device())
    )
  )
  with check (user_id = (select auth.uid()));

comment on policy devices_select_own on public.devices is
  'Un utilisateur ne voit que ses propres appareils, révoqués compris, et seulement depuis un appareil '
  'actif et vérifié (ou la ligne de l''appareil de sa session, pour le RETURNING de l''enregistrement).';
comment on policy devices_insert_own on public.devices is
  'Un utilisateur n''ajoute un appareil qu''à son propre compte, lié à la session de la requête '
  '(existence, propriétaire et limites vérifiés par trigger).';
comment on policy devices_update_own on public.devices is
  'Un utilisateur ne modifie (renommer, signaler son activité, révoquer) que ses propres appareils non '
  'révoqués, depuis un appareil vérifié ; un appareil non vérifié ne peut que se révoquer lui-même '
  '(trigger). Révoquer un autre appareil exige une authentification de premier facteur récente '
  '(trigger).';

-- N7 : seul point d'écriture de devices.verified_at. L'action serveur de 3c
-- l'appelle après avoir vérifié, avec packages/crypto, la signature Ed25519
-- d'un défi serveur (aléatoire, à usage unique, lié au compte et à
-- l'appareil) par la clé de signature ACTIVE du compte. La base ne vérifie
-- pas la signature (aucune primitive cryptographique hors packages/crypto,
-- CLAUDE.md règle 2) : elle impose seulement qui peut marquer, quoi et quand.
-- Pourquoi dans public : l'action serveur (service_role) l'appelle par l'API ;
-- anon et authenticated n'ont aucun EXECUTE.
-- Pourquoi SECURITY DEFINER : service_role n'a aucun droit UPDATE sur
-- public.devices ni sur le journal.
-- Erreurs : 22023 argument NULL ; P0002 appareil introuvable (session
-- inconnue ou d'un autre compte, appareil révoqué ou détaché : même erreur).
-- Idempotente : un appareil déjà vérifié reste inchangé, sans nouvel événement.
create function public.mark_device_verified(p_user_id uuid, p_session_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_device record;
begin
  if p_user_id is null or p_session_id is null then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  -- N2 : verrou commun du compte, avant tout autre contrôle (comme la
  -- publication du premier jeu de clés et reset_abandoned_signup) : une
  -- vérification, une publication et une réinitialisation simultanées du même
  -- compte sont traitées l'une après l'autre.
  perform 1 from public.profiles as p where p.user_id = p_user_id for no key update;

  -- N3 : l'appareil est résolu en base à partir de la session (tirée par
  -- l'action serveur du JWT vérifié), jamais d'un identifiant fourni. Un
  -- appareil révoqué ou détaché n'a plus de session : introuvable.
  select d.id, d.verified_at into v_device
  from public.devices as d
  join auth.sessions as s on s.id = d.session_id
  where d.session_id = p_session_id
    and d.user_id = p_user_id
    and s.user_id = p_user_id
    and d.revoked_at is null
  for update of d;

  if not found then
    raise exception 'appareil introuvable' using errcode = 'no_data_found';
  end if;
  if v_device.verified_at is not null then
    return;
  end if;

  -- Annonce au trigger devices_apply_rules l'appareil dont la vérification
  -- est autorisée, le temps de la seule mise à jour.
  perform pg_catalog.set_config('lueur.verifying_device_id', v_device.id::text, true);
  update public.devices as d set verified_at = now() where d.id = v_device.id;
  perform pg_catalog.set_config('lueur.verifying_device_id', '', true);

  perform private.record_audit_event('device_verified', p_user_id, v_device.id);
end;
$$;

comment on function public.mark_device_verified(uuid, uuid) is
  'Marque comme vérifié l''appareil lié à la session p_session_id du compte (action serveur, '
  'service_role seulement), après vérification par l''action serveur de la signature d''un défi par la '
  'clé de signature active du compte. Appareil introuvable (session inconnue, d''un autre compte, '
  'appareil révoqué ou détaché) : P0002 ; idempotente ; journalise device_verified.';

revoke all on function public.mark_device_verified(uuid, uuid) from public, anon, authenticated;
grant execute on function public.mark_device_verified(uuid, uuid) to service_role;

-- N3 : modifier son profil (demande de fuseau) exige un appareil vérifié,
-- comme toute écriture sensible : le fuseau décide de l'heure d'ouverture
-- des cases. Créée ici car la fonction lit public.devices.
create policy profiles_update_own on public.profiles
  for update to authenticated
  using (user_id = (select auth.uid()) and (select private.current_session_is_active_device()))
  with check (user_id = (select auth.uid()));

comment on policy profiles_update_own on public.profiles is
  'Un utilisateur ne modifie que son propre profil (colonne timezone_pending seulement), depuis un '
  'appareil vérifié.';

-- -----------------------------------------------------------------------------
-- 5. Clés publiques et sauvegarde chiffrée
-- -----------------------------------------------------------------------------

-- Deux tables et non une : les clés publiques seront lisibles par les contacts
-- (étape 4) alors que la sauvegarde ne doit l'être que par son propriétaire.
-- La RLS filtre des lignes, pas des colonnes, et un GRANT par colonne vaut
-- pour toutes les lignes : une seule table obligerait à passer par une vue
-- SECURITY DEFINER (contournement de la RLS) ou une fonction dans private
-- (non exposée par l'API). Voir ADR 0008.
create table public.user_keys (
  id uuid not null default private.uuid_generate_v7(),
  user_id uuid not null,
  enc_public_key bytea not null,
  sign_public_key bytea not null,
  published_by_device_id uuid,
  created_at timestamptz not null default now(),
  superseded_at timestamptz,
  constraint user_keys_pkey primary key (id),
  constraint user_keys_user_id_fkey foreign key (user_id)
    references public.profiles (user_id) on delete cascade,
  -- Pourquoi ON DELETE NO ACTION : un appareil n'est jamais supprimé, sauf
  -- par la cascade de la suppression du compte, qui supprime aussi ses clés.
  -- NO ACTION n'est vérifié qu'en fin d'instruction, quand les deux cascades
  -- sont faites ; SET NULL serait refusé par le trigger d'immuabilité, et
  -- RESTRICT pourrait échouer selon l'ordre des cascades.
  constraint user_keys_published_by_device_id_fkey foreign key (published_by_device_id)
    references public.devices (id) on delete no action,
  constraint user_keys_enc_public_key_check check (octet_length(enc_public_key) = 32),
  constraint user_keys_sign_public_key_check check (octet_length(sign_public_key) = 32),
  -- Une clé publique n'appartient qu'à un compte, et n'est jamais réutilisée
  -- après rotation : un compte ne peut pas se faire passer pour un autre en
  -- recopiant ses clés.
  constraint user_keys_enc_public_key_key unique (enc_public_key),
  constraint user_keys_sign_public_key_key unique (sign_public_key),
  constraint user_keys_superseded_at_check check (superseded_at is null or superseded_at >= created_at)
);

comment on table public.user_keys is
  'Jeux de clés publiques d''un compte (X25519 pour le chiffrement, Ed25519 pour la signature). Un seul '
  'jeu actif par compte (superseded_at NULL) ; les jeux remplacés sont conservés, car les signatures '
  'déjà émises restent vérifiables avec eux. Immuable : aucune modification hormis la mise à la '
  'retraite, une seule fois (trigger). Publication depuis un appareil vérifié, sauf le premier jeu '
  'publié pendant l''amorçage de l''inscription (private.current_session_may_bootstrap_keys). Rotation : fonction '
  'dédiée et journalisée, à venir.';
comment on column public.user_keys.id is 'Identifiant UUID v7 du jeu de clés.';
comment on column public.user_keys.user_id is 'Compte propriétaire (public.profiles.user_id).';
comment on column public.user_keys.enc_public_key is 'Clé publique X25519 (32 octets), pour crypto_box_seal.';
comment on column public.user_keys.sign_public_key is 'Clé publique Ed25519 (32 octets), pour vérifier les signatures.';
comment on column public.user_keys.published_by_device_id is
  'Appareil qui a publié ce jeu (public.devices.id), déduit par trigger de la session de la requête ; '
  'NULL si publié hors requête d''utilisateur. Immuable. Sert l''amorçage : seul l''appareil publieur du '
  'premier jeu peut en déposer la sauvegarde.';
comment on column public.user_keys.created_at is
  'Date de publication (UTC, heure du serveur, imposée à l''insertion). Pas de colonne updated_at : seule '
  'superseded_at peut changer, une fois.';
comment on column public.user_keys.superseded_at is
  'Date de remplacement par un nouveau jeu (UTC) ; NULL pour le jeu actif. Aucun client ne peut la '
  'modifier (pas de GRANT) : la rotation passera par une fonction journalisée.';

-- Requête servie : « jeu de clés actif de l'utilisateur X » (chiffrement pour
-- un destinataire, vérification) ; garantit aussi un seul jeu actif par compte.
create unique index user_keys_user_id_active_key on public.user_keys (user_id)
  where superseded_at is null;

comment on index public.user_keys_user_id_active_key is
  'Un seul jeu de clés actif par compte ; sert la recherche du jeu actif d''un utilisateur.';

-- Requête servie : suppression en cascade depuis profiles et historique des
-- jeux d'un compte (l'index partiel ne couvre pas les jeux remplacés).
create index user_keys_user_id_idx on public.user_keys (user_id);

comment on index public.user_keys_user_id_idx is
  'Clé étrangère user_id : suppression en cascade et historique des jeux d''un compte.';

-- Requête servie : vérification de la clé étrangère published_by_device_id à
-- la suppression d'un appareil (cascade de la suppression du compte).
create index user_keys_published_by_device_id_idx on public.user_keys (published_by_device_id);

comment on index public.user_keys_published_by_device_id_idx is
  'Clé étrangère published_by_device_id : vérification à la suppression d''un appareil.';

-- Appareil publieur et date de publication imposés : ni le client (aucun
-- droit sur les colonnes) ni le propriétaire ne les choisissent.
-- N2 : verrou commun du compte (FOR NO KEY UPDATE sur son profil), avant tout
-- autre contrôle, comme mark_device_verified et reset_abandoned_signup. La
-- politique RLS d'insertion évalue l'amorçage avec l'instantané pris au
-- début de l'instruction, donc avant d'avoir attendu ce verrou : le trigger
-- revérifie l'amorçage APRÈS le verrou (nouvel instantané en READ
-- COMMITTED), pour qu'une vérification ou une réinitialisation validée
-- pendant l'attente soit prise en compte.
-- Pourquoi SECURITY DEFINER : lire auth.sessions et verrouiller le profil.
create function private.user_keys_set_publisher()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform 1 from public.profiles as p where p.user_id = new.user_id for no key update;

  -- Requête d'utilisateur sans appareil vérifié : seul l'amorçage du premier
  -- jeu est admis, revérifié ici sous verrou.
  if (select auth.uid()) is not null
    and not private.current_session_is_active_device()
    and not private.current_session_may_bootstrap_keys(0) then
    raise exception 'publication de clés refusée' using errcode = 'insufficient_privilege';
  end if;

  new.published_by_device_id := private.request_device_id();
  new.created_at := now();
  return new;
end;
$$;

comment on function private.user_keys_set_publisher() is
  'Trigger BEFORE INSERT de public.user_keys : verrou du compte, revérification de l''amorçage sous '
  'verrou pour une requête d''utilisateur sans appareil vérifié, published_by_device_id = appareil de la '
  'session de la requête (NULL hors requête d''utilisateur), created_at = now().';

revoke all on function private.user_keys_set_publisher() from public, anon, authenticated;

create trigger set_publisher
  before insert on public.user_keys
  for each row execute function private.user_keys_set_publisher();

create function private.user_keys_prevent_changes()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.id is distinct from old.id
    or new.user_id is distinct from old.user_id
    or new.enc_public_key is distinct from old.enc_public_key
    or new.sign_public_key is distinct from old.sign_public_key
    or new.created_at is distinct from old.created_at
    or new.published_by_device_id is distinct from old.published_by_device_id
    or old.superseded_at is not null
    or new.superseded_at is null then
    raise exception 'public.user_keys est immuable : seule la mise à la retraite d''un jeu actif est permise'
      using errcode = 'insufficient_privilege';
  end if;
  return new;
end;
$$;

comment on function private.user_keys_prevent_changes() is
  'Trigger BEFORE UPDATE de public.user_keys : refuse toute modification, sauf le passage de '
  'superseded_at de NULL à une date. S''applique à tous les rôles, propriétaire compris : une clé '
  'publique ne peut pas être substituée en silence.';

revoke all on function private.user_keys_prevent_changes() from public, anon, authenticated;

create trigger prevent_changes
  before update on public.user_keys
  for each row execute function private.user_keys_prevent_changes();

create trigger audit_insert
  after insert on public.user_keys
  for each row execute function private.audit_inserted_row('user_keys_published', 'id');

alter table public.user_keys enable row level security;

-- Pas d'UPDATE ni de DELETE pour authenticated : publication une seule fois.
grant select on table public.user_keys to authenticated;
grant insert (user_id, enc_public_key, sign_public_key) on table public.user_keys to authenticated;

create policy user_keys_select_own on public.user_keys
  for select to authenticated
  using (user_id = (select auth.uid()));

comment on policy user_keys_select_own on public.user_keys is
  'Un utilisateur lit ses propres jeux de clés. La lecture des clés publiques des contacts sera ajoutée '
  'à l''étape 4 (nouvelle politique, additive).';

create table public.user_key_backups (
  user_key_id uuid not null,
  encrypted_private_key_backup bytea not null,
  kdf_params public.argon2id_kdf_params not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint user_key_backups_pkey primary key (user_key_id),
  constraint user_key_backups_user_key_id_fkey foreign key (user_key_id)
    references public.user_keys (id) on delete cascade,
  -- Format v1 (ADR 0007) : version (1 octet, valeur 1), nonce (24), clés
  -- chiffrées (128), étiquette (16). CASE : get_byte échouerait sur une valeur vide.
  constraint user_key_backups_encrypted_private_key_backup_check check (
    case
      when octet_length(encrypted_private_key_backup) = 169 then get_byte(encrypted_private_key_backup, 0) = 1
      else false
    end
  )
);

comment on table public.user_key_backups is
  'Sauvegarde chiffrée des clés privées d''un jeu de clés (1-1 avec user_keys), déchiffrable seulement '
  'avec la phrase de récupération, jamais connue du serveur. Lisible et écrite par son seul '
  'propriétaire, depuis un appareil vérifié. Table séparée de user_keys pour que les contacts puissent '
  'lire les clés publiques sans jamais lire la sauvegarde (ADR 0008).';
comment on column public.user_key_backups.user_key_id is
  'Jeu de clés sauvegardé (public.user_keys.id), clé primaire. Le propriétaire se déduit du jeu de clés '
  '(pas de user_id recopié : 3NF).';
comment on column public.user_key_backups.encrypted_private_key_backup is
  'Enveloppe chiffrée v1 (169 octets) : version, nonce XChaCha20-Poly1305, clés privées chiffrées, '
  'étiquette. Données associées liées au compte (lueur/key-backup/v1|<userId>).';
comment on column public.user_key_backups.kdf_params is
  'Paramètres Argon2id nécessaires pour redériver la clé de la sauvegarde (sel en hexadécimal).';
comment on column public.user_key_backups.created_at is 'Date de création (UTC).';
comment on column public.user_key_backups.updated_at is
  'Date de dernière modification (UTC), maintenue par trigger. Prépare le changement de phrase '
  '(rechiffrement), non ouvert aux clients à ce stade.';

-- Amorçage à l'inscription (N7). Un appareil se vérifie en signant un défi
-- avec la clé de signature active du compte : à l'inscription, cette clé
-- n'existe pas encore. Le premier jeu de clés et sa sauvegarde doivent donc
-- pouvoir être publiés depuis un appareil enregistré mais non vérifié ; le
-- serveur vérifie ensuite le défi signé avec ces nouvelles clés et marque
-- l'appareil (ordre : profil, appareil, clés, sauvegarde, défi signé,
-- mark_device_verified).
-- La fenêtre est fermée dès que le compte a un appareil vérifié (même révoqué
-- depuis), plus d'un jeu de clés ou une sauvegarde : ensuite, tout exige un
-- appareil vérifié. Elle est aussi bornée (décisions du 2026-11-29) :
--   - dans le temps, deux fois : pendant l'heure qui suit l'ouverture de la
--     fenêtre du COMPTE (profiles.key_bootstrap_opened_at, ancrée sur la
--     confirmation de l'email), ET pendant l'heure qui suit l'enregistrement
--     de l'appareil de la session (devices.created_at). Pourquoi la fenêtre du
--     compte : une borne par appareil seule ne fermait rien, un appareil neuf
--     rouvrant la fenêtre d'un compte ancien resté sans clés. Au-delà,
--     l'inscription abandonnée se répare par public.reset_abandoned_signup ;
--   - à une session, après une réinitialisation : seule la session qui a
--     fourni la preuve par email (profiles.key_bootstrap_session_id) peut
--     amorcer ; NULL à la création, toute session du compte le peut ;
--   - à un appareil : seul l'appareil qui a publié le premier jeu
--     (user_keys.published_by_device_id) peut en déposer la sauvegarde, ce qui
--     empêche une autre session non vérifiée de la « squatter ».
-- Course entre deux sessions non vérifiées publiant chacune un « premier »
-- jeu : l'index unique user_keys_user_id_active_key n'admet qu'un jeu actif
-- par compte ; la seconde insertion attend la première, puis échoue (23505).
-- Risque résiduel, documenté dans l'ADR 0008 : un tiers qui détient le mot de
-- passe pendant l'inscription pourrait publier son propre premier jeu avant
-- le titulaire, qui le constaterait (échec de sa propre publication).
-- Pourquoi SECURITY DEFINER : lire auth.sessions, et les appareils et
-- sauvegardes du compte au-delà de ce que la RLS laisse voir à une session
-- non vérifiée.
create function private.current_session_may_bootstrap_keys(p_max_key_sets integer)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  with current_device as (
    -- Appareil de la session de la requête : non révoqué, enregistré il y a
    -- moins d'une heure.
    select d.id
    from auth.sessions as s
    join public.devices as d on d.session_id = s.id
    where s.id = private.request_session_id()
      and s.user_id = (select auth.uid())
      and d.user_id = s.user_id
      and d.revoked_at is null
      and d.created_at > now() - interval '1 hour'
      -- Fenêtre d'amorçage du COMPTE (décision du 2026-11-29) : un appareil
      -- neuf sur un compte ancien sans clés ne rouvre rien.
      and exists (
        select 1 from public.profiles as p
        where p.user_id = d.user_id and now() < p.key_bootstrap_opened_at + interval '1 hour'
          -- Après une réinitialisation, seule la session qui a prouvé l'email.
          and (p.key_bootstrap_session_id is null or p.key_bootstrap_session_id = s.id)
      )
      and (s.not_after is null or s.not_after > now())
  )
  select exists (select 1 from current_device)
    -- Aucun appareil vérifié, même révoqué depuis.
    and not exists (
      select 1 from public.devices as d
      where d.user_id = (select auth.uid()) and d.verified_at is not null
    )
    and (select count(*) from public.user_keys as k where k.user_id = (select auth.uid())) <= p_max_key_sets
    -- Pour la sauvegarde : le jeu existant a été publié par cet appareil.
    and not exists (
      select 1 from public.user_keys as k
      where k.user_id = (select auth.uid())
        and k.published_by_device_id is distinct from (select id from current_device)
    )
    and not exists (
      select 1 from public.user_key_backups as b
      join public.user_keys as k on k.id = b.user_key_id
      where k.user_id = (select auth.uid())
    );
$$;

comment on function private.current_session_may_bootstrap_keys(integer) is
  'Amorçage de l''inscription : vrai si la session de la requête est liée à un appareil non révoqué '
  '(vérifié ou non) du compte, enregistré il y a moins d''une heure, si la fenêtre du compte est '
  'ouverte (now() < profiles.key_bootstrap_opened_at + 1 h, ancrée sur la confirmation de l''email '
  'ou rouverte par reset_abandoned_signup), si la session est celle réservée par '
  'profiles.key_bootstrap_session_id quand elle est renseignée, si le compte n''a encore aucun '
  'appareil vérifié (même révoqué), au plus p_max_key_sets jeux de clés (0 pour publier le premier '
  'jeu, 1 pour sa sauvegarde), tous publiés par cet appareil, et aucune sauvegarde.';

-- EXECUTE nécessaire à authenticated : appelée par les politiques RLS de
-- user_keys et user_key_backups.
revoke all on function private.current_session_may_bootstrap_keys(integer) from public, anon;
grant execute on function private.current_session_may_bootstrap_keys(integer) to authenticated;

-- Ordre réel de l'inscription (3c) : profil, appareil (lié à la session),
-- clés et sauvegarde (amorçage, appareil encore non vérifié), défi signé,
-- puis public.mark_device_verified. Ensuite, toute nouvelle publication exige
-- un appareil vérifié. Créée ici car elle appelle
-- private.current_session_may_bootstrap_keys(integer), qui lit user_key_backups.
-- Lecture des clés publiques laissée sans condition d'appareil : elles ne sont
-- pas secrètes et seront lues par les contacts.
create policy user_keys_insert_own on public.user_keys
  for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and (
      (select private.current_session_is_active_device())
      -- Amorçage : premier jeu de clés seulement, le compte n'en a aucun.
      -- Le comptage est dans la fonction (SECURITY DEFINER) : une sous-requête
      -- sur user_keys dans sa propre politique serait une récursion RLS.
      or (select private.current_session_may_bootstrap_keys(0))
    )
  );

comment on policy user_keys_insert_own on public.user_keys is
  'Un utilisateur publie ses propres clés depuis un appareil vérifié ; à l''inscription, le premier jeu '
  'depuis un appareil enregistré non vérifié (amorçage). Un seul jeu actif (index unique partiel).';

create trigger set_updated_at
  before update on public.user_key_backups
  for each row execute function private.set_updated_at();

create trigger audit_insert
  after insert on public.user_key_backups
  for each row execute function private.audit_inserted_row('key_backup_stored', 'user_key_id');

alter table public.user_key_backups enable row level security;

-- Pas d'UPDATE ni de DELETE pour authenticated : un attaquant disposant d'une
-- session ne peut pas écraser la sauvegarde pour priver le compte de sa
-- récupération. Le changement de phrase passera par une fonction journalisée.
grant select on table public.user_key_backups to authenticated;
grant insert (user_key_id, encrypted_private_key_backup, kdf_params) on table public.user_key_backups to authenticated;

-- Lecture depuis un appareil VÉRIFIÉ seulement (N7). Conséquence pour l'ajout
-- d'un appareil (3c) : l'appareil nouveau, non vérifié, ne lit pas la
-- sauvegarde par l'API ; c'est l'action serveur (service_role) qui la lui
-- remet par public.deliver_key_backup (voie A, décision du 2026-11-29, ADR
-- 0008), après ses propres contrôles (limitation de débit, notification) ;
-- puis il la déchiffre avec la phrase, signe le défi, et l'action serveur
-- appelle public.mark_device_verified.
create policy user_key_backups_select_own on public.user_key_backups
  for select to authenticated
  using (
    exists (
      select 1 from public.user_keys as k
      where k.id = user_key_backups.user_key_id
        and k.user_id = (select auth.uid())
    )
    and (select private.current_session_is_active_device())
  );

create policy user_key_backups_insert_own on public.user_key_backups
  for insert to authenticated
  with check (
    exists (
      select 1 from public.user_keys as k
      where k.id = user_key_backups.user_key_id
        and k.user_id = (select auth.uid())
        and k.superseded_at is null
    )
    and (
      (select private.current_session_is_active_device())
      -- Amorçage : sauvegarde du premier (et seul) jeu de clés, avant la
      -- vérification de l'appareil.
      or (select private.current_session_may_bootstrap_keys(1))
    )
  );

comment on policy user_key_backups_select_own on public.user_key_backups is
  'Un utilisateur ne lit que les sauvegardes de ses propres jeux de clés, depuis un appareil vérifié.';
comment on policy user_key_backups_insert_own on public.user_key_backups is
  'Un utilisateur ne sauvegarde que son jeu de clés actif, une seule fois (clé primaire), depuis un '
  'appareil vérifié ; à l''inscription, la sauvegarde du premier jeu depuis un appareil enregistré non '
  'vérifié (amorçage).';

-- -----------------------------------------------------------------------------
-- 6. Tentatives d'authentification (verrouillage progressif, limitation de débit)
-- -----------------------------------------------------------------------------

create type private.auth_attempt_action as enum (
  'sign_in',
  'sign_up',
  'password_reset',
  'magic_link',
  'mfa_verify',
  'pseudo_change',
  'key_backup_delivery'
);

comment on type private.auth_attempt_action is
  'Opération limitée : connexion, inscription, réinitialisation du mot de passe, lien magique, '
  'vérification d''un code MFA, choix ou changement de pseudo, remise de la sauvegarde à un appareil.';

create type private.auth_attempt_subject as enum ('identifier', 'ip');

comment on type private.auth_attempt_subject is
  'Nature du sujet compté : identifier (email normalisé, ou identifiant du compte pour la MFA et le '
  'pseudo, et la remise de la sauvegarde) ou ip.';

create table private.auth_attempts (
  action private.auth_attempt_action not null,
  subject_kind private.auth_attempt_subject not null,
  subject_hash bytea not null,
  attempt_count integer not null default 0,
  window_started_at timestamptz not null default now(),
  lockout_count integer not null default 0,
  locked_until timestamptz,
  last_attempt_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint auth_attempts_pkey primary key (action, subject_kind, subject_hash),
  constraint auth_attempts_subject_hash_check check (octet_length(subject_hash) = 32),
  constraint auth_attempts_attempt_count_check check (attempt_count >= 0),
  constraint auth_attempts_lockout_count_check check (lockout_count >= 0)
);

comment on table private.auth_attempts is
  'Compteurs de tentatives d''authentification, un par (opération, nature, sujet haché). Jamais exposé : '
  'aucun droit pour anon, authenticated ni service_role, accès par les fonctions private.*auth_attempt* '
  'uniquement. Le sujet est haché avant d''arriver en base, et compté qu''un compte existe ou non (aucune '
  'énumération). Oublié 24 h après la dernière tentative ET la fin du dernier verrouillage, puis purgé '
  'par private.purge_auth_attempts.';
comment on column private.auth_attempts.action is 'Opération limitée.';
comment on column private.auth_attempts.subject_kind is 'Nature du sujet : identifiant ou adresse IP.';
comment on column private.auth_attempts.subject_hash is
  'Empreinte du sujet (32 octets) : BLAKE2b-256 à clé secrète du serveur applicatif (via '
  'packages/crypto), calculée sur l''email normalisé ou l''adresse IP ; pour pseudo_change et '
  'key_backup_delivery par identifiant, SHA-256 de l''identifiant du compte calculé en base (un UUID de '
  'compte n''est pas une donnée à protéger d''une recherche exhaustive). Jamais la valeur en clair.';
comment on column private.auth_attempts.attempt_count is 'Tentatives comptées dans la fenêtre en cours.';
comment on column private.auth_attempts.window_started_at is 'Début de la fenêtre de comptage en cours (UTC).';
comment on column private.auth_attempts.lockout_count is
  'Verrouillages déjà subis : chacun double la durée du suivant (verrouillage progressif). Remis à zéro '
  'quand greatest(last_attempt_at, locked_until) date de 24 h ou plus.';
comment on column private.auth_attempts.locked_until is 'Fin du verrouillage en cours (UTC) ; NULL ou passé si aucun.';
comment on column private.auth_attempts.last_attempt_at is 'Dernière tentative comptée (UTC).';
comment on column private.auth_attempts.created_at is 'Date de création du compteur (UTC).';
comment on column private.auth_attempts.updated_at is 'Date de dernière modification (UTC), maintenue par trigger.';

-- Requête servie : purge `where greatest(last_attempt_at, locked_until) <= now() - interval '24 hours'`
-- (private.purge_auth_attempts). greatest ignore les NULL : un compteur jamais
-- verrouillé est daté par sa dernière tentative. La clé primaire sert les
-- lectures et écritures par sujet.
create index auth_attempts_forget_at_idx on private.auth_attempts ((greatest(last_attempt_at, locked_until)));

comment on index private.auth_attempts_forget_at_idx is
  'Sert la purge des compteurs oubliables (private.purge_auth_attempts) : dernière tentative et fin du '
  'dernier verrouillage passées depuis 24 h.';

create trigger set_updated_at
  before update on private.auth_attempts
  for each row execute function private.set_updated_at();

alter table private.auth_attempts enable row level security;
revoke all on table private.auth_attempts from public, anon, authenticated, service_role;

-- Politique de limitation, à un seul endroit (valeurs fixées à l'étape 3a, ADR 0008 ;
-- ajustables par une migration après observation de la bêta).
--   max_attempts  : tentatives permises dans une fenêtre avant verrouillage ;
--   window_length : durée de la fenêtre de comptage ;
--   base_lockout  : durée du premier verrouillage, doublée à chaque suivant ;
--   max_lockout   : plafond d'un verrouillage.
-- Pourquoi en base : la règle est testée en pgTAP et ne dépend pas du client.
-- password_reset plafonné à 1 h (N2) : un tiers qui connaît l'email peut
-- verrouiller la réinitialisation du compte, au plus 1 h ; l'exemption par
-- cookie d'appareil viendra en 3b. magic_link par identifiant : même plafond
-- de 1 h, pour la même raison (un tiers retarde la connexion par lien d'au plus
-- 1 h) ; par IP, le plafond de 24 h ne pénalise que l'IP fautive.
-- pseudo_change : la 5e tentative est permise et déclenche le verrou de 24 h,
-- d'où 5 changements par 24 h et par compte ; 20 par IP pour l'action serveur.
-- key_backup_delivery : même forme, 5 remises de la sauvegarde par 24 h et
-- par compte (public.deliver_key_backup), 20 par IP pour l'action serveur.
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
      ('key_backup_delivery', 'ip', 20, interval '24 hours', interval '24 hours', interval '24 hours')
  ) as p (action, subject_kind, max_attempts, window_length, base_lockout, max_lockout)
  where p.action = p_action and p.subject_kind = p_subject_kind;
$$;

comment on function private.auth_attempt_policy(private.auth_attempt_action, private.auth_attempt_subject) is
  'Règle de limitation d''une opération pour une nature de sujet : tentatives par fenêtre, durée de la '
  'fenêtre, premier verrouillage (doublé à chaque récidive) et plafond. Interne (aucun EXECUTE).';

revoke all on function private.auth_attempt_policy(private.auth_attempt_action, private.auth_attempt_subject) from public, anon, authenticated;

-- Seuil d'oubli d'un compteur, à un seul endroit : 24 h après la dernière
-- tentative ET après la fin du dernier verrouillage. Pourquoi les deux : avec
-- la seule dernière tentative, un verrouillage de 24 h (plafond de sign_up)
-- se terminerait juste au moment de l'oubli, et la récidive suivante
-- repartirait d'1 h au lieu de rester à 24 h (le plafond serait neutralisé).
create function private.auth_attempt_is_forgotten(
  p_last_attempt_at timestamptz,
  p_locked_until timestamptz
)
returns boolean
language sql
stable
parallel safe
set search_path = ''
as $$
  select greatest(p_last_attempt_at, p_locked_until) <= now() - interval '24 hours';
$$;

comment on function private.auth_attempt_is_forgotten(timestamptz, timestamptz) is
  'Vrai si un compteur peut être oublié (remis à zéro ou purgé) : greatest(dernière tentative, fin du '
  'verrouillage) date de 24 h ou plus (heure du serveur). Interne (aucun EXECUTE).';

revoke all on function private.auth_attempt_is_forgotten(timestamptz, timestamptz) from public, anon, authenticated;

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

-- Le prédicat est celui de private.auth_attempt_is_forgotten, écrit en clair
-- pour que l'index d'expression auth_attempts_forget_at_idx serve.
create function private.purge_auth_attempts()
returns bigint
language sql
volatile
security definer
set search_path = ''
as $$
  with purged as (
    delete from private.auth_attempts as a
    where greatest(a.last_attempt_at, a.locked_until) <= now() - interval '24 hours'
    returning 1
  )
  select count(*) from purged;
$$;

comment on function private.purge_auth_attempts() is
  'Supprime les compteurs oubliables (dernière tentative et fin du dernier verrouillage datant de 24 h ou '
  'plus) et renvoie leur nombre (minimisation des données). Idempotente ; destinée à une tâche '
  'planifiée (service_role).';

revoke all on function private.purge_auth_attempts() from public, anon, authenticated;
grant execute on function private.purge_auth_attempts() to service_role;

-- -----------------------------------------------------------------------------
-- 7. Pseudo : choix et changement par action serveur, gel de l'ancien pseudo
-- -----------------------------------------------------------------------------

-- Durée du gel d'un pseudo libéré, à un seul endroit.
create function private.pseudo_freeze_duration()
returns interval
language sql
immutable
parallel safe
set search_path = ''
as $$
  select interval '30 days';
$$;

comment on function private.pseudo_freeze_duration() is
  'Durée pendant laquelle un pseudo libéré reste réservé à son ancien titulaire (30 jours). Interne '
  '(aucun EXECUTE).';

revoke all on function private.pseudo_freeze_duration() from public, anon, authenticated;

-- Pourquoi un gel : le pseudo sert à inviter un proche (étape 4). Sans gel,
-- un tiers pourrait reprendre aussitôt le pseudo qu'un compte vient de
-- quitter (ou d'un compte supprimé) et recevoir les invitations destinées à
-- son ancien titulaire.
create table private.released_pseudos (
  pseudo public.pseudo not null,
  released_by uuid not null,
  released_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint released_pseudos_pkey primary key (pseudo)
);

comment on table private.released_pseudos is
  'Pseudos libérés (changement de pseudo ou suppression du compte), réservés à leur ancien titulaire '
  'pendant private.pseudo_freeze_duration() à compter de released_at. Jamais exposé : aucun droit pour '
  'les rôles de l''API, accès par public.set_pseudo et private.purge_released_pseudos uniquement. Une '
  'ligne échue n''a plus d''effet et peut être purgée.';
comment on column private.released_pseudos.pseudo is 'Pseudo libéré (clé primaire : une réservation par pseudo).';
comment on column private.released_pseudos.released_by is
  'Ancien titulaire (auth.users.id), seul à pouvoir reprendre le pseudo pendant le gel. Sans clé '
  'étrangère : la réservation survit à la suppression du compte (le pseudo d''un compte supprimé reste '
  'gelé, et n''est donc repris par personne pendant 30 jours).';
comment on column private.released_pseudos.released_at is
  'Début du gel (UTC, heure du serveur). Remis à now() si le même pseudo est de nouveau libéré.';
comment on column private.released_pseudos.created_at is 'Date de création de la réservation (UTC).';
comment on column private.released_pseudos.updated_at is 'Date de dernière modification (UTC), maintenue par trigger.';

-- Requête servie : purge `where released_at <= now() - private.pseudo_freeze_duration()`.
-- La clé primaire sert la recherche par pseudo (public.set_pseudo).
create index released_pseudos_released_at_idx on private.released_pseudos (released_at);

comment on index private.released_pseudos_released_at_idx is
  'Sert la purge des réservations échues (private.purge_released_pseudos).';

create trigger set_updated_at
  before update on private.released_pseudos
  for each row execute function private.set_updated_at();

alter table private.released_pseudos enable row level security;
revoke all on table private.released_pseudos from public, anon, authenticated, service_role;

-- N1 : verrous consultatifs de transaction sur des pseudos, pris dans un
-- ordre fixe (tri) pour qu'aucune paire de transactions ne s'interbloque.
-- La course corrigée : B vérifie que « alice » n'est pas gelé pendant que A,
-- dans une transaction encore ouverte, quitte « alice » (et le gèle) ; la
-- contrainte d'unicité fait attendre B jusqu'au COMMIT de A, puis le laisse
-- passer : B obtiendrait « alice » malgré le gel. Avec le verrou, B attend A
-- AVANT ses contrôles, et voit ensuite le gel (lecture validée suivante).
-- Pourquoi une boucle : l'ordre d'évaluation d'une fonction dans une requête
-- triée n'est pas garanti ; une boucle sur la liste triée l'est.
-- SECURITY INVOKER, aucun EXECUTE : appelée seulement par public.set_pseudo et
-- private.profiles_release_pseudo (SECURITY DEFINER).
create function private.lock_pseudos(p_pseudos text[])
returns void
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_pseudo text;
begin
  for v_pseudo in
    select distinct x.pseudo from pg_catalog.unnest(p_pseudos) as x (pseudo)
    where x.pseudo is not null
    order by x.pseudo
  loop
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_pseudo, 0));
  end loop;
end;
$$;

comment on function private.lock_pseudos(text[]) is
  'Prend, dans l''ordre trié, un verrou consultatif de transaction par pseudo '
  '(pg_advisory_xact_lock(hashtextextended(pseudo, 0))) : sérialise le gel et la reprise d''un même '
  'pseudo. Interne (aucun EXECUTE).';

revoke all on function private.lock_pseudos(text[]) from public, anon, authenticated;

-- Pourquoi SECURITY DEFINER : écrire dans private.released_pseudos, où aucun
-- rôle de l'API n'a de droit. Déclenché par la suppression d'un profil
-- (suppression du compte, en cascade depuis auth.users).
create function private.profiles_release_pseudo()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.pseudo is not null then
    -- N1 : même verrou que public.set_pseudo, avant d'écrire le gel.
    perform private.lock_pseudos(array[old.pseudo::text]);
    insert into private.released_pseudos (pseudo, released_by, released_at)
    values (old.pseudo, old.user_id, now())
    on conflict (pseudo) do update
      set released_by = excluded.released_by, released_at = excluded.released_at;
  end if;
  return null;
end;
$$;

comment on function private.profiles_release_pseudo() is
  'Trigger AFTER DELETE de public.profiles : gèle le pseudo du compte supprimé pendant '
  'private.pseudo_freeze_duration(), pour qu''aucun tiers ne le reprenne aussitôt.';

revoke all on function private.profiles_release_pseudo() from public, anon, authenticated;

create trigger release_pseudo
  after delete on public.profiles
  for each row execute function private.profiles_release_pseudo();

-- Seul point d'écriture du pseudo. Pourquoi une fonction serveur plutôt
-- qu'une colonne modifiable sous RLS : la règle combine validation, gel,
-- limitation de débit et journal, et doit être atomique. Pourquoi dans
-- public : c'est l'action serveur (service_role) qui l'appelle, par l'API ;
-- anon et authenticated n'ont aucun EXECUTE.
-- Pourquoi SECURITY DEFINER : service_role n'a de droit ni sur la colonne
-- pseudo, ni sur private.released_pseudos, ni sur private.auth_attempts.
--
-- Erreurs (aucune ne révèle si un pseudo est pris ou gelé, ni par qui) :
--   22023 (invalid_parameter_value) : argument NULL ;
--   23514 (check_violation)        : pseudo hors du domaine public.pseudo, ou
--                                    limite de 5 changements par 24 h atteinte ;
--   23505 (unique_violation)       : pseudo indisponible (pris ou gelé), avec
--                                    exactement le même message et sans
--                                    DETAIL dans les deux cas (N2) ;
--   P0002 (no_data_found)          : aucun profil pour ce compte ;
--   42501 (insufficient_privilege) : changement d'un pseudo déjà choisi sans
--                                    appareil vérifié (message générique).
-- Appareil (décision du 2026-11-29) : le premier choix est permis sans
-- appareil vérifié (l'inscription n'en a pas encore) ; changer un pseudo déjà
-- choisi exige p_session_id, session existante du compte liée à un appareil
-- non révoqué et vérifié (N3 : l'appareil est résolu en base à partir de la
-- session, tirée par l'action serveur du JWT vérifié). Pourquoi en base : une session volée,
-- non vérifiée, ne doit pas pouvoir libérer le pseudo connu des proches.
-- Une erreur annule toute la transaction, compteur compris : seuls les
-- changements réussis sont comptés. L'action serveur compte en plus chaque
-- tentative par IP (record_auth_attempt('pseudo_change', 'ip', …)), dans sa
-- propre transaction, contre l'exploration des pseudos.
create function public.set_pseudo(p_user_id uuid, p_pseudo text, p_session_id uuid default null)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_pseudo public.pseudo;
  v_current_pseudo text;
  -- Sujet du compteur : SHA-256 de l'identifiant du compte (32 octets).
  v_subject_hash bytea := pg_catalog.sha256(pg_catalog.uuid_send(p_user_id));
begin
  if p_user_id is null or p_pseudo is null then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  -- Validation par le domaine (ASCII minuscule, 3 à 30 caractères) : 23514.
  v_pseudo := p_pseudo::public.pseudo;

  -- Verrou du profil : deux changements simultanés du même compte sont
  -- traités l'un après l'autre.
  select p.pseudo into v_current_pseudo
  from public.profiles as p
  where p.user_id = p_user_id
  for update;
  if not found then
    raise exception 'profil introuvable' using errcode = 'no_data_found';
  end if;

  -- N1 : verrous sur l'ancien et le nouveau pseudo, dans un ordre fixe, avant
  -- tout contrôle de disponibilité (voir private.lock_pseudos).
  perform private.lock_pseudos(array[v_current_pseudo, v_pseudo::text]);

  -- Changement d'un pseudo déjà choisi : appareil vérifié exigé. La session
  -- est vivante si la ligne la référence encore (clé étrangère, ON DELETE SET
  -- NULL) ; la jointure le vérifie en défense en profondeur.
  if v_current_pseudo is not null and not exists (
    select 1
    from public.devices as d
    join auth.sessions as s on s.id = d.session_id
    where d.session_id = p_session_id
      and d.user_id = p_user_id
      and s.user_id = p_user_id
      and d.revoked_at is null
      and d.verified_at is not null
  ) then
    raise exception 'opération non autorisée' using errcode = 'insufficient_privilege';
  end if;

  -- Même pseudo : rien à faire (ni compteur, ni journal).
  if v_current_pseudo is not distinct from v_pseudo::text then
    return;
  end if;

  -- Limitation de débit, vérifiée avant toute recherche de disponibilité.
  if private.auth_attempt_retry_after('pseudo_change', 'identifier', v_subject_hash) is not null then
    raise exception 'trop de changements de pseudo' using errcode = 'check_violation';
  end if;

  -- Pseudo gelé pour un autre que son ancien titulaire : même erreur qu'un
  -- pseudo pris.
  if exists (
    select 1 from private.released_pseudos as r
    where r.pseudo = v_pseudo
      and r.released_by <> p_user_id
      and r.released_at > now() - private.pseudo_freeze_duration()
  ) then
    raise exception 'pseudo indisponible' using errcode = 'unique_violation';
  end if;

  perform private.record_auth_attempt('pseudo_change', 'identifier', v_subject_hash);

  -- Reprise de son propre pseudo gelé, ou réservation échue : la réservation
  -- disparaît.
  delete from private.released_pseudos as r where r.pseudo = v_pseudo;

  -- N2 : un pseudo pris lève 23505 sur profiles_pseudo_key, avec un DETAIL
  -- qui cite la valeur et la contrainte. L'erreur est interceptée et relevée
  -- à l'identique de celle d'un pseudo gelé (même code, même message, sans
  -- DETAIL) : l'appelant ne peut pas distinguer les deux cas.
  begin
    update public.profiles as p set pseudo = v_pseudo where p.user_id = p_user_id;
  exception
    when unique_violation then
      raise exception 'pseudo indisponible' using errcode = 'unique_violation';
  end;

  if v_current_pseudo is not null then
    insert into private.released_pseudos (pseudo, released_by, released_at)
    values (v_current_pseudo, p_user_id, now())
    on conflict (pseudo) do update
      set released_by = excluded.released_by, released_at = excluded.released_at;
  end if;

  -- Journal sans le pseudo (aucun texte libre dans audit.audit_log).
  perform private.record_audit_event('pseudo_changed', p_user_id, p_user_id);
end;
$$;

comment on function public.set_pseudo(uuid, text, uuid) is
  'Choisit ou change le pseudo d''un compte (action serveur, service_role seulement). Valide le pseudo '
  '(domaine public.pseudo), refuse un pseudo pris ou gelé pour un autre compte (23505), au plus 5 '
  'changements par 24 h (23514), gèle l''ancien pseudo 30 jours au profit de son ancien titulaire, '
  'journalise pseudo_changed (sans le pseudo). Sans effet si le pseudo est inchangé. Changer un pseudo '
  'déjà choisi exige p_session_id, session du compte liée à un appareil vérifié (42501 sinon) ; le '
  'premier choix ne l''exige pas.';

revoke all on function public.set_pseudo(uuid, text, uuid) from public, anon, authenticated;
grant execute on function public.set_pseudo(uuid, text, uuid) to service_role;

create function private.purge_released_pseudos()
returns bigint
language sql
volatile
security definer
set search_path = ''
as $$
  with purged as (
    delete from private.released_pseudos as r
    where r.released_at <= now() - private.pseudo_freeze_duration()
    returning 1
  )
  select count(*) from purged;
$$;

comment on function private.purge_released_pseudos() is
  'Supprime les réservations de pseudo échues et renvoie leur nombre (minimisation des données). '
  'Idempotente ; destinée à une tâche planifiée (service_role).';

revoke all on function private.purge_released_pseudos() from public, anon, authenticated;
grant execute on function private.purge_released_pseudos() to service_role;

-- -----------------------------------------------------------------------------
-- 8. Remise de la sauvegarde à un nouvel appareil, inscription abandonnée
-- -----------------------------------------------------------------------------

-- Voie A (décision du 2026-11-29) : la RLS ne donne la sauvegarde qu'à un
-- appareil vérifié ; un appareil neuf, qui doit la déchiffrer avec la phrase
-- de récupération pour prouver ensuite détenir les clés, la reçoit de
-- l'action serveur (3c), qui appelle cette fonction après ses propres
-- contrôles (comptage par IP, email au titulaire).
-- Pourquoi dans public : appelée par l'action serveur (service_role) par
-- l'API ; anon et authenticated n'ont aucun EXECUTE. Pourquoi SECURITY
-- DEFINER : service_role n'a aucun droit sur les tables concernées.
-- Pourquoi c'est acceptable : la sauvegarde est chiffrée par une clé dérivée
-- d'une phrase de 132 bits (ADR 0007) ; la remettre à un appareil enregistré
-- par une session authentifiée ne donne rien sans la phrase. La limite de
-- débit et le journal bornent et tracent les remises.
-- Erreurs : 22023 argument NULL ; P0002 appareil introuvable (session inconnue
-- ou d'un autre compte, appareil révoqué ou détaché : même erreur), ou aucune
-- sauvegarde ; 23514 limite de 5 remises par 24 h et par compte atteinte.
create function public.deliver_key_backup(p_user_id uuid, p_session_id uuid)
returns table (user_key_id uuid, encrypted_private_key_backup bytea, kdf_params jsonb)
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_device record;
  -- Sujet du compteur : SHA-256 de l'identifiant du compte (32 octets).
  v_subject_hash bytea := pg_catalog.sha256(pg_catalog.uuid_send(p_user_id));
begin
  if p_user_id is null or p_session_id is null then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  -- N3 : l'appareil est résolu en base à partir de la session (tirée par
  -- l'action serveur du JWT vérifié), jamais d'un identifiant fourni : session
  -- existante du compte, liée à un appareil non révoqué. Un appareil révoqué ou
  -- détaché n'a plus de session : introuvable, même erreur qu'une session
  -- inconnue ou d'un autre compte.
  select d.id into v_device
  from public.devices as d
  join auth.sessions as s on s.id = d.session_id
  where d.session_id = p_session_id
    and d.user_id = p_user_id
    and s.user_id = p_user_id
    and d.revoked_at is null
  for update of d;

  if not found then
    raise exception 'appareil introuvable' using errcode = 'no_data_found';
  end if;

  if private.auth_attempt_retry_after('key_backup_delivery', 'identifier', v_subject_hash) is not null then
    raise exception 'trop de remises de sauvegarde' using errcode = 'check_violation';
  end if;

  if not exists (
    select 1
    from public.user_key_backups as b
    join public.user_keys as k on k.id = b.user_key_id
    where k.user_id = p_user_id and k.superseded_at is null
  ) then
    raise exception 'sauvegarde introuvable' using errcode = 'no_data_found';
  end if;

  perform private.record_auth_attempt('key_backup_delivery', 'identifier', v_subject_hash);
  perform private.record_audit_event('key_backup_delivered', p_user_id, v_device.id);

  -- Sauvegarde du jeu de clés actif ; jamais journalisée ni renvoyée ailleurs.
  return query
    select b.user_key_id, b.encrypted_private_key_backup, b.kdf_params::jsonb
    from public.user_key_backups as b
    join public.user_keys as k on k.id = b.user_key_id
    where k.user_id = p_user_id and k.superseded_at is null;
end;
$$;

comment on function public.deliver_key_backup(uuid, uuid) is
  'Remet la sauvegarde chiffrée du jeu de clés actif à l''appareil lié à la session p_session_id du '
  'compte (action serveur, service_role seulement), pour l''ajout d''un appareil (3c). Appareil '
  'introuvable (session inconnue, d''un autre compte, appareil révoqué ou détaché) : P0002 ; '
  'au plus 5 remises par 24 h et par compte (23514) ; journalise key_backup_delivered (sans contenu).';

revoke all on function public.deliver_key_backup(uuid, uuid) from public, anon, authenticated;
grant execute on function public.deliver_key_backup(uuid, uuid) to service_role;

-- Inscription abandonnée (décisions du 2026-11-29) : passé l'heure
-- d'amorçage du compte, un compte qui n'a jamais vérifié d'appareil ne peut
-- plus publier ses clés. Cette fonction remet le compte à l'état « profil
-- seul » et rouvre la fenêtre d'amorçage :
--   - clés et sauvegarde (jamais prouvées) supprimées ;
--   - tous les appareils révoqués (leurs sessions supprimées) ;
--   - les autres sessions du compte sans appareil supprimées ;
--   - profiles.key_bootstrap_opened_at = now().
-- Conditions, vérifiées en base et non sur la foi de l'appelant :
--   - preuve par email AVANT d'agir : la session p_session_id appartient au
--     compte et a été authentifiée par une méthode email (otp ou magiclink)
--     il y a moins de 10 minutes, d'après auth.mfa_amr_claims (une ligne par
--     session et par méthode, updated_at = dernière authentification par
--     cette méthode ; structure vérifiée sur le GoTrue local v2.198 et par
--     000_schema_guards). Pourquoi l'email : un tiers qui n'a que le mot de
--     passe ne doit pas pouvoir effacer puis rouvrir l'inscription pour y
--     publier ses propres clés ;
--   - fenêtre d'amorçage ÉCHUE : pendant l'heure, l'inscription normale suffit ;
--   - aucun appareil jamais vérifié (même révoqué depuis) : des clés prouvées
--     peuvent déjà chiffrer des photos.
-- La session p_session_id elle-même est conservée si elle n'a pas
-- d'appareil (cas prévu : l'action serveur appelle la fonction avant d'en
-- enregistrer un) ; si elle en a un, il est révoqué comme les autres.
-- L'action serveur envoie ensuite un email sans contenu au titulaire (3c).
-- Pourquoi SECURITY DEFINER : supprimer des clés et des sessions, révoquer
-- des appareils hors requête d'utilisateur, lire auth.mfa_amr_claims.
-- Les révocations passent par le trigger des appareils, qui les journalise
-- (device_revoked). Les règles propres aux requêtes d'utilisateur (« révoquer
-- un autre appareil ») ne doivent pas s'appliquer, même si un JWT
-- d'utilisateur accompagnait l'appel : les claims sont neutralisés le temps
-- de la mise à jour, puis rétablis. Alternatives écartées :
--   - un paramètre de transaction dédié : un rôle authenticated qui
--     exécuterait du SQL pourrait le poser lui-même ; vider ses propres
--     claims, au contraire, lui retire tout accès (RLS) ;
--   - tester current_setting('role', true) = 'service_role' dans le trigger :
--     dans une fonction SECURITY DEFINER, le rôle courant est le propriétaire
--     (postgres), et le paramètre « role » reflète un SET ROLE que rien
--     n'impose à l'appelant ; le trigger ne saurait pas distinguer ce cas
--     d'un appel du propriétaire ou d'une autre fonction serveur.
-- Erreurs : 22023 argument NULL ; P0002 aucun profil ; 42501 refus générique
-- (preuve par email absente ou trop ancienne, fenêtre encore ouverte, ou
-- compte avec un appareil vérifié).
create function public.reset_abandoned_signup(p_user_id uuid, p_session_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_claims text;
  v_claim_sub text;
  v_opened_at timestamptz;
begin
  if p_user_id is null or p_session_id is null then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  -- N2 : verrou commun du compte, avant tout autre contrôle.
  select p.key_bootstrap_opened_at into v_opened_at
  from public.profiles as p
  where p.user_id = p_user_id
  for no key update;
  if not found then
    raise exception 'profil introuvable' using errcode = 'no_data_found';
  end if;

  if not exists (
      select 1
      from auth.sessions as s
      join auth.mfa_amr_claims as c on c.session_id = s.id
      where s.id = p_session_id
        and s.user_id = p_user_id
        and c.authentication_method in ('otp', 'magiclink')
        and c.updated_at >= now() - interval '10 minutes'
    )
    or now() < v_opened_at + interval '1 hour'
    or exists (
      select 1 from public.devices as d
      where d.user_id = p_user_id and d.verified_at is not null
    ) then
    raise exception 'réinitialisation refusée' using errcode = 'insufficient_privilege';
  end if;

  delete from public.user_key_backups as b
  using public.user_keys as k
  where k.id = b.user_key_id and k.user_id = p_user_id;
  delete from public.user_keys as k where k.user_id = p_user_id;

  v_claims := pg_catalog.current_setting('request.jwt.claims', true);
  v_claim_sub := pg_catalog.current_setting('request.jwt.claim.sub', true);
  perform pg_catalog.set_config('request.jwt.claims', '', true);
  perform pg_catalog.set_config('request.jwt.claim.sub', '', true);
  update public.devices as d set revoked_at = now()
  where d.user_id = p_user_id and d.revoked_at is null;
  perform pg_catalog.set_config('request.jwt.claims', coalesce(v_claims, ''), true);
  perform pg_catalog.set_config('request.jwt.claim.sub', coalesce(v_claim_sub, ''), true);

  -- Autres sessions du compte restées sans appareil (celles des appareils
  -- révoqués ont été supprimées par la révocation).
  delete from auth.sessions as s
  where s.user_id = p_user_id
    and s.id <> p_session_id
    and not exists (select 1 from public.devices as d where d.session_id = s.id);

  -- Fenêtre rouverte, réservée à la session qui a prouvé l'email (N2/Q3) :
  -- une autre session du compte (mot de passe volé) ne peut pas en profiter.
  update public.profiles as p
  set key_bootstrap_opened_at = now(), key_bootstrap_session_id = p_session_id
  where p.user_id = p_user_id;

  perform private.record_audit_event('signup_reset', null, p_user_id);
end;
$$;

comment on function public.reset_abandoned_signup(uuid, uuid) is
  'Réinitialise une inscription abandonnée (action serveur, service_role seulement), après preuve par '
  'email récente sur la session p_session_id (otp ou magiclink, moins de 10 min, auth.mfa_amr_claims), '
  'fenêtre d''amorçage échue et aucun appareil jamais vérifié (42501 sinon) : supprime clés et '
  'sauvegarde, révoque les appareils, supprime les autres sessions sans appareil, rouvre la fenêtre '
  'd''amorçage. Journalise signup_reset.';

revoke all on function public.reset_abandoned_signup(uuid, uuid) from public, anon, authenticated;
grant execute on function public.reset_abandoned_signup(uuid, uuid) to service_role;
