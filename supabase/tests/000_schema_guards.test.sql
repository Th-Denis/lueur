-- =============================================================================
-- Garde-fous de schéma (pgTAP), exécutés par `supabase test db`.
--
-- Rôle : vérifier automatiquement, pour TOUTE table et fonction présente ou
-- future des schémas du projet, les règles du CLAUDE.md (« Données » et règle 4)
-- et de la section 8 bis des specs. Une migration qui les oublie fait échouer
-- la CI, sans qu'aucun test spécifique ne soit à écrire.
--
-- Structure :
--   1. chaque garde-fou est une vue temporaire listant les objets fautifs ;
--   2. on vérifie que chaque liste est vide sur le schéma réel ;
--   2 bis. on vérifie le contrat avec Supabase Auth (GoTrue) : colonnes, index et
--      clés étrangères de auth.sessions, auth.refresh_tokens, auth.mfa_factors,
--      auth.mfa_amr_claims et auth.users dont dépend le schéma (ADR 0008).
--      Pourquoi : ces tables ne sont pas à nous ; une mise à jour de Supabase
--      Auth qui les changerait doit faire échouer la CI, pas la production ;
--   3. on crée ensuite des objets volontairement fautifs et on vérifie que
--      chaque garde-fou les détecte (sinon, il ne protégerait rien).
-- Tout se déroule dans une transaction annulée à la fin.
-- =============================================================================
begin;

create extension if not exists pgtap with schema extensions;

select plan(55);

-- -----------------------------------------------------------------------------
-- 1. Garde-fous (vues temporaires : évaluées à chaque lecture)
-- -----------------------------------------------------------------------------

-- Schémas gérés par le projet (hors schémas internes de Supabase).
create temporary view project_schema as
  select n.oid, n.nspname
  from pg_namespace n
  where n.nspname in ('public', 'private', 'audit');

create temporary view project_table as
  select c.oid, format('%I.%I', s.nspname, c.relname) as name, c.relrowsecurity
  from pg_class c
  join project_schema s on s.oid = c.relnamespace
  where c.relkind in ('r', 'p');

create temporary view project_column as
  select c.oid as table_oid, a.attnum, a.attname, a.atttypid,
         format('%I.%I.%I', s.nspname, c.relname, a.attname) as name
  from pg_attribute a
  join pg_class c on c.oid = a.attrelid
  join project_schema s on s.oid = c.relnamespace
  where c.relkind in ('r', 'p', 'v', 'm')
    and a.attnum > 0
    and not a.attisdropped;

create temporary view guard_table_without_rls as
  select name from project_table where not relrowsecurity;

create temporary view guard_relation_without_comment as
  select format('%I.%I', s.nspname, c.relname) as name
  from pg_class c
  join project_schema s on s.oid = c.relnamespace
  where c.relkind in ('r', 'p', 'v', 'm')
    and obj_description(c.oid, 'pg_class') is null;

create temporary view guard_column_without_comment as
  select name from project_column where col_description(table_oid, attnum) is null;

create temporary view guard_table_without_primary_key as
  select t.name
  from project_table t
  where not exists (select 1 from pg_constraint k where k.conrelid = t.oid and k.contype = 'p');

-- Une clé primaire à une seule colonne nommée `id` est un UUID v7 généré en base.
-- Les tables d'association (clé composite) ne sont pas concernées.
create temporary view guard_id_not_uuid_v7 as
  select t.name
  from project_table t
  join pg_constraint k on k.conrelid = t.oid and k.contype = 'p' and cardinality(k.conkey) = 1
  join pg_attribute a on a.attrelid = t.oid and a.attnum = k.conkey[1]
  left join pg_attrdef d on d.adrelid = t.oid and d.adnum = a.attnum
  where a.attname = 'id'
    and (
      a.atttypid <> 'uuid'::regtype
      or pg_get_expr(d.adbin, d.adrelid) is distinct from 'private.uuid_generate_v7()'
    );

-- Seule reveal_local est une date « flottante » sans fuseau (specs, section 5).
create temporary view guard_timestamp_without_time_zone as
  select c.name
  from project_column c
  join project_table t on t.oid = c.table_oid
  where c.atttypid = 'timestamp without time zone'::regtype
    and c.attname <> 'reveal_local';

