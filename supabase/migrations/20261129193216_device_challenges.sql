-- =============================================================================
-- Migration 20261129193216_device_challenges
--
-- But (étape 3c-1) : défis de vérification des appareils (N7, ADR 0008).
-- Un appareil n'est « vérifié » (public.devices.verified_at) qu'après avoir
-- signé, avec la clé de signature ACTIVE du compte, un défi émis par le
-- serveur. Cette migration crée le stockage de ces défis :
--   1. `private.device_challenge_lifetime()` : durée de validité (5 minutes),
--      à un seul endroit ;
--   2. `private.device_challenges` : les défis émis, liés au compte ET à la
--      session, à usage unique ;
--   3. deux enveloppes `public` SECURITY DEFINER réservées à service_role :
--      - `public.issue_device_challenge(uuid, uuid, bytea)` : enregistre un
--        défi généré par le serveur Next.js ;
--      - `public.consume_device_challenge(uuid, uuid, bytea)` : le consomme
--        (une seule fois, même en parallèle) ;
--   4. une limite de débit de l'émission et de la réponse au défi : valeur
--      `device_verification` de private.auth_attempt_action, ses règles dans
--      private.auth_attempt_policy et ses couples dans la liste fermée
--      private.server_auth_attempt_is_allowed (comptée par l'action serveur
--      avec public.consume_auth_attempt, effacée après succès) ;
--   5. `public.active_key_backup_exists(uuid)` (service_role) : la sauvegarde
--      du jeu actif est-elle déjà déposée ? (relecture de sécurité 3c-1, N2).
--
-- Décision de Thibaut (2026-11-29) : défi aléatoire de 32 octets, lié au
-- compte et à la session, valable 5 minutes, à usage unique, stocké dans une
-- table private, enveloppes service_role ; la signature Ed25519 est vérifiée
-- par le serveur Next.js (packages/crypto) avec la clé de signature active du
-- compte, puis public.mark_device_verified (inchangée) pose verified_at.
--
-- Parcours de l'action serveur (identité tirée du JWT vérifié, jamais du
-- corps de la requête, ADR 0008 « À faire en 3c ») :
--   a. génère 32 octets aléatoires avec libsodium (packages/crypto), puis
--      issue_device_challenge(user_id, session_id, défi) et remet le défi au
--      client ;
--   b. le client signe le défi avec la clé de signature restaurée ;
--   c. consume_device_challenge(user_id, session_id, défi) : false = refus ;
--   d. vérification de la signature avec la clé de signature active ;
--   e. mark_device_verified(user_id, session_id).
--
-- Pourquoi la base ne génère pas le défi (pas de gen_random_bytes) : aucune
-- primitive cryptographique hors packages/crypto (CLAUDE.md, règle 2). La base
-- ne fait que stocker, borner dans le temps et consommer.
--
-- Pourquoi lier le défi à la session (et pas seulement au compte) : un défi
-- émis pour l'appareil A ne doit pas servir à vérifier l'appareil B du même
-- compte, et la fermeture de la session (déconnexion, révocation de
-- l'appareil, suppression du compte) rend le défi caduc par cascade.
--
-- Pourquoi une table `private` sans aucun droit : aucun client n'a à lire les
-- défis, pas même service_role directement ; seules les deux fonctions y
-- accèdent.
--
-- Erreurs, comme les autres enveloppes réservées à service_role :
--   - 22023 (invalid_parameter_value), « paramètres invalides », sans écho de
--     la valeur : argument NULL, défi qui n'a pas exactement 32 octets ;
--   - P0002 (no_data_found), « appareil introuvable » (issue seulement) :
--     session inconnue, d'un autre compte, sans appareil, appareil révoqué ou
--     détaché ; même message dans tous les cas, comme mark_device_verified.
--
-- Nouvelle valeur d'enum (section 4) : comme pour mfa_recovery_code_used
-- (migration 20261129163213), Postgres ne sait pas la retirer ; le retour
-- arrière reconstruit private.auth_attempt_action à l'identique (7 valeurs)
-- et REFUSE de s'exécuter si un compteur device_verification existe encore.
--
-- Retour arrière : supabase/rollbacks/20261129193216_device_challenges.sql
-- Tests : supabase/tests/025_device_challenges.test.sql (pgTAP) ; listes
-- fermées : supabase/tests/022_auth_server_wrappers.test.sql ; politique
-- complète : supabase/tests/007_auth_attempts.test.sql.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Règle à un seul endroit
-- -----------------------------------------------------------------------------

-- Pourquoi 5 minutes : le temps de restaurer la clé (phrase de récupération,
-- Argon2id sur l'appareil) puis de signer ; au-delà, un défi intercepté ne
-- doit plus servir. Utilisée par la contrainte CHECK de la table ET par
-- public.issue_device_challenge : une seule valeur.
create function private.device_challenge_lifetime()
returns interval
language sql
immutable
parallel safe
set search_path = ''
as $$
  select interval '5 minutes';
$$;

comment on function private.device_challenge_lifetime() is
  'Durée de validité d''un défi de vérification d''appareil (5 minutes, décision de Thibaut du '
  '2026-11-29). Utilisée par la contrainte device_challenges_expires_at_check et par '
  'public.issue_device_challenge. Interne (aucun EXECUTE).';

revoke all on function private.device_challenge_lifetime() from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 2. Table
-- -----------------------------------------------------------------------------

-- Dénormalisations assumées (documentées dans docs/DATA_MODEL.md) :
--   - user_id se déduit de auth.sessions.user_id (session_id). Il est gardé
--     pour la purge par compte de public.issue_device_challenge et pour que
--     consume_device_challenge compare le compte sans lire la table de
--     GoTrue. Cohérence : la ligne n'est écrite que par
--     public.issue_device_challenge, qui vérifie que la session appartient au
--     compte ; une session ne change jamais de titulaire dans GoTrue. Une clé
--     étrangère composite vers auth.sessions (id, user_id) l'imposerait en
--     base, mais exigerait une contrainte UNIQUE sur une table qui n'est pas à
--     nous ;
--   - expires_at se déduit de created_at (+ 5 minutes). Il est gardé pour que
--     la condition de validité (`expires_at > now()`) et la purge se lisent
--     directement, et la contrainte CHECK l'empêche de diverger.
-- Pas d'updated_at : la seule modification possible est consumed_at, de NULL
-- à une date, qui en tient lieu.
create table private.device_challenges (
  id uuid not null default private.uuid_generate_v7(),
  user_id uuid not null,
  session_id uuid not null,
  challenge bytea not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  consumed_at timestamptz,
  constraint device_challenges_pkey primary key (id),
  constraint device_challenges_user_id_fkey foreign key (user_id)
    references auth.users (id) on delete cascade,
  -- Session fermée (déconnexion, expiration supprimée par GoTrue, révocation
  -- de l'appareil, suppression du compte) = défi caduc.
  constraint device_challenges_session_id_fkey foreign key (session_id)
    references auth.sessions (id) on delete cascade,
  constraint device_challenges_challenge_check check (octet_length(challenge) = 32),
  constraint device_challenges_expires_at_check
    check (expires_at = created_at + private.device_challenge_lifetime()),
  constraint device_challenges_consumed_at_check check (consumed_at is null or consumed_at >= created_at),
  -- Invariant : une valeur de défi ne désigne qu'une ligne. 32 octets
  -- aléatoires ne se répètent pas ; si le serveur en réutilisait une par
  -- erreur, l'émission échouerait (23505) plutôt que de créer une ambiguïté.
  constraint device_challenges_challenge_key unique (challenge)
);

comment on table private.device_challenges is
  'Défis de vérification des appareils (N7) : 32 octets aléatoires générés par le serveur Next.js '
  '(libsodium), liés au compte et à la session, valables 5 minutes (private.device_challenge_lifetime()), '
  'à usage unique. Au plus un défi ouvert (non consommé) par session. Écrits par '
  'public.issue_device_challenge, consommés par public.consume_device_challenge ; supprimés en cascade '
  'avec la session ou le compte, et purgés (expirés ou consommés) à chaque émission pour le compte. '
  'Jamais exposé : aucun droit pour anon, authenticated ni service_role. Pas d''updated_at : seul '
  'consumed_at change, une fois.';
comment on column private.device_challenges.id is 'Identifiant UUID v7 du défi.';
comment on column private.device_challenges.user_id is
  'Compte (auth.users.id), ON DELETE CASCADE. Dénormalisation assumée de auth.sessions.user_id (purge par '
  'compte, contrôle du compte à la consommation) ; cohérence vérifiée par public.issue_device_challenge, '
  'seul point d''écriture.';
comment on column private.device_challenges.session_id is
  'Session Supabase Auth de l''appareil à vérifier (auth.sessions.id), ON DELETE CASCADE : une session '
  'fermée rend le défi caduc. Le défi ne vérifie que l''appareil lié à cette session.';
comment on column private.device_challenges.challenge is
  'Valeur du défi : exactement 32 octets aléatoires générés par le serveur (libsodium, packages/crypto), '
  'signés en Ed25519 par l''appareil. Unique. Non secret après remise au client, mais à usage unique.';
comment on column private.device_challenges.created_at is 'Date d''émission (UTC, heure du serveur).';
comment on column private.device_challenges.expires_at is
  'Fin de validité (UTC) : created_at + private.device_challenge_lifetime() (contrainte). Le défi n''est '
  'plus consommable à partir de cet instant. Dénormalisation assumée de created_at.';
comment on column private.device_challenges.consumed_at is
  'Date de consommation (UTC, heure du serveur) ; NULL tant que le défi est ouvert. Un défi consommé ne '
  'sert plus jamais.';
comment on constraint device_challenges_challenge_key on private.device_challenges is
  'Une valeur de défi ne désigne qu''une ligne (32 octets aléatoires : une répétition trahirait un défaut '
  'du serveur, refusée).';
comment on constraint device_challenges_expires_at_check on private.device_challenges is
  'expires_at vaut exactement created_at + private.device_challenge_lifetime() (5 minutes).';

alter table private.device_challenges enable row level security;
revoke all on table private.device_challenges from public, anon, authenticated, service_role;

-- Requêtes servies : la consommation `where session_id = … and challenge = …
-- and consumed_at is null` (public.consume_device_challenge) et le
-- remplacement du défi ouvert de la session (public.issue_device_challenge).
-- Invariant : au plus un défi ouvert par session.
create unique index device_challenges_session_id_open_key
  on private.device_challenges (session_id)
  where consumed_at is null;

comment on index private.device_challenges_session_id_open_key is
  'Au plus un défi ouvert (non consommé) par session ; sert la consommation d''un défi et son '
  'remplacement.';

-- Requête servie : la cascade depuis auth.sessions (`delete … where
-- session_id = …` à chaque déconnexion), qui porte aussi sur les défis
-- consommés : l'index partiel ci-dessus ne la sert pas.
create index device_challenges_session_id_idx on private.device_challenges (session_id);

comment on index private.device_challenges_session_id_idx is
  'Clé étrangère session_id : suppression en cascade à la fermeture de la session (défis ouverts et '
  'consommés).';

-- Requêtes servies : la purge par compte de public.issue_device_challenge
-- (`where user_id = … and (consumed_at is not null or expires_at <= now() or
-- session_id = …)`) et la cascade depuis auth.users.
create index device_challenges_user_id_idx on private.device_challenges (user_id);

comment on index private.device_challenges_user_id_idx is
  'Clé étrangère user_id (suppression en cascade du compte) et purge des défis du compte à chaque émission.';

-- -----------------------------------------------------------------------------
-- 3. Enveloppes des actions serveur
-- -----------------------------------------------------------------------------

-- Pourquoi SECURITY DEFINER : service_role n'a aucun droit sur la table, ni
-- sur public.profiles pour le verrou.
--
-- Verrous, dans le même ordre que public.mark_device_verified (profil, puis
-- ligne de l'appareil) : pas d'interblocage entre une émission et une
-- vérification simultanées du même compte. Le verrou de la ligne de
-- l'appareil sérialise deux émissions simultanées pour la même session (une
-- session n'a qu'un appareil, devices_session_id_key) : la seconde voit et
-- remplace le défi de la première au lieu d'échouer sur l'index unique
-- partiel (23505).
--
-- Pourquoi exiger un appareil non révoqué lié à cette session et à ce compte
-- (même jointure que mark_device_verified) : un défi n'a de sens que pour un
-- appareil que mark_device_verified acceptera ensuite ; un appel avec une
-- session inconnue, d'un autre compte ou sans appareil ne laisse aucune trace.
--
-- Pourquoi purger à chaque émission les défis expirés ou consommés du compte :
-- la table reste bornée par compte actif sans tâche planifiée. Le défi ouvert
-- de la même session est supprimé dans la même instruction (remplacement) :
-- seul le dernier défi remis au client est valable.
--
-- Pas de vérification de verified_at : revérifier un appareil déjà vérifié est
-- inoffensif (mark_device_verified est idempotente) ; l'action serveur décide
-- si elle propose la vérification.
create function public.issue_device_challenge(
  p_user_id uuid,
  p_session_id uuid,
  p_challenge bytea
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if p_user_id is null
    or p_session_id is null
    or p_challenge is null
    or pg_catalog.octet_length(p_challenge) <> 32 then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  -- N2 : verrou commun du compte, comme mark_device_verified.
  perform 1 from public.profiles as p where p.user_id = p_user_id for no key update;

  -- N3 : appareil résolu en base à partir de la session (tirée par l'action
  -- serveur du JWT vérifié). Un appareil révoqué ou détaché n'a plus de
  -- session : introuvable, même erreur.
  perform 1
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

  -- Purge du compte et remplacement du défi ouvert de cette session.
  delete from private.device_challenges as c
  where c.user_id = p_user_id
    and (c.consumed_at is not null
      or c.expires_at <= now()
      or c.session_id = p_session_id);

  insert into private.device_challenges (user_id, session_id, challenge, created_at, expires_at)
  values (p_user_id, p_session_id, p_challenge, now(), now() + private.device_challenge_lifetime());
end;
$$;

comment on function public.issue_device_challenge(uuid, uuid, bytea) is
  'Enregistre le défi de vérification p_challenge (exactement 32 octets, générés par le serveur avec '
  'libsodium) pour l''appareil lié à la session p_session_id du compte p_user_id (action serveur, '
  'service_role seulement, RPC PostgREST). Valable 5 minutes, à usage unique. Remplace le défi ouvert '
  'précédent de la session et purge d''abord les défis expirés ou consommés du compte. 22023 « paramètres '
  'invalides » pour un argument NULL ou un défi qui n''a pas 32 octets ; P0002 « appareil introuvable » '
  'pour une session inconnue, d''un autre compte, sans appareil, ou un appareil révoqué ou détaché (même '
  'message). Une valeur de défi déjà enregistrée lève 23505.';

revoke all on function public.issue_device_challenge(uuid, uuid, bytea) from public, anon, authenticated;
grant execute on function public.issue_device_challenge(uuid, uuid, bytea) to service_role;

-- Atomicité de l'usage unique : un seul UPDATE … WHERE consumed_at IS NULL.
-- Il prend le verrou de la ligne ; une requête concurrente sur le même défi
-- attend la fin de la transaction, puis réévalue la condition sur la version
-- validée (READ COMMITTED) : consumed_at n'est plus NULL, elle ne modifie rien
-- et renvoie false. Face à une émission simultanée pour la même session, soit
-- la consommation passe d'abord (l'émission ne supprime alors qu'un défi
-- consommé), soit l'émission supprime le défi d'abord (la consommation ne
-- trouve plus rien) : jamais deux défis valables à la fois.
--
-- Pourquoi false plutôt qu'une erreur quand rien ne correspond : défi inconnu,
-- déjà consommé, expiré, remplacé, d'une autre session ou d'un autre compte
-- donnent la même réponse ; l'action serveur n'a rien à distinguer, et un
-- appelant ne peut pas sonder l'état des défis.
--
-- Pourquoi une égalité bytea en SQL et non une comparaison à temps constant :
-- le défi n'est pas un secret (il est remis au client pour être signé) ; ce qui
-- prouve la possession de la clé est la signature, vérifiée ensuite par
-- l'action serveur. Deviner un défi ouvert d'une autre session (256 bits) est
-- de toute façon hors de portée.
--
-- Pas de contrôle de l'appareil ici : un appareil révoqué ou détaché n'a plus
-- de session, et ses défis ont disparu en cascade ; mark_device_verified
-- revérifie l'appareil ensuite.
create function public.consume_device_challenge(
  p_user_id uuid,
  p_session_id uuid,
  p_challenge bytea
)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_consumed integer;
begin
  if p_user_id is null
    or p_session_id is null
    or p_challenge is null
    or pg_catalog.octet_length(p_challenge) <> 32 then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  -- Au plus une ligne : un défi ouvert par session (index unique partiel).
  update private.device_challenges as c
  set consumed_at = now()
  where c.session_id = p_session_id
    and c.user_id = p_user_id
    and c.challenge = p_challenge
    and c.consumed_at is null
    and c.expires_at > now();

  get diagnostics v_consumed = row_count;
  return v_consumed = 1;
end;
$$;

comment on function public.consume_device_challenge(uuid, uuid, bytea) is
  'Consomme le défi de vérification p_challenge (32 octets) de la session p_session_id du compte p_user_id '
  '(action serveur, service_role seulement, RPC PostgREST), avant la vérification de la signature et '
  'public.mark_device_verified. true si un défi ouvert, non expiré, de ce compte et de cette session a '
  'exactement cette valeur : il est marqué consommé (atomiquement : un défi ne sert qu''une fois, même en '
  'parallèle). Sinon false, sans distinguer défi inconnu, consommé, expiré, remplacé, d''une autre '
  'session ou d''un autre compte. 22023 « paramètres invalides » pour un argument NULL ou un défi qui n''a '
  'pas 32 octets.';

revoke all on function public.consume_device_challenge(uuid, uuid, bytea) from public, anon, authenticated;
grant execute on function public.consume_device_challenge(uuid, uuid, bytea) to service_role;

-- -----------------------------------------------------------------------------
-- 4. Limite de débit de la vérification des appareils
-- -----------------------------------------------------------------------------

-- Pourquoi (décision de Thibaut du 2026-11-29) : chaque émission purge et
-- remplace, donc la table reste bornée, mais rien ne limitait la fréquence des
-- émissions ni des réponses (signature vérifiée par le serveur à chaque
-- essai). L'action serveur compte chaque émission ET chaque réponse avec
-- public.consume_auth_attempt('device_verification', …), par compte
-- (identifier) et par IP, et efface le compteur du compte après une
-- vérification réussie.
--
-- `ADD VALUE` est permis dans la transaction de la migration tant que la
-- valeur n'est pas UTILISÉE avant la validation : elle n'apparaît ici que dans
-- le corps de private.auth_attempt_policy, créé sans analyse du corps
-- (check_function_bodies désactivé le temps de l'instruction, comme le fait
-- pg_dump) et résolu à l'exécution. Sans cela, l'analyse du corps SQL
-- convertirait le littéral en valeur d'enum et échouerait (« unsafe use of
-- new value »). Le test 007 appelle la politique pour chaque couple
-- (opération, sujet) : une erreur dans le corps le ferait échouer.
alter type private.auth_attempt_action add value 'device_verification' after 'key_backup_delivery';

comment on type private.auth_attempt_action is
  'Opération limitée : connexion, inscription, réinitialisation du mot de passe, lien magique, '
  'vérification d''un code MFA, choix ou changement de pseudo, remise de la sauvegarde à un appareil, '
  'vérification d''un appareil par défi signé (émission et réponse, device_verification).';

comment on type private.auth_attempt_subject is
  'Nature du sujet compté : identifier (email normalisé, ou identifiant du compte pour la MFA et le '
  'pseudo, la remise de la sauvegarde et la vérification d''un appareil) ou ip.';

-- device_verification : par compte, 10 essais (émissions et réponses
-- confondues) par 15 minutes, puis verrou de 15 minutes doublé à chaque
-- récidive, plafonné à 1 h ; par IP, même modèle que mfa_verify (30 par
-- 15 minutes, 15 minutes, plafond 1 h). Les autres lignes sont inchangées.
-- L'action serveur ne compte que le compte de la session authentifiée (JWT
-- vérifié) : le compteur par compte ne peut être alimenté que depuis une
-- session du compte, et ne gêne donc que son titulaire (ou une session volée,
-- qu'il bride), au plus 1 h.
set local check_function_bodies = off;

create or replace function private.auth_attempt_policy(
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

reset check_function_bodies;

-- Commentaire et droits inchangés : `create or replace` garde l'OID, le
-- commentaire et l'absence d'EXECUTE.

-- Liste fermée des enveloppes (migration 20261129135755) : device_verification
-- est compté par l'action serveur par compte et par IP, et son compteur par
-- compte est effacé après une vérification réussie (jamais celui de l'IP,
-- comme pour les autres opérations). `create or replace` garde l'OID et
-- l'absence d'EXECUTE ; le retour arrière restaure la version précédente.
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

-- -----------------------------------------------------------------------------
-- 5. Sauvegarde du jeu actif déjà déposée ? (relecture de sécurité 3c-1, N2)
-- -----------------------------------------------------------------------------

-- Pourquoi : pendant l'amorçage, la politique user_key_backups_insert_own
-- refuse (42501) un second dépôt AVANT l'unicité de la clé primaire, et la
-- sauvegarde est invisible sous RLS depuis un appareil non vérifié. Le serveur
-- ne peut donc pas distinguer, sur un 42501, « sauvegarde déjà déposée » (une
-- inscription interrompue après le dépôt : reprendre au défi signé) de
-- « fenêtre d'amorçage close » (arrêter le parcours). Cette fonction lui donne
-- la réponse, sans rien renvoyer de la sauvegarde elle-même.
--
-- Pourquoi SECURITY DEFINER : service_role n'a aucun droit sur
-- public.user_keys ni sur public.user_key_backups. STABLE : lecture seule
-- (PostgREST l'exécute en transaction en lecture seule).
--
-- Ce que la réponse révèle : seulement si le compte p_user_id a déposé la
-- sauvegarde de son jeu actif. L'identifiant vient du JWT vérifié par
-- l'action serveur (ADR 0008, N3), jamais du client : pas d'énumération
-- possible (et un UUID de compte n'est pas devinable).
--
-- Requête servie par l'index unique partiel user_keys_user_id_active_key
-- (jeu actif du compte) et la clé primaire de user_key_backups (user_key_id).
create function public.active_key_backup_exists(p_user_id uuid)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_user_id is null then
    raise exception 'paramètres invalides' using errcode = 'invalid_parameter_value';
  end if;

  return exists (
    select 1
    from public.user_keys as k
    join public.user_key_backups as b on b.user_key_id = k.id
    where k.user_id = p_user_id
      and k.superseded_at is null
  );
end;
$$;

comment on function public.active_key_backup_exists(uuid) is
  'Vrai si le jeu de clés actif (superseded_at NULL) du compte p_user_id a sa sauvegarde chiffrée dans '
  'public.user_key_backups ; faux sinon, y compris sans jeu de clés ou pour un compte inconnu (action '
  'serveur, service_role seulement, RPC PostgREST). Permet à l''inscription de distinguer « sauvegarde '
  'déjà déposée » de « fenêtre d''amorçage close » après un refus 42501. Ne renvoie rien de la '
  'sauvegarde. 22023 « paramètres invalides » si p_user_id est NULL.';

revoke all on function public.active_key_backup_exists(uuid) from public, anon, authenticated;
grant execute on function public.active_key_backup_exists(uuid) to service_role;