create temporary view guard_updated_at_without_trigger as
  select t.name
  from project_table t
  where exists (
      select 1 from pg_attribute a
      where a.attrelid = t.oid and a.attname = 'updated_at' and not a.attisdropped
    )
    and not exists (
      select 1 from pg_trigger g
      where g.tgrelid = t.oid
        and not g.tgisinternal
        and g.tgfoid = 'private.set_updated_at()'::regprocedure
    );

-- Nom toujours qualifié par son schéma : `regprocedure::text` l'omet pour les
-- schémas du search_path (public), ce qui rendrait les messages ambigus.
create temporary view project_function as
  select p.oid, p.proconfig, p.proacl,
         format('%I.%I(%s)', s.nspname, p.proname, pg_get_function_identity_arguments(p.oid)) as name
  from pg_proc p
  join project_schema s on s.oid = p.pronamespace;

create temporary view guard_function_without_search_path as
  select p.name
  from project_function p
  where not exists (
    select 1 from unnest(coalesce(p.proconfig, '{}')) as setting
    where setting like 'search_path=%'
  );

-- proacl nul = droits par défaut de Postgres, c'est-à-dire EXECUTE pour PUBLIC.
-- Dans aclexplode, le grantee 0 désigne PUBLIC.
-- Pourquoi pg_roles et non 'anon'::regrole : une vue ne peut pas contenir de
-- constante de type regrole (Postgres refuse cette dépendance).
create temporary view guard_function_executable_by_public_or_anon as
  select p.name
  from project_function p
  where p.proacl is null
     or exists (
       select 1 from aclexplode(p.proacl) as acl
       where acl.privilege_type = 'EXECUTE'
         and (acl.grantee = 0 or acl.grantee = (select oid from pg_roles where rolname = 'anon'))
     );

-- -----------------------------------------------------------------------------
-- 2. Le schéma réel respecte les règles
-- -----------------------------------------------------------------------------

select has_schema('private', 'le schéma private existe');
select has_schema('audit', 'le schéma audit existe');
select ok(
  not has_schema_privilege('anon', 'private', 'usage')
    and not has_schema_privilege('anon', 'audit', 'usage'),
  'anon n''a aucun accès aux schémas private et audit'
);
select ok(
  not has_schema_privilege('authenticated', 'audit', 'usage'),
  'authenticated n''a aucun accès au schéma audit'
);
select ok(
  not has_schema_privilege('authenticated', 'private', 'create')
    and not has_schema_privilege('authenticated', 'public', 'create'),
  'authenticated ne peut créer aucun objet dans private ni public'
);

select is_empty('select name from guard_table_without_rls', 'RLS est activée sur toutes les tables (règle 4)');
select is_empty('select name from guard_relation_without_comment', 'chaque table et vue a un COMMENT ON');
select is_empty('select name from guard_column_without_comment', 'chaque colonne a un COMMENT ON');
select is_empty('select name from guard_table_without_primary_key', 'chaque table a une clé primaire');
select is_empty('select name from guard_id_not_uuid_v7', 'chaque clé primaire id est un UUID v7 généré en base');
select is_empty('select name from guard_timestamp_without_time_zone', 'aucune date sans fuseau, sauf reveal_local');
select is_empty('select name from guard_updated_at_without_trigger', 'chaque updated_at est maintenu par trigger');
select is_empty('select name from guard_function_without_search_path', 'chaque fonction fixe son search_path');
select is_empty(
  'select name from guard_function_executable_by_public_or_anon',
  'aucune fonction n''est exécutable par PUBLIC ni par anon'
);

-- Aucun droit implicite pour les rôles de l'API sur les futurs objets de public.
select is_empty(
  $$
    select format('%s : %s', d.defaclobjtype, acl.privilege_type)
    from pg_default_acl d
    join pg_namespace n on n.oid = d.defaclnamespace and n.nspname = 'public'
    cross join lateral aclexplode(d.defaclacl) as acl
    where d.defaclrole = 'postgres'::regrole
      and acl.grantee in ('anon'::regrole, 'authenticated'::regrole, 'service_role'::regrole)
  $$,
  'aucun droit par défaut pour anon, authenticated et service_role dans public'
);

-- -----------------------------------------------------------------------------
-- 2 bis. Contrat avec Supabase Auth (GoTrue)
-- -----------------------------------------------------------------------------

-- Le schéma s'appuie sur des tables de GoTrue (clé étrangère des appareils,
-- RLS par session active, authentification récente). Une mise à jour de
-- Supabase Auth qui changerait leur structure ferait échouer ces tests au
-- lieu d'affaiblir la sécurité en silence (ADR 0008, conséquences).
select col_type_is('auth', 'sessions', 'id', 'uuid',
  'GoTrue : auth.sessions.id est un uuid (cible de devices.session_id)');
select col_type_is('auth', 'sessions', 'user_id', 'uuid',
  'GoTrue : auth.sessions.user_id est un uuid (propriétaire de la session)');
select col_type_is('auth', 'sessions', 'not_after', 'timestamp with time zone',
  'GoTrue : auth.sessions.not_after existe (fin de vie, lue par current_session_is_active_device)');
-- Durée de vie des sessions (ADR 0050, private.session_expires_at) : dates
-- d'ouverture, de modification et de dernier renouvellement. refreshed_at
-- est SANS fuseau (GoTrue y écrit de l'UTC, converti par at time zone 'UTC') :
-- si GoTrue en changeait le type, la conversion serait à revoir.
select col_type_is('auth', 'sessions', 'created_at', 'timestamp with time zone',
  'GoTrue : auth.sessions.created_at est un timestamptz (durée maximale, session_expires_at)');
select col_type_is('auth', 'sessions', 'updated_at', 'timestamp with time zone',
  'GoTrue : auth.sessions.updated_at est un timestamptz (repli de l''inactivité, session_expires_at)');
select col_type_is('auth', 'sessions', 'refreshed_at', 'timestamp without time zone',
  'GoTrue : auth.sessions.refreshed_at est un timestamp sans fuseau écrit en UTC (inactivité, session_expires_at)');
-- auth.sessions.aal : exigé à 'aal2' sur la session de preuve de
-- public.record_session_reauthentication (compte avec MFA vérifiée, 3d).
select col_type_is('auth', 'sessions', 'aal', 'auth.aal_level',
  'GoTrue : auth.sessions.aal est du type auth.aal_level (niveau de la session de preuve)');
select ok('aal2' = any (enum_range(null::auth.aal_level)::text[]),
  'GoTrue : auth.aal_level contient aal2');
select col_type_is('auth', 'mfa_factors', 'user_id', 'uuid',
  'GoTrue : auth.mfa_factors.user_id est un uuid');
select ok(
  'verified' = any (enum_range(null::auth.factor_status)::text[]),
  'GoTrue : auth.mfa_factors.status connaît la valeur verified (facteur MFA vérifié)'
);
-- auth.mfa_factors : enrôlements et codes de secours MFA (3b-2,
-- private.mfa_enrollments et les fonctions *mfa* de la migration
-- 20261129163213) : clé étrangère sur id, filtre sur factor_type, tri sur
-- created_at.
select col_type_is('auth', 'mfa_factors', 'id', 'uuid',
  'GoTrue : auth.mfa_factors.id est un uuid (cible de mfa_enrollments.factor_id)');
select col_type_is('auth', 'mfa_factors', 'factor_type', 'auth.factor_type',
  'GoTrue : auth.mfa_factors.factor_type est de type auth.factor_type');
select ok(
  'totp' = any (enum_range(null::auth.factor_type)::text[]),
  'GoTrue : auth.mfa_factors.factor_type connaît la valeur totp'
);
select col_type_is('auth', 'mfa_factors', 'created_at', 'timestamp with time zone',
  'GoTrue : auth.mfa_factors.created_at existe (ordre de unknown_verified_mfa_factors)');
select ok(
  exists (
    select 1 from pg_constraint as k
    where k.conname = 'mfa_enrollments_factor_id_fkey'
      and k.conrelid = 'private.mfa_enrollments'::regclass
      and k.confrelid = 'auth.mfa_factors'::regclass
      and k.confdeltype = 'c'
  ),
  'mfa_enrollments.factor_id référence auth.mfa_factors en ON DELETE CASCADE (retirer le facteur retire ses codes)'
);
select ok(
  exists (
    select 1
    from pg_constraint as k
    join pg_attribute as a on a.attrelid = k.conrelid and a.attnum = k.conkey[1]
    where k.conrelid = 'auth.refresh_tokens'::regclass
      and k.contype = 'f'
      and k.confrelid = 'auth.sessions'::regclass
      and cardinality(k.conkey) = 1
      and a.attname = 'session_id'
      and k.confdeltype = 'c'
  ),
  'GoTrue : auth.refresh_tokens.session_id référence auth.sessions en ON DELETE CASCADE (la révocation tue les refresh tokens)'
);
-- auth.users : ancre de la fenêtre d'amorçage des clés (trigger des profils).
select col_type_is('auth', 'users', 'email_confirmed_at', 'timestamp with time zone',
  'GoTrue : auth.users.email_confirmed_at existe (ancre de la fenêtre d''amorçage)');
select col_type_is('auth', 'users', 'created_at', 'timestamp with time zone',
  'GoTrue : auth.users.created_at existe (ancre de repli de la fenêtre d''amorçage)');
-- auth.users : recherche d'un invité par email (public.send_contact_invitation,
-- étape 4a) : égalité exacte sur l'email (GoTrue le stocke en minuscules),
-- servie par l'index unique partiel hors SSO ; compte invitable par les deux
-- voies (private.account_is_invitable) : confirmé, non supprimé, non anonyme,
-- hors SSO, non banni.
select col_type_is('auth', 'users', 'email', 'character varying(255)',
  'GoTrue : auth.users.email est un character varying(255) (recherche d''un invité par email)');
select ok(
  (select bool_and(c.data_type = 'boolean') and count(*) = 2
   from information_schema.columns as c
   where c.table_schema = 'auth' and c.table_name = 'users' and c.column_name in ('is_sso_user', 'is_anonymous')),
  'GoTrue : auth.users.is_sso_user et is_anonymous sont des booléens (filtres de la recherche par email)'
);
select col_type_is('auth', 'users', 'deleted_at', 'timestamp with time zone',
  'GoTrue : auth.users.deleted_at existe (compte supprimé exclu de la recherche par email)');
select col_type_is('auth', 'users', 'banned_until', 'timestamp with time zone',
  'GoTrue : auth.users.banned_until existe (compte banni non invitable, private.account_is_invitable)');
select ok(
  exists (
    select 1 from pg_indexes as i
    where i.schemaname = 'auth' and i.tablename = 'users' and i.indexname = 'users_email_partial_key'
      and i.indexdef like 'CREATE UNIQUE INDEX % USING btree (email) WHERE (is_sso_user = false)'
  ),
  'GoTrue : auth.users a l''index unique users_email_partial_key sur email hors SSO (au plus un compte par email)'
);

-- auth.mfa_amr_claims : preuve d'une authentification par email récente
-- (public.reset_abandoned_signup) ; une ligne par session et par méthode,
-- updated_at = dernière authentification par cette méthode.
select col_type_is('auth', 'mfa_amr_claims', 'session_id', 'uuid',
  'GoTrue : auth.mfa_amr_claims.session_id est un uuid');
select col_type_is('auth', 'mfa_amr_claims', 'authentication_method', 'text',
  'GoTrue : auth.mfa_amr_claims.authentication_method est un texte');
select col_type_is('auth', 'mfa_amr_claims', 'updated_at', 'timestamp with time zone',
  'GoTrue : auth.mfa_amr_claims.updated_at existe (date de la dernière authentification par méthode)');
select ok(
  exists (
    select 1 from pg_constraint as k
    where k.conrelid = 'auth.mfa_amr_claims'::regclass
      and k.contype = 'u'
      and (select array_agg(a.attname::text order by a.attname)
           from pg_attribute as a
           where a.attrelid = k.conrelid and a.attnum = any (k.conkey))
          = array['authentication_method', 'session_id']
  )
  and exists (
    select 1 from pg_constraint as k
    where k.conrelid = 'auth.mfa_amr_claims'::regclass
      and k.contype = 'f'
      and k.confrelid = 'auth.sessions'::regclass
      and k.confdeltype = 'c'
  ),
  'GoTrue : auth.mfa_amr_claims est unique par (session, méthode) et supprimée avec sa session'
);
select ok(
  exists (
    select 1 from pg_constraint as k
    where k.conname = 'devices_session_id_fkey'
      and k.conrelid = 'public.devices'::regclass
      and k.confrelid = 'auth.sessions'::regclass
      and k.confdeltype = 'n'
  ),
  'devices.session_id référence auth.sessions en ON DELETE SET NULL (déconnexion = détachement)'
);

-- -----------------------------------------------------------------------------
-- 3. Chaque garde-fou détecte bien un objet fautif
-- -----------------------------------------------------------------------------

-- Table sans RLS, sans commentaire, sans clé primaire, avec une date sans
-- fuseau et un updated_at sans trigger.
create table public.guard_probe_bad (
  created_on timestamp without time zone,
  updated_at timestamptz
);

-- Table dont la clé primaire id n'est pas un UUID v7.
create table public.guard_probe_bad_id (id bigint primary key);

-- Fonction sans search_path et exécutable par PUBLIC (droits par défaut).
create function public.guard_probe_bad_function() returns int language sql as 'select 1';

select ok(
  'public.guard_probe_bad' in (select name from guard_table_without_rls),
  'le garde-fou RLS détecte une table sans RLS'
);
select ok(
  'public.guard_probe_bad' in (select name from guard_relation_without_comment),
  'le garde-fou des commentaires détecte une table sans COMMENT ON'
);
select ok(
  'public.guard_probe_bad.created_on' in (select name from guard_column_without_comment),
  'le garde-fou des commentaires détecte une colonne sans COMMENT ON'
);
select ok(
  'public.guard_probe_bad' in (select name from guard_table_without_primary_key),
  'le garde-fou des clés primaires détecte une table sans clé primaire'
);
select ok(
  'public.guard_probe_bad_id' in (select name from guard_id_not_uuid_v7),
  'le garde-fou UUID v7 détecte une clé primaire id d''un autre type'
);
select ok(
  'public.guard_probe_bad.created_on' in (select name from guard_timestamp_without_time_zone),
  'le garde-fou des fuseaux détecte une date sans fuseau'
);
select ok(
  'public.guard_probe_bad' in (select name from guard_updated_at_without_trigger),
  'le garde-fou updated_at détecte une table sans trigger'
);
select ok(
  'public.guard_probe_bad_function()' in (select name from guard_function_without_search_path),
  'le garde-fou search_path détecte une fonction sans search_path'
);
select ok(
  'public.guard_probe_bad_function()' in (select name from guard_function_executable_by_public_or_anon),
  'le garde-fou EXECUTE détecte une fonction exécutable par PUBLIC'
);

-- Les objets conformes ne sont pas signalés.
create table public.guard_probe_good (
  id uuid primary key default private.uuid_generate_v7(),
  reveal_local timestamp without time zone not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.guard_probe_good enable row level security;
create trigger set_updated_at before update on public.guard_probe_good
  for each row execute function private.set_updated_at();
comment on table public.guard_probe_good is 'Table de test conforme.';
comment on column public.guard_probe_good.id is 'Identifiant.';
comment on column public.guard_probe_good.reveal_local is 'Date de révélation.';
comment on column public.guard_probe_good.created_at is 'Création.';
comment on column public.guard_probe_good.updated_at is 'Modification.';

select ok(
  'public.guard_probe_good' not in (select name from guard_table_without_rls)
    and 'public.guard_probe_good' not in (select name from guard_relation_without_comment)
    and 'public.guard_probe_good' not in (select name from guard_table_without_primary_key)
    and 'public.guard_probe_good' not in (select name from guard_id_not_uuid_v7)
    and 'public.guard_probe_good' not in (select name from guard_updated_at_without_trigger),
  'une table conforme n''est signalée par aucun garde-fou de table'
);
select ok(
  not exists (
    select 1 from guard_column_without_comment where name like 'public.guard_probe_good.%'
  )
    and not exists (
      select 1 from guard_timestamp_without_time_zone where name like 'public.guard_probe_good.%'
    ),
  'reveal_local et les colonnes commentées ne sont pas signalées'
);

-- Une table créée dans public n'est accessible à aucun rôle de l'API sans GRANT.
select ok(
  not has_table_privilege('anon', 'public.guard_probe_good', 'select')
    and not has_table_privilege('authenticated', 'public.guard_probe_good', 'select')
    and not has_table_privilege('authenticated', 'public.guard_probe_good', 'insert'),
  'une nouvelle table de public n''est accessible ni à anon ni à authenticated sans GRANT'
);
select * from finish();

rollback;
